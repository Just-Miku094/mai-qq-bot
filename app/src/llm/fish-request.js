// 聊天、控制台试音和小屋使用同一个数据目录。只记录请求时间和退避状态，
// 不保存账号、密钥或台词。两个滚动窗口是本机保护值，供应商另有并发和公平使用限制。
import fs from 'node:fs';
import path from 'node:path';
import { openDatabase } from '../core/sqlite.js';
import { readBytesBounded } from '../core/http-body.js';
import { addAbortListener } from 'node:events';
import { latencyHistogram, boundsMs } from '../core/latency-histogram.js';

const MAX_BYTES = 4 * 1024 * 1024;
const unsent = Symbol('unsent');
const latency = latencyHistogram();
const counters = {
  count: 0, active: 0, peak: 0, dispatched: 0, success: 0, releaseErrors: 0,
  failures: {
    cancelled: 0, timeout: 0, window: 0, busy: 0, backoff: 0, database: 0,
    upstream429: 0, http: 0, oversized: 0, empty: 0, transport: 0, invalid: 0
  }
};

// Only fixed keys and numeric counters leave this module. No payload or error samples.
export function fishRequestStats() {
  return { ...structuredClone(counters), boundsMs: boundsMs.slice(), latency: latency.snapshot() };
}

export const FISH_DEFAULT_MODEL = 's3-pro-free';
const MINUTE = 60000;
const WINDOWS = [[MINUTE, 2], [10 * MINUTE, 6]];

function decision(state, now) {
  const times = state.times.filter(at => now - at < 10 * MINUTE);
  let wait = Math.max(0, state.blocked - now, state.lease - now);
  for (const [ms, max] of WINDOWS) {
    if (times.length >= max) wait = Math.max(wait, times.at(-max) + ms - now);
  }
  return { ok: wait === 0, retryAfterMs: wait };
}

function retryDelay(header, now) {
  const value = String(header || '').trim();
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
  return Number.isSafeInteger(ms) && ms > 0 && ms <= Number.MAX_SAFE_INTEGER - now ? ms : 0;
}

function limited(ms, reason) {
  const seconds = Math.ceil(ms / 1000);
  return Object.assign(new Error('Fish Audio 暂停合成，约 ' + seconds + ' 秒后再试'), {
    code: 'FISH_LIMIT', status: 429, retryAfterMs: ms, fishReason: reason, requested: reason === 'upstream429'
  });
}

