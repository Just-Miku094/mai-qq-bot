// Read-only member and identity lookups. Optional index creation lives with the schema.

export function activeMembers(db, chatKey, limit) {
  return db.prepare(`SELECT sender_id AS userId, sender_name AS name, MAX(ts) AS lastTs,
      COUNT(*) AS count FROM messages WHERE chat_key=? AND self=0
      GROUP BY sender_id ORDER BY lastTs DESC LIMIT ?`).all(chatKey, Math.max(1, limit));
}

/**
 * 本会话成员名单（最近一次名字，按名字长度倒序：@ 解析时最长匹配先命中）。
 * 只读 message 表的 sender_name；备注优先的显示名由调用方用 displayNameOf 叠加。
 */
export function memberNames(db, chatKey, { limit }) {
  return db.prepare(`SELECT m.sender_id AS userId, m.sender_name AS name, m.ts AS lastTs,
      g.count AS count
      FROM messages m
      JOIN (
        SELECT chat_key, sender_id, MAX(id) AS maxId, COUNT(*) AS count
        FROM messages
        WHERE chat_key=? AND self=0 AND sender_id<>'' AND sender_name<>''
        GROUP BY chat_key, sender_id
      ) g ON m.id=g.maxId AND m.chat_key=g.chat_key AND m.sender_id=g.sender_id
      ORDER BY length(m.sender_name) DESC, m.ts DESC LIMIT ?`)
    .all(chatKey, Math.max(1, Math.min(10000, Number(limit) || 5000)))
    .map((row) => ({ userId: String(row.userId || ''), name: String(row.name || ''), lastTs: Number(row.lastTs) || 0, count: Number(row.count) || 0 }));
}

/**
 * 本会话出现过的全部 (QQ, 群名片) 组合，包括改名前的历史名字。
 * 只给低频的按名字反查用；limit 截断时调用方必须 fail closed（宁可报错也不猜人）。
 */
export function memberNameHistory(db, chatKey, { limit }) {
  const cap = Math.max(1, Math.min(50000, Number(limit) || 20000));
  return db.prepare(`SELECT sender_id AS userId, sender_name AS name,
      MAX(ts) AS lastTs, COUNT(*) AS count
      FROM messages
      WHERE chat_key=? AND self=0 AND sender_id<>'' AND sender_name<>''
      GROUP BY sender_id, sender_name
      ORDER BY lastTs DESC LIMIT ?`)
    .all(chatKey, cap)
    .map((row) => ({
      userId: String(row.userId || ''),
      name: String(row.name || ''),
      lastTs: Number(row.lastTs) || 0,
      count: Number(row.count) || 0
    }));
}

/**
 * 按昵称找 QQ：精确命中优先，其次成员名以该昵称开头；多个不同 QQ 命中就返回 null。
 * 宁可不 @，也不能因为重名猜错人。
 */
export function memberByName(store, chatKey, name) {
  const query = String(name ?? '').trim().replace(/^@+/, '').toLowerCase();
  if (!query) return null;
  const members = store.memberNames(chatKey).filter((member) => member.name);
  const unique = (rows) => {
    const ids = new Set(rows.map((row) => row.userId));
    return ids.size === 1 ? rows[0] : null;
  };
  return unique(members.filter((member) => member.name.toLowerCase() === query))
    || unique(members.filter((member) => member.name.toLowerCase().startsWith(query)));
}

/**
 * 这些 QQ 各自在哪些会话露过面、在那边叫什么；不搬消息内容。
 * 返回 { [userId]: [{ chatKey, name, lastTs, count }] }。
 */
export function personChatIndex(db, userIds) {
  const ids = [...new Set((Array.isArray(userIds) ? userIds : [])
    .map((id) => String(id ?? '').trim()).filter((id) => /^\d{1,15}$/.test(id)))].slice(0, 200);
  if (!ids.length) return {};
  const placeholders = ids.map(() => '?').join(',');
  const rows = db.prepare(`SELECT m.chat_key AS chatKey, m.sender_id AS userId,
      m.sender_name AS name, m.ts AS lastTs, g.count AS count
      FROM messages m
      JOIN (
        SELECT chat_key, sender_id, MAX(id) AS maxId, COUNT(*) AS count
        FROM messages
        WHERE self=0 AND sender_id IN (${placeholders})
        GROUP BY chat_key, sender_id
      ) g ON m.id=g.maxId AND m.chat_key=g.chat_key AND m.sender_id=g.sender_id
      ORDER BY m.ts DESC LIMIT 1000`).all(...ids);
  const out = Object.fromEntries(ids.map((id) => [id, []]));
  for (const row of rows) {
    const userId = String(row.userId || '');
    if (!out[userId]) continue;
    out[userId].push({
      chatKey: String(row.chatKey || ''),
      name: String(row.name || ''),
      lastTs: Number(row.lastTs) || 0,
      count: Number(row.count) || 0
    });
  }
  return out;
}

export function hasParticipant(db, chatKey, userId) {
  const id = String(userId ?? '').trim();
  if (!id) return false;
  return Boolean(db.prepare(`SELECT 1 FROM messages
      WHERE chat_key=? AND self=0 AND sender_id=? LIMIT 1`).get(chatKey, id));
}

