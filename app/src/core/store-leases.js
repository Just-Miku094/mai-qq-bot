import { isDeepStrictEqual } from 'node:util';
import crypto from 'node:crypto';
import { fitUnreadBatch } from './unread-batch.js';
import { transaction } from './store-transaction.js';
import { NEXT_ID } from './store-message.js';
import { clearSettledSends } from './store-outbox.js';

// 该会话是否已有未回收的运行租约（leased）。claimUnread 会因此返回 null，
// 调用方（尤其是"到点派发提醒"这类会标记已完成的路径）需要在派发前先查这个，
// 否则会在静默空转之后照样把提醒标成已触发（2026-09-29 审查 P1）。
export function hasLeasedRun(db, chatKey) {
  return Boolean(db.prepare("SELECT 1 FROM runs WHERE chat_key=? AND state='leased'").get(chatKey));
}

function claimIntoLease(store, chatKey, {
  leaseId = null, limit = 100, maxChars = 32000, leaseMs = 240000, fromId = 0,
  expectedIds, expectedMessages
} = {}) {
  const { db } = store;
  return transaction(store, () => {
    if (leaseId ? !db.prepare("SELECT 1 FROM runs WHERE id=? AND chat_key=? AND state='leased'").get(leaseId, chatKey) : store.hasLeasedRun(chatKey)) return null;
    const pending = store.peekUnread(chatKey, Math.min(100, Math.max(1, limit)), fromId);
    if (!pending.length) return null;
    const messages = fitUnreadBatch(pending, maxChars);
    // 预检后可能有重试变为可领。比对实际批次，发生漂移就交给下一次调度。
    if (expectedIds !== undefined && (!Array.isArray(expectedIds)
      || messages.length !== expectedIds.length
      || messages.some((m, index) => m.id !== expectedIds[index]))) return null;
    // 插话准备媒体时，同一 ID 的正文、引用或附件可能已变更。
    if (expectedMessages !== undefined && !isDeepStrictEqual(messages, expectedMessages)) return null;
    const id = leaseId || crypto.randomUUID();
    if (!leaseId) db.prepare("INSERT INTO runs(id,chat_key,state,expires_at) VALUES (?,?,'leased',?)").run(id, chatKey, Date.now() + leaseMs);
    const upd = db.prepare("UPDATE messages SET state='leased',lease_id=?,attempts=attempts+1 WHERE chat_key=? AND id=?");
    for (const m of messages) upd.run(id, chatKey, m.id);
    if (leaseId) return { id, messages };
    const nextIncomingId = db.prepare(NEXT_ID).get(chatKey).next_id;
    return { id, messages, nextIncomingId };
  });
}

// fromId：degrade 闸门在队尾发现 @ 时，从那条开始领，别让更早的普通消息把 @ 挤出批次。
export function claimUnread(store, chatKey, opts) { return claimIntoLease(store, chatKey, opts); }

export function absorbPendingIntoLease(store, chatKey, leaseId, opts) {
  return (chatKey && leaseId && claimIntoLease(store, chatKey, {
    limit: 20, maxChars: 16000, ...opts, leaseId
  })?.messages) || [];
}

export function ackLease(store, id) {
  const { db } = store;
  return transaction(store, () => {
    const changed = db.prepare("UPDATE messages SET state='acked',lease_id=NULL WHERE lease_id=? AND state='leased'").run(id).changes;
    db.prepare("UPDATE runs SET state='acked' WHERE id=? AND state='leased'").run(id);
    clearSettledSends(db, id);
    return changed;
  });
}

