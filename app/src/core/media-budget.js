import { mediaSpoolStats } from './media-spool.js';
import { createMediaQueue } from './media-fair-queue.js';
import { mediaSignal, trackMedia } from './media-lifecycle.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { latencyHistogram, boundsMs } from './latency-histogram.js';
import { addAbortListener } from 'node:events';

// 进程共享媒体队列，会话内 FIFO。网络附件先预留一段，再随接收进度扩容，收齐后按实际字节结算。
// 这是源文件预算，解码帧、标准输出和成品缓存另有限制。
const limits = Object.freeze({ slots: 2, bytes: 80 * 1024 * 1024, queue: 32, waitMs: 8000 });
export const MEDIA_START_BYTES = 16 * 1024 * 1024;
const admission = new AsyncLocalStorage();
const waiting = createMediaQueue({ waitMs: limits.waitMs });
const conversation = new AsyncLocalStorage();
let borrowTimer;

// Only a live operation needs the conversation key. Never put it into diagnostics.
export function withMediaConversation(chatKey, task) {
  return chatKey && typeof chatKey === 'string' ? conversation.run(chatKey, task) : task();
}

const counters = {
  active: 0, reservedBytes: 0, peakActive: 0, peakQueued: 0, peakReservedBytes: 0,
  completed: 0, failed: 0,
  stages: Object.fromEntries(['queue', 'download', 'probe', 'transcode'].map(k =>
    [k, { count: 0, totalMs: 0, maxMs: 0, bytes: 0, failed: 0 }])),
  failures: Object.fromEntries(['queue_full', 'timeout', 'cancelled', 'recalled', 'input',
    'pixels', 'output', 'capacity', 'disk_space', 'download', 'probe', 'transcode', 'decode', 'unavailable', 'other'].map(k => [k, 0]))
};

const times = Object.fromEntries(Object.keys(counters.stages).map(key => [key, latencyHistogram()]));

export function mediaDiagnostics() {
  const snapshot = mediaBudgetStats();
  for (const key of Object.keys(times)) Object.assign(snapshot.stages[key], times[key].snapshot());
  snapshot.boundsMs = boundsMs.slice();
  return snapshot;
}

export function mediaBudgetStats() {
  return structuredClone({ ...counters, limits, queued: waiting.length, spool: mediaSpoolStats() });
}

export function mediaError(reason, message = '附件处理未完成') {
  return Object.assign(new Error(message), { mediaReason: reason });
}

function failure(error, signal) {
  const cause = signal?.aborted ? signal.reason : error;
  if (cause?.code === 'DELIVERY_CANCELLED') return 'recalled';
  if (cause?.name === 'TimeoutError' || /超时/.test(cause?.message)) return 'timeout';
  if (signal?.aborted || cause?.name === 'AbortError') return 'cancelled';
  if (Object.hasOwn(counters.failures, cause?.mediaReason)) return cause.mediaReason;
  if (/响应体超过/.test(cause?.message)) return 'input';
  return 'other';
}

function record(name, start, bytes, failed) {
  const s = counters.stages[name];
  const elapsed = Math.max(0, performance.now() - start);
  times[name].add(elapsed);
  s.count++;
  s.totalMs += elapsed;
  s.maxMs = Math.max(s.maxMs, elapsed);
  if (failed) s.failed++;
  if (Number.isSafeInteger(bytes) && bytes > 0) s.bytes += bytes;
}

// 只汇总预定义阶段，不存地址、错误原文、文件名或任何会话/用户标识。
export async function mediaStage(name, action) {
  if (name === 'queue' || !Object.hasOwn(counters.stages, name)) throw new TypeError('unknown media stage');
  const start = performance.now();
  try {
    const result = await action();
    const bytes = Buffer.isBuffer(result) ? result.length : result?.buffer?.length ?? result?.stdout?.length;
    record(name, start, bytes, false);
    return result;
  } catch (error) {
    record(name, start, 0, true);
    const lease = admission.getStore();
    if (lease?.active && error && typeof error === 'object') lease.errors.set(error, name);
    throw error;
  }
}

function drain() {
  clearTimeout(borrowTimer);
  borrowTimer = undefined;
  while (waiting.length && counters.active < limits.slots) {
    const { item, delay, expired } = waiting.next(limits.bytes - counters.reservedBytes);
    if (expired) {
      expired.expire();
      continue;
    }
    if (!item) {
      if (delay) borrowTimer = setTimeout(drain, delay);
      break;
    }
    if (item.signal.aborted) {
      item.cancel();
      continue;
    }
    waiting.take(item);
    item.dispose();
    counters.active++;
    counters.reservedBytes += item.bytes;
    counters.peakActive = Math.max(counters.peakActive, counters.active);
    counters.peakReservedBytes = Math.max(counters.peakReservedBytes, counters.reservedBytes);
    item.resolve({ active: true, key: item.key, bytes: item.bytes, errors: new WeakMap() });
  }
}