// BEGIN IMMEDIATE 只包住几次本地读写，绝不在事务里等待网络。租约在异常退出后自行失效。
export function fishBudget(dataDir, clock = Date.now) {
  const file = path.join(dataDir, 'fish-voice.sqlite');
  function access(change, check) {
    const db = openDatabase(file, { readOnly: !change });
    try {
      db.exec('PRAGMA busy_timeout=100');
      if (change) {
        db.exec('BEGIN IMMEDIATE');
        db.exec('CREATE TABLE IF NOT EXISTS budget (id INTEGER PRIMARY KEY, state TEXT NOT NULL)');
      }
      const row = db.prepare('SELECT state FROM budget WHERE id=1').get();
      const state = row ? JSON.parse(row.state) : { times: [], ticket: 0, lease: 0, blocked: 0, streak: 0 };
      if (!Array.isArray(state.times) || state.times.length > 6 || !state.times.every(Number.isFinite)
          || ![state.ticket, state.lease, state.blocked, state.streak].every(Number.isFinite)) {
        throw new Error('Invalid Fish budget');
      }
      const now = clock();
      if (!change) return decision(state, now);
      const value = change(state, now);
      db.prepare('INSERT OR REPLACE INTO budget(id,state) VALUES(1,?)').run(JSON.stringify(state));
      check?.();
      db.exec('COMMIT');
      return value;
    } finally {
      db.close();
    }
  }

  return {
    peek() {
      if (!fs.existsSync(file)) return { ok: true, retryAfterMs: 0 };
      try { return access(); } catch { return { ok: false, retryAfterMs: MINUTE }; }
    },
    start(timeoutMs, check) {
      let ticket;
      try {
        ticket = access((state, now) => {
          check?.();
          const gate = decision(state, now);
          if (!gate.ok) {
            const reason = state.blocked > now ? 'backoff' : state.lease > now ? 'busy' : 'window';
            throw limited(gate.retryAfterMs, reason);
          }
          state.times = state.times.filter(at => now - at < 10 * MINUTE);
          state.times.push(now);
          state.lease = now + Math.max(1, Math.min(120000, Number(timeoutMs) || 30000)) + 5000;
          return ++state.ticket;
        }, check);
      } catch (error) {
        if (error?.code === 'FISH_LIMIT') throw error;
        check?.();
        throw limited(MINUTE, 'database');
      }
      let finished = false;
      return ({ success = false, throttled = false, retryAfter = '', [unsent]: refund = false } = {}) => {
        if (finished) return;
        finished = true;
        return access((state, now) => {
          const current = state.ticket === ticket;
          if (current) {
            state.lease = 0;
            // Private capability, never returned to a caller after dispatch.
            if (refund) state.times.pop();
          }
          if (throttled) {
            if (now - state.blocked > 30 * MINUTE) state.streak = 0;
            state.streak = Math.min(5, state.streak + 1);
            const delay = Math.min(15, 2 ** (state.streak - 1)) * MINUTE;
            state.blocked = Math.max(state.blocked, now + Math.max(delay, retryDelay(retryAfter, now)));
          } else if (current && success && state.blocked <= now) {
            state.streak = 0;
          }
          return state.blocked - now;
        });
      };
    }
  };
}

function failure(reason, message, code, status) {
  return Object.assign(new Error(message), { fishReason: reason, code, status, requested: true });
}

function stopStream(stream) {
  try { void stream?.cancel?.()?.catch?.(() => {}); } catch { /* already closed */ }
}

async function audio(res, maxBytes, signal) {
  if (Number(res.headers?.get?.('content-length')) > maxBytes) {
    stopStream(res.body);
    throw failure('oversized', 'Fish Audio 音频超出上限', 'BODY_TOO_LARGE');
  }
  // Native fetch observes the signal. Also cancel an already locked reader
  // explicitly, including streams returned by alternate fetch adapters.
  if (!res.body?.getReader) return readBytesBounded(res, maxBytes);
  const reader = res.body.getReader();
  const listener = addAbortListener(signal, () => stopStream(reader));
  try {
    return await readBytesBounded({ body: { getReader: () => reader } }, maxBytes);
  } finally {
    listener[Symbol.dispose]();
  }
}

function timeoutError() {
  return Object.assign(new Error('Fish Audio 语音合成超时 (timeout)'), { name: 'TimeoutError' });
}

// A caller may cancel before the adapter acknowledges cancellation. Keep the
// ticket until that adapter settles or the bounded SQLite lease expires.
async function dispatch({ fetchFn, url, init, maxBytes, format, target, check, finish }) {
  let success = false;
  let known;
  try {
    const res = await fetchFn(url, init);
    if (res.status === 429) {
      stopStream(res.body);
      const retryAfter = res.headers?.get?.('retry-after');
      known = limited(finish({ throttled: true, retryAfter }), 'upstream429');
      throw known;
    }
    try { check(); } catch (error) {
      stopStream(res.body);
      throw error;
    }
    if (!res.ok) {
      stopStream(res.body);
      const status = Number.isInteger(res.status) && res.status >= 100 && res.status < 600 ? res.status : 0;
      // Fixed description only. Do not read or retain vendor error bodies,
      // and do not trigger the generic model replacement queue on a POST.
      const detail = status === 401 ? ' (invalid key)' : '';
      known = failure('http', 'Fish Audio 语音合成失败 HTTP ' + status + detail, 'FISH_HTTP', status);
      throw known;
    }
    const buffer = await audio(res, maxBytes, init.signal);
    check();
    if (!buffer.length) {
      known = failure('empty', 'Fish Audio 语音合成返回了空音频', 'FISH_EMPTY');
      throw known;
    }
    success = true;
    return { buffer, format, modelUsed: target };
  } catch (error) {
    if (known) throw known;
    if (init.signal.aborted) throw init.signal.reason;
    if (error?.code === 'BODY_TOO_LARGE') throw failure('oversized', 'Fish Audio 音频超出上限', 'BODY_TOO_LARGE');
    if (error?.name === 'TimeoutError') throw Object.assign(timeoutError(), { requested: true });
    throw failure('transport', 'Fish Audio 语音请求失败', 'FISH_TRANSPORT');
  } finally {
    finish({ success });
  }
}

