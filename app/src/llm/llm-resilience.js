// One conversation completion owns one deadline and one finite set of dispatches.
// No payload, address, provider label or exception text is accumulated here.
const MAX_ATTEMPTS = 5;
// A caller must be able to stop waiting at its deadline. Shutdown separately
// drains the underlying work, even for a transport that ignores cancellation.
const active = new WeakMap();
function track(signal, task) {
  if (!signal) return task;
  const pending = active.get(signal) || new Set();
  active.set(signal, pending);
  pending.add(task);
  const done = () => {
    pending.delete(task);
    if (!pending.size) active.delete(signal);
  };
  task.then(done, done);
  return task;
}
export function pendingModelTransports(signal) {
  return [...(active.get(signal) || [])];
}
// A terminal error must not refill the model budget via a new wake. Do not
// mutate a caller-owned cancellation reason (which can be a frozen object).
const settled = new WeakSet();
export function terminalModelFailure(error) {
  return settled.has(error);
}
const totals = {
  started: 0, ok: 0, failed: 0, cancelled: 0, deadline: 0, attemptsExhausted: 0,
  auth: 0, limited: 0, depleted: 0, temporary: 0, deferred: 0, blockedReplay: 0,
  attempts: 0, retry: 0, replacement: 0, fallback: 0, parameter: 0, resume: 0, moderation: 0
};

export function llmRequestStats() {
  return { ...totals };
}

export function retryAfterMs(raw, now = Date.now()) {
  const text = String(raw ?? '').trim();
  if (/^\d+$/.test(text)) return Number(text) * 1000; // Infinity also stops retries.
  const time = Date.parse(text);
  return Number.isFinite(time) && new Date(time).toUTCString() === text ? Math.max(0, time - now) : 0;
}

export function accessDenied(error) {
  return error?.denied === true || error?.code === 'ACP_ACCESS_DENIED' || [401, 403, 407].includes(error?.status)
    || /HTTP\s*(401|403|407)|unauthorized|forbidden|invalid[ _-]api.?key|incorrect[ _-]api.?key|authentication[ _-](?:failed|required)|unauthenticated|invalid[ _-]grant|access[ _-]denied|permission[ _-]denied|auth_unavailable/i.test(error?.message);
}

export function cancelled(error) {
  return ['DELIVERY_CANCELLED', 'TIME_CONTROL_INACTIVE', 'ABORT_ERR', 'ERR_CANCELED'].includes(error?.code)
    || error?.name === 'AbortError' || /aborted|中止|已取消|cancel/i.test(error?.message);
}

export function exhaustedQuota(error) {
  return error?.depleted === true || /insufficient[ _-](?:quota|balance|credits|funds)|billing_hard_limit_reached|quota[ _-]exhausted|out of credits|余额不足|欠费/i.test(error?.message);
}

export function limited(error) {
  return error?.code === 'ACP_RATE_LIMITED' || error?.status === 429 || /HTTP\s*429|rate.?limit|限流|too many requests|quota/i.test(error?.message);
}

function committed(obj) {
  return obj?.sideEffectsCommitted === true || obj?.hasSideEffects === true;
}

function stop(code, message) {
  return Object.assign(new Error(message), { code, noReplay: true });
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    signal.addEventListener('abort', abort, { once: true });
  });
}

export function requestBudget(args, configuredTimeout) {
  const { signal: parent, requestBudget: limits } = args;
  const attempts = Number.isInteger(limits?.maxAttempts)
    ? Math.max(1, Math.min(limits.maxAttempts, MAX_ATTEMPTS)) : MAX_ATTEMPTS;
  const timeout = Math.min(2147483647, Math.max(5000, Number(configuredTimeout) || 180000),
    Number.isFinite(limits?.timeoutMs) ? Math.max(1, limits.timeoutMs) : Infinity);
  const started = performance.now();
  const remaining = () => timeout - (performance.now() - started);
  const controller = new AbortController();
  const { signal } = controller;
  const abort = () => controller.abort(parent.reason);
  const expire = () => controller.abort(stop('LLM_DEADLINE', '模型请求超时（总时限）'));
  let count = 0;
  let limitSeen = false;
  let unsafe = Boolean(args.messages?.some?.(m => m?.role === 'tool' || m?.tool_calls?.length));
  function check() {
    if (remaining() <= 0) expire();
    signal.throwIfAborted();
  }

  function canRepeat(error) {
    check();
    unsafe ||= committed(error) || committed(args);
    if (unsafe || error?.noReplay || cancelled(error) || accessDenied(error) || exhaustedQuota(error)) return false;
    return count < attempts;
  }

  function reserve() {
    check();
    if (count >= attempts) throw stop('LLM_ATTEMPTS', '模型请求尝试次数已用完');
    if (count && !canRepeat()) throw stop('LLM_SIDE_EFFECT', '已有工具结果，停止重试');
    count++;
  }

  function dispatch(kind) {
    check();
    totals.attempts++;
    if (Object.hasOwn(totals, kind)) totals[kind]++;
  }

  function record(error) {
    if (limited(error)) { limitSeen = true; totals.limited++; }
    if (accessDenied(error)) totals.auth++;
    else if (exhaustedQuota(error)) totals.depleted++;
    else if (error?.status >= 500) totals.temporary++;
    if ((unsafe || committed(error) || committed(args)) && !signal.aborted) totals.blockedReplay++;
  }

  async function wait(error, minimum = 0) {
    check();
    const delay = Math.max(minimum || Math.ceil(1000 * 2 ** Math.min(2, Math.max(0, count - 1)) * (0.8 + Math.random() * 0.4)),
      Number(error?.retryAfterMs) || 0,
      retryAfterMs(error?.data?.headers?.['retry-after'] ?? error?.data?.headers?.['Retry-After'] ?? error?.data?.retryAfter));
    if (delay >= remaining()) throw stop('LLM_RETRY_DEADLINE', '重试等待超过模型请求总时限');
    totals.deferred++;
    await sleep(delay, signal);
    check();
  }

  async function run(fn) {
    totals.started++;
    const timer = setTimeout(expire, timeout);
    if (parent?.aborted) abort();
    else parent?.addEventListener('abort', abort, { once: true });
    let rejectPending;
    const onAbort = () => rejectPending(signal.reason);
    try {
      check();
      const interrupted = new Promise((_, reject) => { rejectPending = reject; });
      signal.addEventListener('abort', onAbort, { once: true });
      const result = await Promise.race([interrupted, track(parent, fn())]);
      check();
      totals.ok++;
      return result;
    } catch (error) {
      const failure = signal.aborted ? signal.reason : error;
      if (failure && typeof failure === 'object' && (!parent?.aborted || unsafe || committed(args))) {
        settled.add(failure);
      }
      totals.failed++;
      if (signal.aborted ? parent?.aborted : cancelled(failure)) totals.cancelled++;
      else if (['LLM_DEADLINE', 'LLM_RETRY_DEADLINE'].includes(failure?.code)) totals.deadline++;
      else if (count >= attempts) totals.attemptsExhausted++;
      throw failure;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      parent?.removeEventListener('abort', abort);
    }
  }
  return { run, reserve, dispatch, canRepeat, wait, check, signal, record, canSwitch: () => !limitSeen };
}
