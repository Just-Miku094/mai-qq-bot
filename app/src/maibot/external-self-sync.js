// Synchronizes external self-sent messages (owner manual replies on the bot account
// or proxy-sent voice clips arriving via OneBot message_sent echo) with MaiSaka HeartFlow
// and the threaded per-participant continuation window.

const VALID_MODES = new Set(['legacy', 'threaded', 'lifecycle']);

export function resolveEffectiveConversationMode(cfg = {}, kind = '', id = '') {
  const conv = cfg?.conversation || {};
  const override = (kind === 'group' && conv.unifiedMode === false) ? conv.groupModes?.[id] : '';
  if (VALID_MODES.has(override)) return override;
  if (VALID_MODES.has(conv.mode)) return conv.mode;
  return 'legacy';
}

export function resolveExternalSelfTargets({
  chatKey = '',
  kind = '',
  id = '',
  stored = null,
  segments = null,
  selfId = '',
  store = null,
  windowMs = 180_000,
  now = Date.now()
} = {}) {
  const selfStr = String(selfId || '').trim();
  const seen = new Set();
  const participantIds = [];
  const add = (raw) => {
    const uid = String(raw ?? '').trim();
    if (!uid || uid === 'all' || (selfStr && uid === selfStr) || seen.has(uid)) return;
    seen.add(uid);
    participantIds.push(uid);
  };

  let lastHumanAt = 0;
  if (kind === 'private') add(id);

  if (Array.isArray(segments)) {
    for (const seg of segments) {
      if (seg?.type === 'at') add(seg?.data?.qq);
    }
  }
  if (stored?.reply?.senderId) add(stored.reply.senderId);

  if (!participantIds.length && chatKey && store?.db) {
    try {
      const cutoff = Math.max(0, Number(now) - Math.max(10_000, Number(windowMs) || 180_000));
      const row = store.db.prepare(
        "SELECT sender_id, ts FROM messages WHERE chat_key = ? AND self = 0 AND sender_id != '' AND ts >= ? ORDER BY id DESC LIMIT 1"
      ).get(chatKey, cutoff);
      if (row?.sender_id) {
        add(row.sender_id);
        lastHumanAt = Number(row.ts) || 0;
      }
    } catch {
      // Fail-soft: never break OneBot ingress on optional continuation inference.
    }
  }

  return { participantIds, lastHumanAt };
}

export function syncExternalSelfEcho({
  chatKey = '',
  kind = '',
  id = '',
  stored = null,
  segments = null,
  selfId = '',
  getConfig = null,
  store = null,
  heartFlow = null,
  now = Date.now()
} = {}) {
  if (!chatKey) return { warmed: false, threadUpdated: false, participantIds: [] };

  let warmed = false;
  try {
    if (typeof heartFlow?.observeExternalSelfReply === 'function') {
      heartFlow.observeExternalSelfReply(chatKey, { now });
      warmed = true;
    }
  } catch { /* non-fatal */ }

  const cfg = typeof getConfig === 'function' ? (getConfig() || {}) : {};
  const mode = resolveEffectiveConversationMode(cfg, kind, id);
  const conv = cfg?.conversation || {};
  const continuationWindowMs = Math.max(30_000, Number(conv.continuationWindowMs) || 180_000);
  const ttlMs = Math.max(60_000, Number(conv.threadTtlMs) || 1_800_000);

  if (mode !== 'threaded' || typeof store?.upsertConversationThread !== 'function') {
    return { warmed, threadUpdated: false, participantIds: [] };
  }

  const { participantIds, lastHumanAt } = resolveExternalSelfTargets({
    chatKey, kind, id, stored, segments, selfId, store, windowMs: continuationWindowMs, now
  });
  if (!participantIds.length) {
    return { warmed, threadUpdated: false, participantIds: [] };
  }

  try {
    store.upsertConversationThread(chatKey, {
      participantIds,
      lastMessageId: Number(stored?.id) || 0,
      lastHumanAt,
      lastAgentAt: now,
      continuationWindowMs,
      ttlMs
    });
    return { warmed, threadUpdated: true, participantIds };
  } catch {
    return { warmed, threadUpdated: false, participantIds };
  }
}
