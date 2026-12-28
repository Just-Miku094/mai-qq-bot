import { entry, retiredMessage, normalizeMid, MESSAGE_BY_ID, MESSAGE_BY_MID } from './store-message.js';

export function getMessage(db, chatKey, id) {
  const row = db.prepare(MESSAGE_BY_ID).get(chatKey, id);
  return row ? entry(row) : null;
}

/** 最近一条机器人自己发言的时间；不要从 recent(limit:100) 里过滤（活跃群会误判成没说过）。 */
export function lastSelfMessageAt(db, chatKey) {
  const row = db.prepare(`SELECT ts FROM messages
      WHERE chat_key=? AND self=1 ORDER BY ts DESC, id DESC LIMIT 1`).get(String(chatKey || ''));
  return Number(row?.ts) || 0;
}

export function recent(db, chatKey, {
  limit, offset, includeSelf, readOnly, afterId, beforeId, fromId,
  scope
}) {
  // afterId：增量消费按 id **升序**取"游标之后最早的一批"；积压超过 limit 时下一轮继续，
  // 不能按 DESC 取最新 N 条再 reverse —— 那会把落在窗口外的最老消息静默跳过（游戏丢票）。
  // beforeId：控制台向上翻页，取"比这个 id 更老的最新 N 条"，仍按时间正序返回。
  // 非增量调用仍保持"最新 N 条、按时间正序返回"的既有语义。
  // fromId：显式从"最老一条"开始正向取（全量导出用）；与 afterId 不同，0 也有意义。
  // scope='private'：只给"私聊共享上下文"用，读所有 private:*，按 ts 排序（跨会话没有可比 id）。
  // scope='all'：群聊与私聊共用上下文（issue #14 第二项），读所有会话，同样按 ts 排序。
  const after = Number(afterId) > 0 ? Number(afterId) : 0;
  const before = !after && Number(beforeId) > 0 ? Number(beforeId) : 0;
  const filters = `${includeSelf ? '' : 'AND self=0'} ${readOnly ? "AND state='acked'" : ''}`;
  if (scope === 'private' && String(chatKey || '').startsWith('private:')) {
    const rows = db.prepare(`SELECT * FROM messages WHERE chat_key LIKE 'private:%' ${filters}
        ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?`)
      .all(Math.max(1, Number(limit) || 1), Math.max(0, Number(offset) || 0));
    return rows.reverse().map(entry);
  }
  if (scope === 'all') {
    const rows = db.prepare(`SELECT * FROM messages WHERE 1=1 ${filters}
        ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?`)
      .all(Math.max(1, Number(limit) || 1), Math.max(0, Number(offset) || 0));
    return rows.reverse().map(entry);
  }
  if (fromId !== null && fromId !== undefined) {
    const rows = db.prepare(`SELECT * FROM messages WHERE chat_key=? ${filters}
        AND id >= ? ORDER BY id ASC LIMIT ?`)
      .all(chatKey, Math.max(0, Number(fromId) || 0), Math.max(1, Number(limit) || 1));
    return rows.map(entry);
  }
  if (after) {
    const rows = db.prepare(`SELECT * FROM messages WHERE chat_key=? ${filters}
        AND id > ? ORDER BY id ASC LIMIT ?`)
      .all(chatKey, after, Math.max(1, Number(limit) || 1));
    return rows.map(entry);
  }
  if (before) {
    const rows = db.prepare(`SELECT * FROM messages WHERE chat_key=? ${filters}
        AND id < ? ORDER BY id DESC LIMIT ?`)
      .all(chatKey, before, Math.max(1, Number(limit) || 1));
    return rows.reverse().map(entry);
  }
  const rows = db.prepare(`SELECT * FROM messages WHERE chat_key=? ${filters}
      ORDER BY id DESC LIMIT ? OFFSET ?`)
    .all(chatKey, Math.max(1, Number(limit) || 1), Math.max(0, Number(offset) || 0));
  return rows.reverse().map(entry);
}

/** 某成员最近 N 条发言（时间正序；只读、不含自己）。记忆整理用来补充新证据。 */
export function recentBySender(db, chatKey, userId, limit) {
  const rows = db.prepare(`SELECT * FROM messages
      WHERE chat_key=? AND self=0 AND sender_id=? ORDER BY id DESC LIMIT ?`)
    .all(String(chatKey), String(userId), Math.max(1, Math.min(200, Number(limit) || 30)));
  return rows.reverse().map(entry);
}

/** 该会话最老一条消息的 id（没有返回 0）。全量导出从这里正向分页。 */
export function firstMessageId(db, chatKey) {
  const row = db.prepare('SELECT MIN(id) AS id FROM messages WHERE chat_key=?').get(String(chatKey));
  return Number(row?.id) || 0;
}

/**
 * 该会话在 ts 之后有没有自己的消息落库。
 * 提醒确认用它而不是"最新 N 条里翻"：唤醒期间涌入的消息可以把刚发出的自述挤出窗口。
 */
export function hasSelfSince(db, chatKey, ts) {
  return !!db.prepare('SELECT 1 FROM messages WHERE chat_key=? AND self=1 AND ts>=? LIMIT 1')
    .get(String(chatKey), Number(ts) || 0);
}

export function deliverySource(db, chatKey, value, byMid) {
  const source = db.prepare(`SELECT event_kind AS eventKind,sender_id AS senderId,self,state,lease_id FROM messages
      WHERE chat_key=? AND ${byMid ? 'mid' : 'id'}=?`).get(chatKey, byMid ? normalizeMid(value) : value);
  if (!source && byMid && retiredMessage(db, chatKey, normalizeMid(value))) return { eventKind: 'recalled' };
  return source;
}

export function findByMid(db, chatKey, mid) {
  const normalized = normalizeMid(mid);
  return entry(db.prepare(MESSAGE_BY_MID).get(chatKey, normalized) || retiredMessage(db, chatKey, normalized));
}

export function findByLocalId(db, chatKey, localId) {
  return entry(db.prepare(MESSAGE_BY_ID).get(chatKey, Number(localId)));
}
