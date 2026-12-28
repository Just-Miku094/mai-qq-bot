// Read-only composition. There is no timer loop, network client or sender here.
// A host supplies the schedule, a stable per-conversation object and revocation
// signal. State is intentionally local to this process and contains no dialogue.
import { verifiedVideo } from './evidence.mjs';

const validId = value => typeof value === 'string' && /^BV[a-zA-Z0-9]{10}$/.test(value);
const day = 24 * 60 * 60 * 1000;

function canonicalId(input) {
  if (typeof input !== 'string' || input.length > 2048) return null;
  const raw = input.trim();
  if (/[\u0000-\u001f\u007f]/.test(raw)) return null;
  if (validId(raw)) return raw;
  // Only a canonical first-part link. Do not follow redirects, carry tracking
  // parameters or silently watch the wrong part of a multi-part video.
  const link = /^https?:\/\/(?:(?:www|m)\.)?bilibili\.com\/video\/(BV[a-zA-Z0-9]{10})\/?(?:[?#][^\s\\]*)?$/.exec(raw);
  if (!link) return null;
  const parts = new URL(raw).searchParams.getAll('p');
  return parts.every(n => n === '1') ? link[1] : null;
}

function projection(raw, bvid) {
  if (!raw || (raw.bvid !== undefined && raw.bvid !== bvid)) return null;
  const kind = raw.kind;
  if (kind==='video') return verifiedVideo(raw,bvid) ? raw : null;
  if (!['frame', 'cover', 'metadata'].includes(kind)) return null;
  const frame = kind === 'frame';
  const integer = (x, min, max) => Number.isSafeInteger(x) && x >= min && x <= max;
  if (frame && !integer(raw.sampled, 1, 3)) return null;
  const durationSec = integer(raw.durationSec, 1, day / 1000) ? raw.durationSec : null;
  const seekSec = frame && integer(raw.seekSec, 0, durationSec ?? day / 1000) ? raw.seekSec : null;
  return Object.freeze({
    kind, durationSec, seekSec, sampled: frame ? raw.sampled : 0,
    inspected: frame && raw.inspected === true,
    subtitle: frame && raw.subtitle === true,
    heardClip: frame && raw.heardClip === true,
    keywordCount: frame && integer(raw.keywordCount, 0, 6) ? raw.keywordCount : 0,
    complete: false
  });
}

function bounded(value, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new RangeError('Invalid queue limit');
  return value;
}

export function createVideoQueue({
  nextRecommendation = () => null, watch, isIdle = () => false, canRun = () => false, now = Date.now,
  autoLimit = 2, requestLimit = 12, autoCooldownMs = 3600000,
  requestCooldownMs = 30000, timeoutMs = 30000
} = {}) {
  for (const fn of [nextRecommendation, watch, isIdle, canRun, now]) {
    if (typeof fn !== 'function') throw new TypeError('Expected a queue callback');
  }
  const limit = {
    auto: bounded(autoLimit, 0, 24),
    request: bounded(requestLimit, 0, 96)
  };
  const cooldown = {
    auto: bounded(autoCooldownMs, 0, day),
    request: bounded(requestCooldownMs, 0, day)
  };
  bounded(timeoutMs, 1, 120000);
  const budgets = { auto: [], request: [] };
  const scopes = new WeakMap();
  const fresh = () => ({ next: 0, seen: new Map() });
  const background = fresh();
  const counters = {
    auto: 0, request: 0, recommendations: 0, watches: 0, video: 0, frame: 0, cover: 0, metadata: 0,
    busy: 0, invalid: 0, stopped: 0, timeout: 0, cancelled: 0, inactive: 0,
    occupied: 0, cooldown: 0, budget: 0, seen: 0, empty: 0, unavailable: 0
  };
  let stopped = false;
  let active = null;
  let waiting = null;
  let last = 0;
  function clock() {
    last = Math.max(last, bounded(now(), 0, Number.MAX_SAFE_INTEGER - day));
    return last;
  }
  function fail(status) {
    counters[status]++;
    return { status };
  }
  function gate(auto) {
    if (stopped) return 'stopped';
    if (canRun() !== true) return 'inactive';
    if (auto && isIdle() !== true) return 'occupied';
    return null;
  }

  async function start(auto, form) {
    if (!form || typeof form !== 'object') return fail('invalid');
    const { signal, scope, input } = form;
    const mode = auto ? 'auto' : 'request';
    if (stopped) return fail('stopped');
    if (!auto && (!scope || typeof scope !== 'object' || Array.isArray(scope))) return fail('invalid');
    if ((!auto || signal !== undefined) && !(signal instanceof AbortSignal)) return fail('invalid');
    if (signal?.aborted) return fail('cancelled');
    if (form.source !== undefined && form.source !== 'bilibili') return fail('invalid');
    const id = auto ? null : canonicalId(input);
    if (!auto && !id) return fail('invalid');
    const scopeState = auto ? background : scopes.get(scope) ?? fresh();
    const budget = budgets[mode];
    function allowed() {
      const reason = gate(auto);
      if (reason) return reason;
      const time = clock();
      for (const [key, until] of scopeState.seen) if (time >= until) scopeState.seen.delete(key);
      if (!auto && scopeState.seen.has(id)) return 'seen';
      if (time < scopeState.next) return 'cooldown';
      while (budget.length && time - budget[0] >= day) budget.shift();
      if (budget.length >= limit[mode]) return 'budget';
      return null;
    }
    const refused = allowed();
    if (refused) return fail(refused);
    if (waiting || (active && (auto || !active.auto))) return fail('busy');

    const controller = new AbortController();
    const done = Promise.withResolvers();
    const deadline = clock() + timeoutMs;
    let reason;
    const cancel = status => {
      if (reason) return;
      reason = status;
      controller.abort();
      done.resolve(null);
    };
    const revoke = () => cancel('cancelled');
    const timeout = setTimeout(() => cancel('timeout'), timeoutMs);
    signal?.addEventListener('abort', revoke, { once: true });
    function check() {
      if (reason) return false;
      if (stopped) cancel('stopped');
      else if (signal?.aborted) revoke();
      else if (clock() >= deadline) cancel('timeout');
      else {
        const denied = gate(auto);
        if (denied) cancel(denied);
      }
      return !reason;
    }

    async function execute() {
      if (!check()) return;
      // Reserve just before the first API operation. Empty recommendations,
      // rejected media and cancellation after dispatch all consume a ticket.
      const time = clock();
      if (!auto) scopes.set(scope, scopeState);
      budget.push(time);
      scopeState.next = time + cooldown[mode];
      counters[mode]++;
      let bvid = id;
      if (auto) {
        counters.recommendations++;
        const item = await nextRecommendation({ source: 'bilibili', signal: controller.signal });
        if (!check()) return;
        bvid = item?.bvid;
        if (!validId(bvid)) return { status: 'empty' };
        if (scopeState.seen.has(bvid)) return { status: 'seen' };
      }
      if (!check()) return;
      counters.watches++;
      const raw = await watch({ source: 'bilibili', bvid, signal: controller.signal });
      if (!check()) return;
      const evidence = projection(raw, bvid);
      if (!evidence) return { status: 'unavailable' };
      return { status: 'ok', bvid, kind: evidence.kind, evidence };
    }

    let slot;
    let completed = false;
    let exited = false;
    function release() {
      if (slot && exited && completed) {
        active = null;
        slot.settled.resolve();
      }
    }
    try {
      if (active) {
        // One foreground request may preempt background work. Retain the
        // physical slot until that adapter actually settles, even after abort.
        const previous = active;
        waiting = cancel;
        try {
          previous.cancel('occupied');
          await Promise.race([previous.settled.promise, done.promise]);
        } finally { waiting = null; }
        if (!check()) return fail(reason);
        const changed = allowed();
        if (changed) return fail(changed);
      }
      slot = { auto, cancel, settled: Promise.withResolvers() };
      active = slot;
      const finish = result => {
        completed = true;
        done.resolve(result);
        release();
      };
      execute().then(finish, () => finish({ status: 'unavailable' }));
      const result = await done.promise;
      if (!check()) return fail(reason);
      if (result?.status !== 'ok') return fail(result?.status ?? 'unavailable');
      counters[result.kind]++;
      if (result.kind === 'frame' || result.kind === 'video') scopeState.seen.set(result.bvid, clock() + day);
      return result;
    } finally {
      exited = true;
      release();
      clearTimeout(timeout);
      signal?.removeEventListener('abort', revoke);
    }
  }

  const run = (auto, form) => start(auto, form).catch(() => fail('unavailable'));
  return Object.freeze({
    tick: (options = {}) => run(true, { signal: options?.signal, source: options?.source }),
    request: (form = {}) => run(false, form),
    stop() {
      stopped = true;
      waiting?.('stopped');
      active?.cancel('stopped');
    },
    stats: () => Object.freeze({ ...counters, active: Number(!!active), waiting: Number(!!waiting) })
  });
}
