// 一个应用进程共享媒体预算。关闭时先截断排队入口，已持有名额的流水线可在宽限内继续。
// 单独调工具也纳入等待。异步上下文保存所属代次，迟到的回调不能借下一代重开进程。
import { AsyncLocalStorage } from 'node:async_hooks';

const scope = new AsyncLocalStorage();

function generation() {
  return { gate: new AbortController(), cancel: new AbortController(), tasks: new Set() };
}

let current = generation();

export function openMediaIntake() {
  if (!current.gate.signal.aborted) return;
  if (current.tasks.size) throw new Error('上次媒体任务尚未收尾');
  current = generation();
}

const stops = new WeakSet();
export const isMediaStopped = reason => stops.has(reason);
const stopped = () => {
  const reason = new DOMException('媒体服务正在停止', 'AbortError');
  stops.add(reason);
  return reason;
};

export function closeMediaIntake() {
  const state = current;
  state.gate.abort(stopped());
  return {
    cancel() { state.cancel.abort(stopped()); },
    pending() { return [...state.tasks]; }
  };
}

export function mediaSignal(signal, queued = false) {
  const state = scope.getStore() ?? current;
  const root = (queued ? state.gate : state.cancel).signal;
  return signal && signal !== root ? AbortSignal.any([signal, root]) : root;
}

export async function trackMedia(signal, action) {
  const parent = scope.getStore();
  const state = parent ?? current;
  if (!parent) state.gate.signal.throwIfAborted();
  const linked = mediaSignal(signal);
  linked.throwIfAborted();
  const task = scope.run(state, async () => action(linked));
  state.tasks.add(task);
  try { return await task; }
  finally { state.tasks.delete(task); }
}
