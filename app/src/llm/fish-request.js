// 聊天、控制台试音和小屋使用同一个数据目录。只记录请求时间和退避状态，
// 不保存账号、密钥或台词。两个滚动窗口是本机保护值，供应商另有并发和公平使用限制。
import fs from 'node:fs';
import path from 'node:path';
import { openDatabase } from '../core/sqlite.js';
import { readBytesBounded, readTextBounded } from '../core/http-body.js';
import { modelHttpError } from './model-http-error.js';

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

function limited(ms) {
  const seconds = Math.ceil(ms / 1000);
  return Object.assign(new Error('Fish Audio 暂停合成，约 ' + seconds + ' 秒后再试'), {
    code: 'FISH_LIMIT', status: 429, retryAfterMs: ms
  });
}

// BEGIN IMMEDIATE 只包住几次本地读写，绝不在事务里等待网络。租约在异常退出后自行失效。
export function fishBudget(dataDir, clock = Date.now) {
  const file = path.join(dataDir, 'fish-voice.sqlite');
  function access(change) {
    const db = openDatabase(file, { readOnly: !change });
    try {
      db.exec('PRAGMA busy_timeout=100');
      if (change) {
        db.exec('BEGIN IMMEDIATE');
        db.exec('CREATE TABLE IF NOT EXISTS budget (id INTEGER PRIMARY KEY, state TEXT NOT NULL)');
      }
      const row = db.prepare('SELECT state FROM budget WHERE id=1').get();
      const state = row ? JSON.parse(row.state) : { times: [], ticket: 0, lease: 0, blocked: 0, streak: 0 };
      const now = clock();
      if (!change) return decision(state, now);
      const value = change(state, now);
      db.prepare('INSERT OR REPLACE INTO budget(id,state) VALUES(1,?)').run(JSON.stringify(state));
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
    start(timeoutMs) {
      let ticket;
      try {
        ticket = access((state, now) => {
          const gate = decision(state, now);
          if (!gate.ok) throw limited(gate.retryAfterMs);
          state.times = state.times.filter(at => now - at < 10 * MINUTE);
          state.times.push(now);
          state.lease = now + timeoutMs + 5000;
          return ++state.ticket;
        });
      } catch (error) {
        if (error.code === 'FISH_LIMIT') throw error;
        throw limited(MINUTE);
      }
      let finished = false;
      return ({ success = false, throttled = false, retryAfter = '' } = {}) => {
        if (finished) return;
        finished = true;
        return access((state, now) => {
          const current = state.ticket === ticket;
          if (current) state.lease = 0;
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

// 旧免费型号已由 S3 接替。每次合成只请求一次，不在超时或限流后改用别的型号。
export async function requestFishAudio({
  dataDir, url, key, model, payload, timeoutMs, signal, fetchFn = fetch, maxBytes = 4 * 1024 * 1024
}) {
  signal?.throwIfAborted();
  const configured = String(model || '').trim();
  const target = !configured || configured.toLowerCase() === 's2.1-pro-free' ? FISH_DEFAULT_MODEL : configured;
  const timeout = Math.max(5000, Math.min(120000, Number(timeoutMs) || 30000));
  const finish = fishBudget(dataDir).start(timeout);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Fish Audio 语音合成超时')), timeout);
  let success = false;
  try {
    const res = await fetchFn(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key, model: target },
      body: JSON.stringify(payload),
      signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    });
    if (res.status === 429) {
      const retryAfter = res.headers?.get?.('retry-after');
      // 直接记录限流，不让错误正文触发换模，也不等待慢错误流。
      void res.body?.cancel?.().catch(() => {});
      throw Object.assign(limited(finish({ throttled: true, retryAfter })), { requested: true });
    }
    if (!res.ok) {
      let body = '';
      try { body = await readTextBounded(res, 4096); } catch { /* 保留状态码 */ }
      const detail = body ? '：' + body.slice(0, 200) : '';
      throw modelHttpError('Fish Audio 语音合成失败 HTTP ' + res.status + detail, res.status, body);
    }
    const buffer = await readBytesBounded(res, maxBytes);
    if (!buffer.length) throw new Error('Fish Audio 语音合成返回了空音频');
    success = true;
    return { buffer, format: payload.format, modelUsed: target };
  } finally {
    clearTimeout(timer);
    try { finish({ success }); } catch { /* 写入失败时由租约到期释放，不能重复合成。 */ }
  }
}
