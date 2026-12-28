import { entry, rememberCorrection } from './store-message.js';
import { transaction } from './store-transaction.js';

/**
 * 入站延迟富化的收尾（Issue #85）。
 * 消息先以 state='deferred' 落库：不进 unread、不会被唤醒；后台解析引用/@昵称/合并转发，
 * 过完黑名单后 updateDeferredMessage() 再 finalizeDeferred() 放行。
 * release_state 区分"放行后要等模型处理（pending）"还是"只存档（acked）"。
 */

export function updateDeferredMessage(db, chatKey, id, { text, reply, media }) {
  return db.prepare(`UPDATE messages SET text=?, reply=?, media=?
      WHERE chat_key=? AND id=? AND state='deferred'`).run(
    String(text ?? ''),
    reply ? JSON.stringify(reply) : null,
    JSON.stringify(Array.isArray(media) ? media : []),
    chatKey,
    id
  ).changes;
}

/** 富化任务真正开始/继续排队时刷新年龄：兜底清扫只该收"开始后卡住"的行。 */
export function touchDeferred(db, chatKey, id) {
  return db.prepare(`UPDATE messages SET deferred_at=?
      WHERE chat_key=? AND id=? AND state='deferred'`).run(Date.now(), chatKey, id).changes;
}

/** 把 deferred 放行为 pending/acked；state 不传时按落库时的 release_state。 */
export function finalizeDeferred(store, chatKey, id, { state }) {
  const { db } = store;
  return transaction(store, () => {
    const row = db.prepare(
      "SELECT release_state,reply,chat_key,id,mid,sender_id,ts,text,self,event_kind FROM messages WHERE chat_key=? AND id=? AND state='deferred'"
    ).get(chatKey, id);
    if (!row) return '';
    const target = state === 'acked' || state === 'pending'
      ? state
      : (row.release_state === 'acked' ? 'acked' : 'pending');
    db.prepare("UPDATE messages SET state=?, release_state='', deferred_at=0 WHERE chat_key=? AND id=? AND state='deferred'")
      .run(target, chatKey, id);
    if (row.reply) rememberCorrection(db, chatKey, entry(row));
    return target;
  });
}

/** 富化后命中黑名单：这条还没被模型看到，按"从未落库"处理，并同步总数。 */
export function dropDeferredMessage(store, chatKey, id) {
  const { db } = store;
  // 先把正文改成拦截占位并标记 acked，再删行：万一 DELETE 失败/进程正好退出，
  // 留下的行也不会把黑名单正文带进后续提示词（启动清扫只会按 acked 放行）。
  const marked = db.prepare(`UPDATE messages
      SET release_state='acked', text='[内容已拦截]', reply=NULL, media='[]'
      WHERE chat_key=? AND id=? AND state='deferred'`).run(chatKey, id).changes;
  if (!marked) return false;
  return transaction(store, () => {
    const removed = db.prepare("DELETE FROM messages WHERE chat_key=? AND id=? AND state='deferred'")
      .run(chatKey, id).changes;
    if (removed) {
      db.prepare('UPDATE chats SET message_count=MAX(0, message_count-1) WHERE chat_key=?').run(chatKey);
    }
    return Boolean(removed);
  });
}

/**
 * 把未完成的 deferred 按占位符放行。
 * @param {{olderThanMs?: number}} [options] 0 = 全部（启动）；大于 0 时只处理卡了这么久的行，
 *   供长跑进程的回收循环兜底（富化任务异常、停服竞态留下的残行）。
 */
export function releaseStaleDeferred(store, { olderThanMs }) {
  const { db } = store;
  const age = Math.max(0, Number(olderThanMs) || 0);
  const where = age > 0
    ? "state='deferred' AND (deferred_at=0 OR deferred_at<=?)"
    : "state='deferred'";
  const params = age > 0 ? [Date.now() - age] : [];
  if (!db.prepare(`SELECT 1 FROM messages WHERE ${where} LIMIT 1`).get(...params)) return [];
  return transaction(store, () => {
    const chats = db.prepare(`SELECT DISTINCT chat_key FROM messages WHERE ${where}`)
      .all(...params).map((row) => row.chat_key);
    if (!chats.length) return [];
    db.prepare(`UPDATE messages
        SET state=CASE WHEN release_state='acked' THEN 'acked' ELSE 'pending' END,
            release_state='', deferred_at=0
        WHERE ${where}`).run(...params);
    return chats;
  });
}
