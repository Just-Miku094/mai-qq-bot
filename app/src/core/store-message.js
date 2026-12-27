// Raw SQLite lookups. Normalize only at the public boundary, never on ingest.
export const MESSAGE_BY_ID = 'SELECT * FROM messages WHERE chat_key=? AND id=?';
export const MESSAGE_BY_MID = 'SELECT * FROM messages WHERE chat_key=? AND mid=?';
export const NEXT_ID = 'SELECT next_id FROM chats WHERE chat_key=?';

export function entry(row) {
  if (!row) return null;
  const reply = parseReply(row.reply);
  return {
    ...row, chatKey: String(row.chat_key || ''), senderId: row.sender_id, senderName: row.sender_name,
    self: !!row.self, read: row.state === 'acked',
    reply,
    media: (() => { try { const parsed = JSON.parse(row.media || '[]'); return Array.isArray(parsed) ? parsed : []; } catch { return []; } })(),
    mentionsSelf: Boolean(row.mentions_self),
    targetUserId: String(row.target_user_id || ''),
    eventKind: String(row.event_kind || 'message')
  };
}

// 模型常把提示词里的 "#123" 连 # 一起传进来；消息 id 本身只可能是数字（可为负）。
export function normalizeMid(value) {
  return String(value ?? '').trim().replace(/^(?:#+|collected_)+/, '').trim();
}

// A corrupt reply must not prevent a history read or block the pending scan.
export function parseReply(value) {
  if (!value) return null;
  try { return JSON.parse(value); } catch { return null; }
}
