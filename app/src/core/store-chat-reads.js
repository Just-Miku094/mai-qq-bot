// 固定数量的语句随 ChatStore 连接创建和关闭。只复用执行计划，不缓存消息或会话结果。
// held 与未知外发可能是同一轮，按运行去重后取较大值。完整概览和入站闸门共享此定义。
const BLOCKED = `MAX(
  (SELECT COUNT(*) FROM messages WHERE chat_key=$chat AND state='held'),
  (SELECT COUNT(DISTINCT COALESCE(run_id,id)) FROM outbox
    WHERE chat_key=$chat AND state IN ('sending','unknown'))
)`;

// 独立子查询保留各自索引，避免把消息与发件箱连接成多倍行。即使会话为空也返回一行。
// 最新消息按时间而非导入顺序，同一时间取本地 id 较大者。
const OVERVIEW = `SELECT
  COALESCE((SELECT message_count FROM chats WHERE chat_key=$chat),0) AS total,
  (SELECT COUNT(*) FROM messages WHERE chat_key=$chat AND state IN ('pending','leased')) AS unread,
  (SELECT COUNT(*) FROM messages WHERE chat_key=$chat AND state='failed') AS failed,
  ${BLOCKED} AS held,
  latest.ts AS lastTs, latest.text AS lastText
  FROM (SELECT 1) AS anchor LEFT JOIN (
    SELECT ts,text FROM messages WHERE chat_key=$chat ORDER BY ts DESC,id DESC LIMIT 1
  ) AS latest ON 1`;

// 固定走按 id 有序的局部索引。只用 available_at 范围索引会让积压时每翻一页都重排。
// 首页 / 从指定消息开始领取包含起点，扫描下一页则排除上页末项。
const QUEUE = `FROM messages INDEXED BY messages_ready_by_id
  WHERE chat_key=? AND self=0 AND state='pending' AND available_at<=?`;

export function createChatReads(db) {
  const overview = db.prepare(OVERVIEW);
  const held = db.prepare(`SELECT ${BLOCKED} AS n`);
  // 概览含在途和等待重试，入站可用数只含已到时间的非自身 pending。
  const ready = db.prepare(`SELECT COUNT(*) AS n FROM messages
    WHERE chat_key=? AND self=0 AND state='pending' AND available_at<=?`);
  const first = db.prepare(`SELECT * ${QUEUE} ORDER BY id LIMIT ?`);
  const from = db.prepare(`SELECT * ${QUEUE} AND id>=? ORDER BY id LIMIT ?`);
  const page = db.prepare(`SELECT id,sender_id,mentions_self,event_kind,target_user_id,reply
    ${QUEUE} AND id>? ORDER BY id LIMIT 500`);
  const openThread = db.prepare("SELECT * FROM conversation_threads WHERE chat_key=? AND state!='closed'");
  const thread = db.prepare('SELECT * FROM conversation_threads WHERE chat_key=?');
  const busy = db.prepare(`SELECT 1 FROM runs WHERE chat_key=? AND state='leased'
    UNION ALL SELECT 1 FROM messages WHERE chat_key=? AND state IN ('pending','leased','deferred') LIMIT 1`);

  return {
    overview: (chatKey) => overview.get({ $chat: chatKey }),
    held: (chatKey) => held.get({ $chat: chatKey }).n,
    ready: (chatKey, now) => ready.get(chatKey, now).n,
    peek: (chatKey, now, fromId, take) => fromId > 0
      ? from.all(chatKey, now, fromId, take)
      : first.all(chatKey, now, take),
    pendingPage: (chatKey, now, lastId) => page.all(chatKey, now, lastId),
    openThread: (chatKey) => openThread.all(chatKey),
    thread: (chatKey) => thread.get(chatKey),
    busy: (chatKey) => Boolean(busy.get(chatKey, chatKey))
  };
}

export function chatMeta(chatKey, row, thread) {
  return {
    chatKey,
    total: Number(row.total) || 0,
    unread: row.unread,
    failed: row.failed,
    held: row.held,
    lastTs: row.lastTs || 0,
    lastText: row.lastText || '',
    thread: thread ? {
      threadId: thread.threadId,
      mode: thread.mode,
      state: thread.state,
      disposition: thread.disposition,
      topic: thread.topic,
      participantCount: thread.participantIds.length,
      engagedUntil: thread.engagedUntil,
      idleDeadline: thread.idleDeadline,
      hardDeadline: thread.hardDeadline,
      resumeArmedUntil: thread.resumeArmedUntil,
      expiresAt: thread.expiresAt,
      transcriptChars: thread.transcriptChars,
      version: thread.version
    } : null
  };
}