export function failLease(store, id, error, { retryable, delayMs, maxAttempts, retire }) {
  const { db } = store;
  return transaction(store, () => {
    const held = store.hasEffects(id);
    // 原消息撤回后不能在恢复时重放。若外发未决则保留整批核对关系。
    if (!held) {
      db.prepare("UPDATE messages SET state='acked',lease_id=NULL WHERE lease_id=? AND state='leased' AND event_kind='recalled'").run(id);
      for (const key of retire) db.prepare("UPDATE messages SET state='acked',lease_id=NULL WHERE lease_id=? AND state='leased' AND id=?").run(id, key);
    }
    // held 的行把 run id 留在 lease_id 上（leased 之外的状态没有 lease 语义）：否则租约
    // 过期产生的 held 只剩 error 文本可认，逐条核对就永远释放不掉它们。
    db.prepare(`UPDATE messages SET state=CASE WHEN ? THEN 'held'
        WHEN attempts>=? OR ? THEN 'failed' ELSE 'pending' END,
        lease_id=CASE WHEN ? THEN ? ELSE NULL END,available_at=?,error=? WHERE lease_id=? AND state='leased'`)
      .run(held ? 1 : 0, maxAttempts, retryable ? 0 : 1, held ? 1 : 0, id, Date.now() + delayMs, String(error).slice(0, 1000), id);
    db.prepare("UPDATE runs SET state=?,error=? WHERE id=? AND state='leased'")
      .run(held ? 'held' : 'failed', String(error).slice(0, 1000), id);
    return held;
  });
}

/**
 * 回收「过期且没交回」的租约：硬崩溃/SIGKILL 留下的残行，以及执行真的卡死超过租约的情况。
 *
 * `live`＝本进程此刻仍在执行的那些租约 id，**必须排除**。理由：租约是 runTimeoutMs+60s，
 * 而那句 `setTimeout(() => controller.abort(...))` 只有在下一个 `signal.throwIfAborted()`
 * 检查点才生效 —— 执行卡在一个不响应 abort 的 await 里（工具内没有 signal 的长网络/转码）时，
 * 租约会先到期。此时回收会以 hasEffects()==false 把消息放回 pending、把 run 置 failed，
 * 可那个执行还活着：它稍后照样把消息发出去，收尾的 ackLease/failLease 因为 state 已不是
 * 'leased' 而 0 行生效 —— 同一个批次于是留在 pending，被下一个 drain 再处理一遍（重复回复）。
 * 把「还在跑的」留给它自己的收尾路径处理，才不会有这个窗口（2026-10-09 全面审查）。
 */
export function recoverExpired(store, now, { live }) {
  const { db } = store;
  const runs = db.prepare("SELECT id FROM runs WHERE state='leased' AND expires_at<=?").all(now);
  let recovered = 0;
  for (const run of runs) {
    if (live && live.has(run.id)) continue;
    store.failLease(run.id, 'Lease expired or process interrupted', { delayMs: 0 });
    recovered += 1;
  }
  return recovered;
}

/**
 * 启动时收口上一条命留下的所有 leased run。
 * 实例锁保证此刻没有另一个进程持有这些租约；它们的 expires_at 可能还没到
 * （默认 4 分钟），不能等 recoverExpired 的过期条件，否则该会话在重启后
 * 会短暂卡在"有租约但没人跑"：新消息 claim 不到、提醒也被推迟。
 */
export function failLeasedRunsAtStartup(store) {
  const { db } = store;
  const runs = db.prepare("SELECT id FROM runs WHERE state='leased'").all();
  for (const run of runs) {
    store.failLease(run.id, 'Process restarted while run was leased', { delayMs: 0 });
  }
  return runs.length;
}

/**
 * 清掉终态且早已过期的运行行（expires_at 当创建时间的近似；leased 行不归保留期管）。
 * 启动时清一次，之后由每日保留期调度复用（console/app.js 的 retentionPruneTargets）——
 * 只清一次等于永不清理（2026-10-09 审查，与三个台账同一教训）。
 * 清理失败不影响调用方（启动路径与每日调度都不该被它拖住）。
 * @param {number} retentionDays 保留天数（默认 90，与启动清理的旧口径一致）
 * @returns {number} 实际删除的行数
 */
export function pruneRuns(db, retentionDays) {
  const days = Math.max(1, Number(retentionDays) || 90);
  try {
    const result = db.prepare("DELETE FROM runs WHERE state != 'leased' AND expires_at <= ?")
      .run(Date.now() - days * 24 * 3600 * 1000);
    return Number(result?.changes) || 0;
  } catch {
    return 0;
  }
}

export function retryFailed(db, chatKey) {
  // Unknown/partially sent batches require operator review and are deliberately excluded.
  return db.prepare(`UPDATE messages SET state='pending',attempts=0,available_at=0
      WHERE chat_key=? AND state='failed'`).run(chatKey).changes;
}
