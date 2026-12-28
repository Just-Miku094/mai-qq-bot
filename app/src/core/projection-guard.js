import { projectionValid } from '../living-memory/fact-source.js';

// Keep callback and references local to the in-flight model request. Neither is
// part of a request body, a media source, a persisted session or an ACP key.
const listeners = new WeakMap();
const cancelled = () => Object.assign(new Error('记忆原话已失效，停止本次请求'), {
  code: 'DELIVERY_CANCELLED', invalidIds: []
});

export function notifyProjectionRecall(store, chatKey, mid) {
  const active = listeners.get(store?.db)?.get(chatKey);
  if (!active?.size) return;
  for (const cancel of [...active]) {
    try { cancel(String(mid)); } catch { /* the synchronous guard remains authoritative */ }
  }
}

export async function withProjectionRequest({ store, chatKey, refs, signal, extraMids, assertRelated }, request) {
  if (refs == null || (Array.isArray(refs) && refs.length === 0)) return request({ signal });
  if (!projectionValid(store, chatKey, refs)) throw cancelled();
  const mids = new Set(refs.map(ref => ref.mid));
  // A verified number may also depend on a quoted reply or a photo's
  // previous caption. Keep those mids separate from the authored spans.
  for (const mid of extraMids || []) mids.add(String(mid));
  const stop = new AbortController();
  const linked = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  const db = store.db;
  if (!listeners.has(db)) listeners.set(db, new Map());
  const chats = listeners.get(db);
  if (!chats.has(chatKey)) chats.set(chatKey, new Set());
  const active = chats.get(chatKey);
  const cancel = mid => {
    if (mids.has(mid) && !linked.aborted) stop.abort(cancelled());
  };
  const beforeRequest = () => {
    linked.throwIfAborted();
    if (!projectionValid(store, chatKey, refs)) {
      stop.abort(cancelled());
      throw stop.signal.reason;
    }
    assertRelated?.();
  };
  active.add(cancel);
  try {
    const response = await request({ signal: linked, beforeRequest });
    beforeRequest();
    return response;
  } catch (error) {
    // A transport may wrap AbortError. Restore the cancellation classification
    // so that neither a retry, an automatic correction nor a fallback is sent.
    if (stop.signal.aborted) throw stop.signal.reason;
    beforeRequest();
    throw error;
  } finally {
    active.delete(cancel);
    if (!active.size) chats.delete(chatKey);
    if (!chats.size) listeners.delete(db);
  }
}
