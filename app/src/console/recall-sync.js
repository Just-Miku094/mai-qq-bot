// 入站撤回同步：群/私聊的 recall notice 不再只是“没反应”。
// 目标：待处理的消息不再唤醒模型；已存档的正文改成占位、清空媒体与引用，
// 后续提示词与工具最多只看到“消息已撤回”。
import { cancelMessageReads, rotateRecallRevision } from '../core/media-reads.js';
import { notifyProjectionRecall } from '../core/projection-guard.js';
import { invalidateSource } from '../living-memory/fact-repair.js';
import { noticeStamp } from './notice-dedup.js';
import { notifyVoiceRecall } from '../tools/voice-flight.js';
import { getConfig } from '../core/config.js';

const RECALLED_TEXT = '[消息已撤回]';

function chatKeyOf(event) {
  if (event?.notice_type === 'group_recall' && event.group_id != null) {
    return `group:${event.group_id}`;
  }
  if (event?.notice_type === 'friend_recall' && event.user_id != null) {
    return `private:${event.user_id}`;
  }
  return '';
}

export function recallNoticeKey(chatKey, event) {
  const mid = event?.message_id ?? '';
  const operator = event?.operator_id ?? event?.user_id ?? '';
  return `recall:${chatKey}:${mid}:${operator}:`
    + noticeStamp(event, [event?.notice_type, mid, operator, event?.group_id, event?.user_id]);
}

/**
 * 按平台 mid 把消息改为撤回占位。
 * - pending：标已读，避免下一轮被领取；
 * - deferred：收口为 acked，防止富化任务稍后把原文写回；
 * - leased：不改 state（否则 ackLease 失效），只清正文/媒体；
 * - acked：只改存档。
 */
export function markRecalled(store, chatKey, mid) {
  if (!store || typeof store.findByMid !== 'function' || typeof store.db?.prepare !== 'function') return null;
  const row = store.findByMid(chatKey, mid);
  if (!row) return null;
  // A crash between redaction and deferred release must not make a delayed
  // enrichment write back the original text. Preserve existing lease identity.
  if (row.id == null) return null;
  store.db.prepare(`UPDATE messages SET text=?, reply=NULL, media='[]', event_kind='recalled',
    state=CASE WHEN state IN ('pending','deferred') THEN 'acked' ELSE state END,
    deferred_at=0, release_state=''
    WHERE chat_key=? AND id=? AND mid=?`).run(RECALLED_TEXT, chatKey, row.id, row.mid);
  notifyProjectionRecall(store, chatKey, row.mid ?? mid);
  invalidateSource(store, chatKey, row.mid ?? mid);
  if (row.eventKind !== 'recalled') rotateRecallRevision(store, chatKey);
  cancelMessageReads(store, chatKey, row.mid ?? mid);
  notifyVoiceRecall(store, chatKey);
  return { id: row.id, mid: String(mid), previousState: row.state };
}

/**
 * 处理一条 recall notice。返回 true 表示事件已处理（即使没找到消息），
 * 调用方应停止后续 notice 分发。
 */
export function handleRecallNotice(event, { store, emit = () => {}, log = () => {}, dedup = null } = {}) {
  if (getConfig().conversation?.recallSyncEnabled === false) return false;
  const emitEvent = emit;
  const chatKey = chatKeyOf(event);
  const mid = event?.message_id;
  if (!chatKey || mid == null || String(mid) === '') return false;
  const changed = markRecalled(store, chatKey, mid);
  if (!changed) {
    log('[recall] 无可更新的消息');
    return true;
  }
  // Deduplicate notifications only after the durable write succeeds.
  if (dedup?.alreadySeen?.(recallNoticeKey(chatKey, event))) return true;
  try { emitEvent('chat-update', chatKey); } catch { /* 刷新失败不影响撤回 */ }
  try { emitEvent('message-recalled', { chatKey, id: changed.id, mid: changed.mid }); } catch { /* 同上 */ }
  log('[recall] 已标记撤回');
  return true;
}
