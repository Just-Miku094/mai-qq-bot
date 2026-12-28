import { withMediaConversation } from './media-budget.js';
// 按消息库、会话和 QQ 消息号隔离。仅在读附件时持有取消监听，避免误中断在途发送。
import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';

// A plain DELIVERY_CANCELLED also covers lease, identity and policy changes.
// Tag only the errors created by the two verified media recall paths.
const recalls = new WeakSet();
export const isMediaRecall = reason => recalls.has(reason);

const readers = new WeakMap();
const revisions = new WeakMap();

// A completed or in-flight request can still hold the previous image in an
// upstream session. Change the key before the next turn, even if no reader
// is active. Only opaque revisions live here, never message or file content.
export function recallRevision(store, chatKey) {
  return revisions.get(store?.db ?? store)?.get(chatKey) ?? '';
}

export function rotateRecallRevision(store, chatKey) {
  const db = store?.db ?? store;
  if (!db || !chatKey) return;
  if (!revisions.has(db)) revisions.set(db, new Map());
  revisions.get(db).set(chatKey, randomUUID());
}

const midOf = value => String(value ?? '').trim().replace(/^#+/, '');

export function quotedMediaMid(entry) {
  const mid = midOf(entry?.reply?.messageId ?? entry?.reply?.id);
  if (/^-?\d+$/.test(mid)) return mid;
  return /\[引用#(-?\d+)·/.exec(String(entry?.text || ''))?.[1] || '';
}

export function cancelMessageReads(store, chatKey, mid) {
  const jobs = readers.get(store?.db ?? store)?.get(chatKey);
  if (!jobs) return;
  for (const job of jobs) job(midOf(mid));
}

export async function withMediaSources({ store, chatKey, signal }, entries, read) {
  signal?.throwIfAborted();
  const db = store?.db ?? store;
  const run = linked => withMediaConversation(chatKey, () => read(linked));
  if (!db || !chatKey) return run(signal);
  const sources = new Map();
  for (const entry of entries) {
    for (const mid of [midOf(entry?.mid), quotedMediaMid(entry)]) {
      if (!mid) continue;
      if (!sources.has(mid)) sources.set(mid, new Set());
      if (entry.id != null) sources.get(mid).add(entry.id);
    }
  }
  if (!sources.size) return run(signal);
  const controller = new AbortController();
  const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const cancel = mid => {
    if (!sources.has(mid) || combined.aborted) return;
    const reason = Object.assign(new Error('原消息已撤回，停止读取附件'), {
      code: 'DELIVERY_CANCELLED', invalidIds: [...sources.get(mid)]
    });
    recalls.add(reason);
    controller.abort(reason);
  };
  if (!readers.has(db)) readers.set(db, new Map());
  const byChat = readers.get(db);
  if (!byChat.has(chatKey)) byChat.set(chatKey, new Set());
  const jobs = byChat.get(chatKey);
  jobs.add(cancel);
  try {
    // 防止先撤回、后取图。预检只读入消息状态，不解析历史正文。
    for (const mid of sources.keys()) {
      if (store.deliverySource?.(chatKey, mid, true)?.eventKind === 'recalled') cancel(mid);
    }
    combined.throwIfAborted();
    const result = await run(combined);
    combined.throwIfAborted();
    return result;
  } catch (error) {
    combined.throwIfAborted();
    throw error;
  } finally {
    jobs.delete(cancel);
    if (!jobs.size) byChat.delete(chatKey);
    if (!byChat.size) readers.delete(db);
  }
}

// 旧适配器可能忽略 signal。取消时停止等待，不让迟到的响应继续回填消息或发起下载。
export async function readMediaSource(signal, start) {
  signal?.throwIfAborted();
  if (!signal) return start();
  let listener;
  const cancelled = new Promise((_, reject) => {
    listener = addAbortListener(signal, () => reject(signal.reason));
  });
  try {
    const result = await Promise.race([start(), cancelled]);
    signal.throwIfAborted();
    return result;
  } finally {
    listener[Symbol.dispose]();
  }
}