function acquire(bytes, signal) {
  if (waiting.length >= limits.queue) throw mediaError('queue_full', '附件处理队列已满');
  return new Promise((resolve, reject) => {
    let timer, listener;
    const item = {
      key: conversation.getStore() || '', bytes, signal, resolve,
      dispose() {
        clearTimeout(timer);
        listener?.[Symbol.dispose]();
      },
      cancel: () => remove(signal.reason),
      expire: () => remove(mediaError('timeout', '等待附件处理超时'))
    };
    function remove(error) {
      if (!waiting.remove(item)) return;
      item.dispose();
      reject(error);
    }
    waiting.push(item);
    listener = addAbortListener(signal, () => { item.cancel(); drain(); });
    timer = setTimeout(() => { item.expire(); drain(); }, limits.waitMs);
    drain();
    counters.peakQueued = Math.max(counters.peakQueued, waiting.length);
  });
}

// 响应事件可能来自复用的 socket，必须在发起请求时捕获租约，不能在 data 回调里重新查。
function reserveGrowth(lease, bytes) {
  if (!lease?.active || !Number.isSafeInteger(bytes) || bytes < 0 || bytes > 64 * 1024 * 1024) {
    throw mediaError('input', '附件大小超限');
  }
  if (bytes <= lease.bytes) return;
  const growth = bytes - lease.bytes;
  // 不让两份半截响应拿着槽位互等。超额的一项立即关流，另一项仍能完成。
  if (growth + counters.reservedBytes > limits.bytes) throw mediaError('capacity', '媒体处理容量不足');
  counters.reservedBytes += growth;
  counters.peakReservedBytes = Math.max(counters.peakReservedBytes, counters.reservedBytes);
  lease.bytes = bytes;
}

export async function mediaDownload(signal, action, timeoutMs = 30000) {
  const lease = admission.getStore();
  if (!lease?.active) throw new Error('missing media reservation');
  const deadline = AbortSignal.timeout(timeoutMs);
  const combined = AbortSignal.any([mediaSignal(signal), deadline]);
  return mediaStage('download', async () => {
    combined.throwIfAborted();
    const reserveBytes = bytes => {
      combined.throwIfAborted();
      reserveGrowth(lease, bytes);
    };
    try {
      const file = await action(combined, reserveBytes);
      combined.throwIfAborted();
      reserveBytes(file?.buffer?.length);
      settleMediaInput(file.buffer.length);
      return file;
    } catch (error) {
      combined.throwIfAborted();
      throw error;
    }
  });
}

export function settleMediaInput(bytes) {
  const lease = admission.getStore();
  if (!lease?.active) throw new Error('missing media reservation');
  if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > lease.bytes) throw mediaError('input', '附件大小超限');
  counters.reservedBytes -= lease.bytes - bytes;
  lease.bytes = bytes;
  drain();
}

export function withMediaBudget({ bytes, signal }, action) {
  return trackMedia(signal, linked => runBudget(bytes, linked, action));
}

async function runBudget(bytes, signal, action) {
  const parent = admission.getStore();
  // 一条下载→探测→转码管线只占一个名额。下层不能扩大已预留的输入。
  if (parent?.active) {
    signal?.throwIfAborted();
    if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > parent.bytes) throw mediaError('input', '附件大小超限');
    const value = await action(signal);
    signal?.throwIfAborted();
    return value;
  }
  let lease;
  const start = performance.now();
  try {
    signal?.throwIfAborted();
    if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > limits.bytes) throw mediaError('input', '附件大小超限');
    const admissionSignal = mediaSignal(signal, true);
    admissionSignal.throwIfAborted();
    lease = await acquire(bytes, admissionSignal);
    record('queue', start, bytes, false);
    signal?.throwIfAborted();
    const value = await admission.run(lease, action, signal);
    signal?.throwIfAborted();
    counters.completed++;
    return value;
  } catch (error) {
    if (!lease) record('queue', start, 0, true);
    const reason = failure(error, signal);
    counters.failed++;
    counters.failures[reason === 'other' ? lease?.errors.get(error) ?? 'other' : reason]++;
    signal?.throwIfAborted();
    throw error;
  } finally {
    if (lease) {
      lease.active = false;
      waiting.release(lease.key);
      counters.active--;
      counters.reservedBytes -= lease.bytes;
      drain();
    }
  }
}
