import { createHash } from 'node:crypto';
import { getConfigGeneration } from '../core/config.js';

// Only the active tool call is shareable. The key is the turn context itself,
// never a line of dialogue, a user id, or a global cache of synthesized audio.
const flights = new WeakMap();
const recalls = new WeakMap();
const stats = {
  started: 0, joined: 0, blocked: 0, active: 0, peakActive: 0,
  dispatched: 0, cancelled: 0, recalled: 0, synthesisFailed: 0,
  sent: 0, sendFailed: 0, textFallback: 0, fallbackFailed: 0, handedBack: 0,
  followIncomplete: 0
};

export function voiceFlightStats() {
  return { ...stats };
}

export function countVoiceEvent(event) {
  if (Object.hasOwn(stats, event)) stats[event]++;
}

// This snapshot lives only until completion or abort. Compare both references
// and values: a config reload and an in-place edit must both prevent joining.
function identity(ctx, args, cfg) {
  const digest = createHash('sha256').update(JSON.stringify([
    ctx.chatKey, ctx.session?.id, ctx.session?.leaseId, getConfigGeneration(),
    cfg.tts, cfg.modelReplacement?.tts, args.text, args.emotion, args.meaning,
    args.followText, args.replyToMessageId, args.atUserId, args.done, args.summary
  ])).digest('hex');
  return [ctx.session, ctx.sender, ctx.store, ctx.signal, ctx.deliveryCurrent, cfg, digest];
}

export function joinVoiceFlight(ctx, args, cfg) {
  const flight = flights.get(ctx);
  if (flight && identity(ctx, args, cfg).every((part, i) => flight.key[i] === part)) {
    stats.joined++;
    return flight.promise.then(result => ({ ...result }));
  }
  stats.blocked++;
  return null;
}

export function notifyVoiceRecall(store, chatKey) {
  const listeners = recalls.get(store?.db)?.get(chatKey);
  if (listeners) for (const recheck of [...listeners]) recheck();
}

function watchRecall({ store, chatKey }, current, controller) {
  const db = store?.db;
  if (!db || typeof db !== 'object') return () => {};
  const chats = recalls.get(db) || new Map();
  recalls.set(db, chats);
  const listeners = chats.get(chatKey) || new Set();
  chats.set(chatKey, listeners);
  const recheck = () => {
    // A recall in the same chat is only a wakeup, not proof this turn is stale.
    try { if (current()) return; } catch { /* fail closed */ }
    controller.abort();
  };
  listeners.add(recheck);
  return () => {
    listeners.delete(recheck);
    if (!listeners.size) chats.delete(chatKey);
    if (!chats.size) recalls.delete(db);
  };
}

export function runVoiceFlight(ctx, args, cfg, current, task) {
  const recall = new AbortController();
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, recall.signal]) : recall.signal;
  const slot = { ...Promise.withResolvers(), key: identity(ctx, args, cfg) };
  const dispose = watchRecall(ctx, current, recall);
  flights.set(ctx, slot);
  stats.started++;
  stats.peakActive = Math.max(stats.peakActive, ++stats.active);
  const unlink = () => {
    flights.delete(ctx);
    dispose();
  };
  const cancel = () => {
    if (recall.signal.aborted) stats.recalled++;
    else stats.cancelled++;
    unlink();
  };
  signal.addEventListener('abort', cancel, { once: true });
  if (signal.aborted) cancel();
  let dispatched = false;
  const fetchFn = (...params) => {
    dispatched = true;
    stats.dispatched++;
    return fetch(...params);
  };
  // Publish before running the owner, including synchronous/reentrant adapters.
  // The promise resolves to a receipt only; forwarding audio is owner-only.
  const finish = () => {
    signal.removeEventListener('abort', cancel);
    unlink();
    stats.active--;
  };
  task({ signal, fetchFn, dispatched: () => dispatched, recalled: () => recall.signal.aborted })
    .finally(finish).then(slot.resolve, slot.reject);
  return slot.promise;
}