function recordFailure(error, signal) {
  const reason = signal?.aborted ? signal.reason : error;
  const key = reason?.name === 'TimeoutError' ? 'timeout'
    : signal?.aborted || reason?.name === 'AbortError' ? 'cancelled'
      : Object.hasOwn(counters.failures, error?.fishReason) ? error.fishReason : 'invalid';
  counters.failures[key]++;
}

// One fetch invocation is the dispatch boundary. Do not follow 307/308
// redirects: a replayed POST would be a second, unaccounted synthesis.
export async function requestFishAudio({
  dataDir, url, key, model, payload, timeoutMs, deadlineAt, signal, beforeDispatch, fetchFn = fetch, maxBytes = MAX_BYTES
}) {
  const started = performance.now();
  const timeout = Math.max(5000, Math.min(120000, Number(timeoutMs) || 30000));
  const end = Math.min(Date.now() + timeout, Number.isFinite(deadlineAt) ? deadlineAt : Infinity);
  const controller = new AbortController();
  const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  function check() {
    if (Date.now() >= end || performance.now() - started >= timeout) controller.abort(timeoutError());
    combined.throwIfAborted();
  }
  let listener, timer, settle;
  let dispatched = false;
  counters.active++;
  counters.peak = Math.max(counters.peak, counters.active);
  try {
    check();
    const configured = String(model || '').trim();
    const target = !configured || configured.toLowerCase() === 's2.1-pro-free' ? FISH_DEFAULT_MODEL : configured;
    const format = payload?.format;
    const limit = Math.min(MAX_BYTES, Math.max(1, Math.floor(Number(maxBytes) || 1)));
    const init = {
      method: 'POST', redirect: 'error',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key, model: target },
      body: JSON.stringify(payload), signal: combined
    };
    check();
    beforeDispatch?.();
    settle = fishBudget(dataDir).start(end - Date.now(), check);
    timer = setTimeout(() => controller.abort(timeoutError()), Math.max(1, end - Date.now()));
    check();
    // A failed ownership check here must still refund the unused ticket.
    beforeDispatch?.();
    const stopped = new Promise((_, reject) => {
      listener = addAbortListener(combined, () => reject(combined.reason));
    });
    dispatched = true;
    counters.dispatched++;
    const finish = outcome => {
      try { return settle(outcome); } catch {
        counters.releaseErrors++;
        return MINUTE; // lease expiry protects a failed final write
      }
    };
    const result = await Promise.race([
      dispatch({ fetchFn, url, init, maxBytes: limit, format, target, check, finish }), stopped
    ]);
    check();
    counters.success++;
    return result;
  } catch (error) {
    recordFailure(error, combined);
    if (combined.aborted) throw combined.reason;
    if (dispatched || error?.code === 'FISH_LIMIT') throw error;
    throw Object.assign(new Error('Fish Audio 请求准备失败'), { code: 'FISH_INVALID', requested: false });
  } finally {
    if (settle && !dispatched) {
      try { settle({ [unsent]: true }); } catch { counters.releaseErrors++; }
    }
    listener?.[Symbol.dispose]();
    clearTimeout(timer);
    counters.active--;
    counters.count++;
    latency.add(performance.now() - started);
  }
}
