import { parseReply } from './store-message.js';
import { transaction } from './store-transaction.js';
import { emptyQueueCounts, QUEUE_PREDICATE } from './store-queue-states.js';

const MARK_PENDING = "UPDATE messages SET state='acked' WHERE chat_key=? AND id=? AND state='pending'";

export function listChats(db) { return db.prepare('SELECT chat_key FROM chats ORDER BY chat_key').all().map((r) => r.chat_key); }

/** 入站处理队列的低基数计数与最老一条的年龄（控制台 /api/metrics 用）。 */
export function queueStats(db) {
  const rows = db.prepare(`SELECT state, COUNT(*) AS n,
      MIN(CASE WHEN state='deferred' AND deferred_at>0 THEN deferred_at ELSE ts END) AS oldest
      FROM messages WHERE ${QUEUE_PREDICATE} GROUP BY state`).all();
  const byState = emptyQueueCounts();
  let oldestAt = 0;
  for (const row of rows) {
    const state = String(row?.state || '');
    if (Object.hasOwn(byState, state)) byState[state] = Number(row.n) || 0;
    const oldest = Number(row?.oldest) || 0;
    if (oldest && (!oldestAt || oldest < oldestAt)) oldestAt = oldest;
  }
  return {
    byState,
    oldestAt,
    oldestAgeMs: oldestAt ? Math.max(0, Date.now() - oldestAt) : 0
  };
}

/** 与 somePending 同一次扫描，返回命中的那条（带 id，degrade 闸门用它从 @ 处开始领取）。 */
export function findPending(reads, chatKey, matcher) {
  if (!matcher || typeof matcher.test !== 'function') return null;
  const now = Date.now();
  let lastId = -1;
  // 上限只是防病态积压（几十万条）把 CPU 吃满；正常量级几页就扫完。
  for (let page = 0; page < 40; page += 1) {
    const rows = reads.pendingPage(chatKey, now, lastId);
    if (!rows.length) return null;
    for (const row of rows) {
      const reply = parseReply(row.reply);
      const candidate = {
        id: Number(row.id),
        senderId: row.sender_id,
        mentionsSelf: Boolean(row.mentions_self),
        eventKind: String(row.event_kind || 'message'),
        targetUserId: String(row.target_user_id || ''),
        reply
      };
      if (matcher.test(candidate)) return candidate;
    }
    const nextId = Number(rows[rows.length - 1].id);
    // id 超出 Number 安全整数时 Number() 会舍入；不前进就停，避免同一页无限循环。
    if (!Number.isFinite(nextId) || nextId <= lastId) return null;
    lastId = nextId;
  }
  return null;
}

export function markRead(store, chatKey, ids) {
  const { db } = store;
  return transaction(store, () => {
    let n = 0;
    const stmt = db.prepare(MARK_PENDING);
    for (const id of ids) n += stmt.run(chatKey, id).changes;
    return n;
  });
}

/** 把未读全部标记已读；includeDeferred 用于“丢弃积压”，在途 deferred 也要一并收口。 */
export function markAllRead(store, chatKey, { includeDeferred }) {
  const { db } = store;
  return transaction(store, () => {
    let changes = db.prepare(`UPDATE messages SET state='acked' WHERE chat_key=? AND state='pending'`).run(chatKey).changes;
    if (includeDeferred) {
      changes += db.prepare(`UPDATE messages SET state='acked', release_state='', deferred_at=0
          WHERE chat_key=? AND state='deferred'`).run(chatKey).changes;
    }
    return changes;
  });
}

export function keepLatestPending(store, chatKey, { limit, maxChars }) {
  const { db } = store;
  return transaction(store, () => {
    const pending = db.prepare(`SELECT id, text FROM messages
        WHERE chat_key=? AND state='pending' ORDER BY id DESC`).all(chatKey);
    const keep = new Set();
    let chars = 0;
    for (const row of pending) {
      const length = Math.min(String(row.text || '').length, 2000) + 100;
      if (keep.size >= Math.max(1, Number(limit) || 100)) break;
      if (keep.size && chars + length > Math.max(1000, Number(maxChars) || 32000)) break;
      keep.add(Number(row.id));
      chars += length;
    }
    const mark = db.prepare(MARK_PENDING);
    let discarded = 0;
    for (const row of pending) {
      if (!keep.has(Number(row.id))) discarded += mark.run(chatKey, row.id).changes;
    }
    return { kept: keep.size, discarded };
  });
}

// Administrative compatibility API. Agent execution uses claimUnread/ackLease instead.
export function drainUnread(store, chatKey) {
  const messages = store.peekUnread(chatKey, 1000000);
  store.markRead(chatKey, messages.map((m) => m.id));
  return messages;
}