export function friendEligibilityMetrics(db, chatKey, userId, { since, until, exchangeWindowMs, selfId }) {
  const source = String(chatKey || '');
  const uin = String(userId || '').trim();
  if (!/^(group|private):\d+$/.test(source) || !/^\d{1,15}$/.test(uin)) {
    return { messageCount: 0, activeDays: 0, directExchanges: 0 };
  }
  const start = Math.max(0, Number(since) || 0);
  const end = Math.max(start, Number(until) || Date.now());
  const incoming = db.prepare(`
      SELECT id, ts, reply, mentions_self
      FROM messages
      WHERE chat_key=? AND self=0 AND sender_id=? AND ts BETWEEN ? AND ?
        AND event_kind='message'
      ORDER BY ts, id
      LIMIT 10000
    `).all(source, uin, start, end);
  const activeDays = new Set(incoming.map((row) =>
    new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(new Date(Number(row.ts) || 0)))).size;
  const privateChat = source === `private:${uin}`;
  const directIncoming = incoming.filter((row) => {
    if (privateChat) return true;
    if (Number(row.mentions_self)) return true;
    try {
      const reply = row.reply ? JSON.parse(row.reply) : null;
      return ['self', String(selfId || '')].includes(String(reply?.senderId || ''));
    } catch {
      return false;
    }
  });
  const outgoing = db.prepare(`
      SELECT id, ts
      FROM messages
      WHERE chat_key=? AND self=1 AND ts BETWEEN ? AND ?
        AND event_kind='message'
        AND (?=1 OR target_user_id=?)
      ORDER BY ts, id
      LIMIT 10000
    `).all(source, start, end, privateChat ? 1 : 0, uin);
  let directExchanges = 0;
  let lastExchangeAt = -Infinity;
  let outgoingIndex = 0;
  for (const input of directIncoming) {
    while (
      outgoingIndex < outgoing.length
      && Number(outgoing[outgoingIndex].ts) < Number(input.ts) - exchangeWindowMs
    ) outgoingIndex += 1;
    const output = outgoing[outgoingIndex];
    if (!output || Math.abs(Number(output.ts) - Number(input.ts)) > exchangeWindowMs) continue;
    const at = Math.max(Number(input.ts), Number(output.ts));
    if (at - lastExchangeAt < exchangeWindowMs) continue;
    directExchanges += 1;
    lastExchangeAt = at;
    outgoingIndex += 1;
  }
  return {
    messageCount: incoming.length,
    activeDays,
    directExchanges
  };
}

export function friendReviewHistory(db, chatKey, userId, { since, until, maxCandidate, maxAgent, maxChars }) {
  const source = String(chatKey || '');
  const uin = String(userId || '').trim();
  if (!/^(group|private):\d+$/.test(source) || !/^\d{1,15}$/.test(uin)) {
    return { messages: [], evidenceIds: [], truncated: false };
  }
  const privateChat = source === `private:${uin}`;
  const candidateRows = db.prepare(`
      SELECT * FROM messages
      WHERE chat_key=? AND self=0 AND sender_id=? AND ts BETWEEN ? AND ?
        AND event_kind='message'
      ORDER BY ts DESC, id DESC
      LIMIT ?
    `).all(
    source,
    uin,
    Math.max(0, Number(since) || 0),
    Number(until) || Date.now(),
    Math.min(100, Math.max(1, Number(maxCandidate) || 24))
  );
  const agentRows = db.prepare(`
      SELECT * FROM messages
      WHERE chat_key=? AND self=1 AND ts BETWEEN ? AND ?
        AND event_kind='message'
        AND (?=1 OR target_user_id=?)
      ORDER BY ts DESC, id DESC
      LIMIT ?
    `).all(
    source,
    Math.max(0, Number(since) || 0),
    Number(until) || Date.now(),
    privateChat ? 1 : 0,
    uin,
    Math.min(100, Math.max(1, Number(maxAgent) || 24))
  );
  const rows = [...candidateRows, ...agentRows]
    .sort((a, b) => Number(a.ts) - Number(b.ts) || Number(a.id) - Number(b.id));
  const messages = [];
  let chars = 0;
  let truncated = false;
  for (const row of rows) {
    const text = String(row.text || '').replace(/\s+/g, ' ').trim().slice(0, 400);
    const size = text.length + 120;
    if (messages.length && chars + size > Math.max(1000, Number(maxChars) || 12000)) {
      truncated = true;
      continue;
    }
    const id = `message:${source}:${row.id}`;
    messages.push({
      id,
      at: Number(row.ts) || 0,
      speaker: Number(row.self) ? 'agent' : 'candidate',
      text
    });
    chars += size;
  }
  return {
    messages,
    evidenceIds: messages.map((message) => message.id),
    truncated
  };
}

/**
 * 返回按 QQ / 会话 / 昵称聚合的只读活动快照。
 * 不在构造阶段自动执行，确保实验开关关闭时数据库结构和查询成本均不变化。
 */
export function identityActivityRows(db) {
  return db.prepare(`
      SELECT sender_id AS userId, chat_key AS chatKey, sender_name AS name,
        COUNT(*) AS messageCount, MIN(ts) AS firstSeenAt, MAX(ts) AS lastSeenAt
      FROM messages
      WHERE self=0 AND sender_id!=''
      GROUP BY sender_id, chat_key, sender_name
      ORDER BY lastSeenAt DESC
    `).all().map((row) => ({
    userId: String(row.userId || ''),
    chatKey: String(row.chatKey || ''),
    name: String(row.name || ''),
    messageCount: Number(row.messageCount) || 0,
    firstSeenAt: Number(row.firstSeenAt) || 0,
    lastSeenAt: Number(row.lastSeenAt) || 0
  }));
}
