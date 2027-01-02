import { createHash } from 'node:crypto';
import { types } from 'node:util';
import { QUEUE_PREDICATE } from './store-queue-states.js';
import { transaction } from './store-transaction.js';

// listChats() 只包含已登记的会话。沿用 drainUnread 与 markAllRead 的不同口径。
// 两种操作只扫队列局部索引；历史、正文、引用和媒体均不进入预览或摘要。
const REGISTERED = 'EXISTS (SELECT 1 FROM chats WHERE chats.chat_key=messages.chat_key)';
const READY = "self=0 AND state='pending' AND available_at<=?";
const RESUME_LIMIT = 1_000_000; // 原 drainUnread 每会话上限，超出时拒绝整批。
const ACTIVATION = "state IN ('pending','deferred')";
const META = 'json_array(chat_key,id,mid,ts,state,self,event_kind,available_at,attempts,deferred_at,release_state)';
const PLAN = {
  'resume-skip': {
    index: 'messages_ready_by_id',
    select: READY,
    order: 'chat_key,id'
  },
  'activate-skip': {
    index: 'messages_queue_stats',
    select: QUEUE_PREDICATE + ' AND ' + ACTIVATION,
    order: 'state,ts,deferred_at,rowid'
  }
};

function stale() {
  return Object.assign(new Error('Backlog selection changed'), { code: 'BACKLOG_STALE' });
}

function scan(db, action, now) {
  if (typeof action !== 'string' || !Object.hasOwn(PLAN, action)) throw new TypeError('Unknown backlog action');
  const { index, select, order } = PLAN[action];
  const resume = action === 'resume-skip';
  const rows = db.prepare('SELECT state,chat_key,' + META + ' AS identity FROM messages INDEXED BY ' + index
    + ' WHERE ' + select + ' AND ' + REGISTERED + ' ORDER BY ' + order);
  const hash = createHash('sha256').update(action);
  let pending = 0;
  let deferred = 0;
  let lastChat;
  let perChat = 0;
  // 一条 SELECT 保持同一只读快照。SQLite 编码整数可避免先经 JS Number 舍入。
  for (const row of rows.iterate(...(resume ? [now] : []))) {
    if (resume) {
      if (row.chat_key !== lastChat) { lastChat = row.chat_key; perChat = 0; }
      if (++perChat > RESUME_LIMIT) {
        throw Object.assign(new Error('Backlog exceeds the per-chat limit'), { code: 'BACKLOG_LIMIT' });
      }
    }
    if (row.state === 'pending') pending++;
    else deferred++;
    hash.update(row.identity);
  }
  return { pending, deferred, digest: hash.digest('hex') };
}

export function backlogScope(db, action) {
  return scan(db, action, Date.now());
}

function acknowledge(db, action, now) {
  const resume = action === 'resume-skip';
  const pending = db.prepare("UPDATE messages INDEXED BY " + PLAN[action].index
    + " SET state='acked' WHERE " + (resume ? READY : QUEUE_PREDICATE + " AND state='pending'")
    + ' AND ' + REGISTERED).run(...(resume ? [now] : [])).changes;
  const deferred = resume ? 0 : db.prepare("UPDATE messages INDEXED BY messages_queue_stats"
    + " SET state='acked',release_state='',deferred_at=0 WHERE " + QUEUE_PREDICATE
    + " AND state='deferred' AND " + REGISTERED).run().changes;
  return { pending, deferred };
}

export function commitBacklog(store, action, expected, install) {
  // 本次操作自己持有最外层提交边界。回调只负责同步安装配置，禁止嵌套提交或等待外部 I/O。
  if (store.transactionDepth || typeof install !== 'function' || types.isAsyncFunction(install)) {
    throw new TypeError('A top-level synchronous backlog commit is required');
  }
  return transaction(store, () => {
    const now = Date.now(); // 等到写锁后取一次，核验和 UPDATE 使用同一时点。
    const scope = scan(store.db, action, now);
    if (scope.digest !== expected?.digest || scope.pending !== expected.pending
        || scope.deferred !== expected.deferred) throw stale();
    const result = acknowledge(store.db, action, now);
    if (result.pending !== scope.pending || result.deferred !== scope.deferred) throw stale();
    const installed = install();
    if (typeof installed?.then === 'function') {
      if (types.isPromise(installed)) installed.catch(() => {});
      throw new TypeError('Backlog installation cannot return a promise');
    }
    return result;
  });
}
