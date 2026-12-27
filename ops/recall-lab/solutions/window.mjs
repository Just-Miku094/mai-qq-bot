// Deliberately conservative ablation, not the production policy.
// IDs come from the actual question, never from a display-name lookup.
export function blocked(store, chatKey, q, at) {
  if (!store?.db || !q || q.self || q.revoked || q.chatKey !== chatKey
    || !/^[1-9]\d*$/.test(q.senderId) || !Number.isSafeInteger(q.ts)
    || !Number.isSafeInteger(at) || at <= 0 || at >= q.ts) return true;
  try {
    const row = store.db.prepare(
      "SELECT 1 FROM messages WHERE chat_key=? AND sender_id=? AND self=0 AND event_kind='recalled' AND ts BETWEEN ? AND ? LIMIT 1"
    ).get(chatKey, q.senderId, at - 30 * 60000, at);
    return Boolean(row);
  } catch {
    return true;
  }
}

export function allowed(card, store, chatKey, triggers) {
  if (card?.scopeKey !== chatKey) return card?.scopeKey === 'owner-global'
    && card.participants?.every(name => name === '机器人') === true;
  const q = triggers?.length === 1 && triggers[0];
  const at = card.source?.createdAt;
  return !blocked(store, chatKey, q, at);
}
