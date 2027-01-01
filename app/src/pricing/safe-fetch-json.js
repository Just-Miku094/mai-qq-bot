// 生产路径始终经 safeFetch 的逐跳地址校验。fetchImpl 仅供测试注入本地假上游。
import { safeFetch } from '../llm/safe-fetch.js';
import { readJsonBounded } from '../core/http-body.js';

export function isPriceTaskCurrent({ signal, current } = {}) {
  try { return !signal?.aborted && (!current || current() === true); }
  catch { return false; }
}

export async function fetchJsonSafe(url, {
  timeoutMs = 10000, maxBytes = 2 * 1024 * 1024, allowPrivate = false,
  signal, current, fetchImpl
} = {}) {
  // 每个候选地址有独立的超时。超时仍可试下一个，任务撤销或停机则不能再发请求。
  const timeout = AbortSignal.timeout(Math.max(fetchImpl ? 1 : 1000, Number(timeoutMs) || 10000));
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const headers = { accept: 'application/json' };
  function beforeDispatch() {
    deadline.throwIfAborted();
    if (!isPriceTaskCurrent({ current })) throw new Error('价目表请求已失效');
  }
  if (fetchImpl) {
    beforeDispatch();
    const res = await fetchImpl(url, { headers, signal: deadline });
    beforeDispatch();
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await readJsonBounded(res, maxBytes);
    beforeDispatch();
    return data;
  }
  const res = await safeFetch(String(url), { maxBytes, headers, signal: deadline, allowPrivate, beforeDispatch });
  beforeDispatch();
  if (res.statusCode < 200 || res.statusCode >= 300) throw new Error(`HTTP ${res.statusCode}`);
  if (res.truncated) {
    throw Object.assign(new Error('价目文件过大（超过 2MB）'), { code: 'BODY_TOO_LARGE' });
  }
  try {
    return JSON.parse(res.body);
  } catch {
    throw new Error('返回的不是合法 JSON');
  }
}
