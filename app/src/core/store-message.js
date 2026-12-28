import { authoredMessageText } from './util.js';

// A correction is not a deletion. Keep the original in history but never
// reuse it as proof after its author's explicit retraction, even if the
// retraction itself is later withdrawn. Do not infer links from timestamps.
export function rememberCorrection(db, key, item) {
  if (!item?.reply || item.self || item.eventKind !== 'message'
    || !/^[1-9]\d*$/u.test(item.senderId) || item.reply.self
    || !/^-?\d+$/u.test(item.reply.messageId)) return;
  const text = authoredMessageText(item);
  if (!text || /[？?“”「」]|转述|转发|引用|别人说|听说/u.test(text)
    || !/^(?:我|这个|这条|刚刚|刚才|上面|前面|之前|那条|上一条|的|说的|发的|\s){0,12}(?:更正|纠正|说错了|写错了|发错了|记错了|口误|搞错了|作废|撤销|不算了|改成\d|改为\d)/u.test(text)) return;
  db.prepare(`INSERT OR IGNORE INTO corrected_sources(chat_key,mid)
    SELECT chat_key,mid FROM messages WHERE chat_key=? AND mid=? AND sender_id=?
      AND self=0 AND event_kind='message' AND id<? AND ts<=?`)
    .run(key, String(item.reply.messageId), item.senderId, item.id, item.ts);
}

// Raw SQLite lookups. Normalize only at the public boundary, never on ingest.
export const MESSAGE_BY_ID = 'SELECT * FROM messages WHERE chat_key=? AND id=?';
export const MESSAGE_BY_MID = 'SELECT * FROM messages WHERE chat_key=? AND mid=?';
export const NEXT_ID = 'SELECT next_id FROM chats WHERE chat_key=?';

// Only consulted on a miss. An offline read-only historical snapshot can
// predate this table. Other read errors must not authorize a replay.
const receiptReads = new WeakMap();
export function retiredMessage(db, chatKey, mid) {
  if (!mid) return null;
  if (!receiptReads.has(db)) {
    const available = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='recalled_messages'").get();
    receiptReads.set(db, available ? db.prepare('SELECT 1 FROM recalled_messages WHERE chat_key=? AND mid=?') : null);
  }
  if (!receiptReads.get(db)?.get(chatKey, mid)) return null;
  return { chat_key: chatKey, id: null, mid, text: '[消息已撤回]', event_kind: 'recalled', state: 'acked' };
}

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
