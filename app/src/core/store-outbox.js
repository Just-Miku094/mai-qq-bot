import crypto from 'node:crypto';
import { transaction } from './store-transaction.js';
import {
  listUnknownOperations as listUnknownRows,
  reconcileUnknownRows as applyUnknownReconcile,
  autoReleaseStaleUnknown as autoReleaseUnknown,
  unknownSummary as unknownSummaryOf,
  unknownSummaryAll as unknownSummaryAllOf
} from './outbox-admin.js';

// Only terminal sends can be cleared after lease settlement. Manual reconciliation
// additionally handles unknown and sending, excluding runs still in flight.
const terminalStates = new Set(['sent', 'failed', 'reconciled_sent', 'reconciled_failed']);
const terminal = "state IN ('" + [...terminalStates].join("','") + "')";

export function clearSettledSends(db, runId) {
  db.prepare(`DELETE FROM outbox WHERE run_id=? AND ${terminal}`).run(runId);
}

function countStates(rows) {
  const outbox = {};
  for (const row of rows) outbox[String(row.state || 'unknown')] = Number(row.n) || 0;
  return outbox;
}

/** 发送 outbox 的各状态计数（低基数，控制台 /api/metrics 用）。 */
export function outboxStats(db) {
  const rows = db.prepare('SELECT state, COUNT(*) AS n FROM outbox GROUP BY state').all();
  const byState = {};
  let total = 0;
  for (const row of rows) {
    const state = String(row?.state || 'unknown');
    const count = Number(row.n) || 0;
    byState[state] = count;
    total += count;
  }
  return { total, byState };
}

export function completeRun(db, id) {
  return db.prepare("DELETE FROM outbox WHERE run_id=? AND state IN ('sent','failed')").run(id).changes;
}

export function hasEffects(db, id) {
  return !!db.prepare("SELECT 1 FROM outbox WHERE run_id=? AND state IN ('sending','sent','unknown') LIMIT 1").get(id);
}

export function hasUncertainEffects(db, id) {
  return !!db.prepare("SELECT 1 FROM outbox WHERE run_id=? AND state IN ('sending','unknown') LIMIT 1").get(id);
}

/**
 * 清掉无 runId 的终态 outbox 行（插件 send、群游戏、日报、额度提示都不带 runId）。
 * 这些行没有"运行收尾按 run_id 删"的回收路径；不设上限会无界增长（含消息正文）。
 * 保留最近 keep 条，按 rowid 倒序；启动与每日保留期调度都会调用。
 * @returns {number} 实际删除的行数
 */
export function pruneOutbox(db, { keep }) {
  const limit = Math.max(1, Number(keep) || 2000);
  try {
    const result = db.prepare(`DELETE FROM outbox
        WHERE (run_id IS NULL OR run_id='') AND ${terminal}
          AND rowid NOT IN (
            SELECT rowid FROM outbox WHERE (run_id IS NULL OR run_id='') AND ${terminal}
            ORDER BY rowid DESC LIMIT ?
          )`).run(limit);
    // runs 保留期清理后，带 run_id 的终态 outbox 行会变成孤儿；它们没有别的回收路径。
    const orphan = db.prepare(`DELETE FROM outbox
        WHERE run_id IS NOT NULL AND run_id != '' AND ${terminal}
          AND run_id NOT IN (SELECT id FROM runs)`).run();
    return (Number(result?.changes) || 0) + (Number(orphan?.changes) || 0);
  } catch {
    return 0;
  }
}

export function resolveHeld(store, chatKey) {
  const { db } = store;
  return transaction(store, () => {
    const messages = db.prepare("UPDATE messages SET state='acked' WHERE chat_key=? AND state='held'").run(chatKey).changes;
    // ⚠️ 'sending'/'unknown'/'sent' 都是 failLease 里 hasEffects 的判据：按 chat_key
    // 无差别删，正在运行租约的在途证据也被清掉，该运行随后可重试收尾时
    // hasEffects=false → 整批消息回 pending 重跑，群里重复发言（2026-10-04 复审 P1/P2）。
    // ⚠️ 但只按 `runs` 里的终态行取交集也不行：**主动唤醒没有 runs 行**（#wake 里
    // proactive → lease=null，runId 是合成值），它的 unknown 残骸 run_id 在 runs 里
    // 根本不存在，永远清不掉、控制台一直显示"待核对"
    //（delivery-integration「无输入租约的主动发送」用例钉的就是这个）。
    // 口径：按 chat_key 清残骸（含 never-acked 的 'sent'/'failed' —— 正常收尾由 ackLease
    // 删它们，租约从未 ack 的那些只剩这一条清理路径，不清就永久累积成残骸，复审 P3），
    // 但**排除仍在途的租约**（runs 里非终态的行）；run_id 为空的（从未绑过租约）
    // 没有可保护的在途证据，一并清。
    const outbox = db.prepare(`DELETE FROM outbox WHERE chat_key=?
        AND state IN ('sending','unknown','sent','failed','reconciled_sent','reconciled_failed')
        AND (run_id IS NULL OR run_id NOT IN (
          SELECT id FROM runs WHERE chat_key=? AND state NOT IN ('held','failed','acked')))`)
      .run(String(chatKey || ''), String(chatKey || '')).changes;
    db.prepare("UPDATE runs SET state='acked' WHERE chat_key=? AND state='held'").run(chatKey);
    // 「核对 N 条」的 N：held 消息是主项；终态残骸只在**没有** held 消息时才作为计数
    //（求和会把"1 条消息 + 它自己的 outbox 记账行"算成 2，store.test.mjs 钉的就是这个）。
    // 只用 Math.max(messages, outbox) 的旧行为在"只剩 sent/reconciled 残骸"时报 0，
    // 控制台显示"核对 0 条"（2026-10-04 复审 P3）。
    return messages > 0 ? messages : outbox;
  });
}

/**
 * 自动释放"未知已消解"的 held 批次（Issue #84）。
 *
 * held 的语义是"这批外发结果未知"。未知的唯一依据是该 run 的 outbox 仍有非终态行
 * （sending/unknown，或脏数据里的其它状态）；一旦这些行全部终结（sent/failed/
 * reconciled_*）或已被清空，未知就消解了，此时把该 run 的 held 消息置 acked 不会重跑，
 * 会话可以从"发送结果待确认"里恢复。
 *
 * 安全边界：
 *   - 严格按 messages.lease_id + outbox.run_id 的 run 粒度处理，绝不按 chat 无差别删；
 *   - 有 sending/unknown 的一律保留，继续等人工核对；
 *   - lease_id 为空的历史 held 按会话级 outbox 判断：仍有 sending/unknown 才保留人工；
 *   - 释放语义与手动 resolveHeld 一致：ack 丢弃（不自动重发），但记录日志/计数便于审计。
 *     过期十几小时的批次如果自动重发，反而会在群里突然冒出旧消息。
 *
 * @returns {{released: Array<{chatKey:string,runId:string,messages:number,reason:string,outbox:object}>, kept: Array<{chatKey:string,runId:string,messages:number,reason:string,outbox:object}>}}
 */
export function autoReleaseResolvedHeld(store) {
  const { db } = store;
  // 空转时不进写事务：回收循环 5 秒一次，不能为了一个空查询每 tick 抢 SQLite 写锁。
  if (!db.prepare("SELECT 1 FROM messages WHERE state='held' LIMIT 1").get()) {
    return { released: [], kept: [] };
  }
  return transaction(store, () => {
    const candidates = db.prepare(`SELECT chat_key AS chatKey, lease_id AS runId, COUNT(*) AS messages
        FROM messages WHERE state='held'
        GROUP BY chat_key, lease_id
        ORDER BY chat_key, lease_id`).all();
    const released = [];
    const kept = [];
    for (const candidate of candidates) {
      const chatKey = String(candidate.chatKey || '');
      const runId = String(candidate.runId || '');
      const messages = Number(candidate.messages) || 0;
      if (!runId) {
        // 老版本留下的 held 没记 lease_id。无法按 run 对应，但可以按会话级证据判断：
        // 该会话只要还有 sending/unknown，就仍可能有外发在途 → 保留；
        // 全部终结/根本没有 outbox → 未知已消解，ack 旧消息不会重发。
        const rows = db.prepare('SELECT state, COUNT(*) AS n FROM outbox WHERE chat_key=? GROUP BY state')
          .all(chatKey);
        const outbox = countStates(rows);
        if (Object.keys(outbox).some((state) => !terminalStates.has(state))) {
          kept.push({ chatKey, runId: '', messages, reason: 'missing-lease-unresolved', outbox });
          continue;
        }
        const changed = Number(db.prepare(`UPDATE messages SET state='acked', lease_id=NULL
            WHERE chat_key=? AND state='held' AND (lease_id IS NULL OR lease_id='')`)
          .run(chatKey).changes) || 0;
        if (changed) {
          released.push({
            chatKey,
            runId: '',
            messages: changed,
            reason: Object.keys(outbox).length ? 'missing-lease-resolved' : 'missing-lease-no-outbox',
            outbox
          });
        }
        continue;
      }
      const rows = db.prepare('SELECT state, COUNT(*) AS n FROM outbox WHERE run_id=? GROUP BY state')
        .all(runId);
      const outbox = countStates(rows);
      const unresolved = Object.entries(outbox).filter(([state]) => !terminalStates.has(state));
      if (unresolved.length) {
        kept.push({ chatKey, runId, messages, reason: 'outbox-unresolved', outbox });
        continue;
      }
      const changed = Number(db.prepare(`UPDATE messages SET state='acked', lease_id=NULL
          WHERE chat_key=? AND state='held' AND lease_id=?`).run(chatKey, runId).changes) || 0;
      if (!changed) continue;   // 另一轮已经处理过这批
      db.prepare(`UPDATE runs SET state='acked',
          error=CASE WHEN error IS NULL OR error='' THEN ?
            ELSE error || '；外发结果已确认，自动释放 held' END
          WHERE id=? AND state='held'`)
        .run('外发结果已确认，自动释放 held', runId);
      // 与 ackLease 的正常收尾一致：终态 outbox 行在这里清掉；unknown/sending 已在上面排除。
      clearSettledSends(db, runId);
      released.push({
        chatKey,
        runId,
        messages: changed,
        reason: Object.keys(outbox).length ? 'outbox-terminal' : 'no-outbox',
        outbox
      });
    }
    return { released, kept };
  });
}

export function listUnknownOperations(db, chatKey, limit, options) {
  return listUnknownRows(db, chatKey, limit, options);
}

export function unknownSummary(db, chatKey) {
  return unknownSummaryOf(db, chatKey);
}

export function reconcileUnknownOperation(store, operationId, result, chatKey) {
  const { db } = store;
  const out = applyUnknownReconcile(db, fn => transaction(store, fn), {
    chatKey, ids: [operationId], result, limit: 1
  });
  return out.operations[0] || null;
}

/** 控制台批量核对：ids 为空时按 chatKey + before 过滤全部 unknown。 */
export function reconcileUnknownRows(store, options) {
  const { db } = store;
  return applyUnknownReconcile(db, fn => transaction(store, fn), options);
}

/** 超期自动释放 unknown（默认关闭，由 config.outbox.unknownAutoReleaseDays 控制）。 */
export function autoReleaseStaleUnknown(store, days, now) {
  const { db } = store;
  return autoReleaseUnknown(db, fn => transaction(store, fn), days, { now });
}

/** 全站 unknown 条数与最老年龄（/api/metrics 与健康日报用）。 */
export function unknownSummaryAll(db) {
  return unknownSummaryAllOf(db);
}

export function beginSend(db, chatKey, runId, payload) {
  const id = crypto.randomUUID();
  db.prepare("INSERT INTO outbox(id,run_id,chat_key,state,payload,created_at) VALUES (?,?,?,'sending',?,?)")
    .run(id, runId || null, chatKey, JSON.stringify(payload), Date.now());
  return id;
}

export function finishSend(db, id, { messageId, error, outcome }) {
  const state = outcome === 'failed' ? 'failed' : (outcome === 'unknown' || error != null) ? 'unknown' : 'sent';
  return db.prepare("UPDATE outbox SET state=?,message_id=?,error=? WHERE id=? AND state='sending'")
    .run(state, messageId == null ? null : String(messageId),
      state === 'sent' ? null : String(error ?? '').slice(0, 1000) || '发送异常', id).changes;
}

/**
 * 启动时把上一条命留下的 sending 行收口成 unknown：写入方进程已不存在，
 * "仍在发送"不再成立。否则这些行既没有终态出口，也永远不会进入人工核对清单，
 * 会让 getChatMeta().held 永久挡住整个会话（2026-11-03 复核 P1）。
 */
export function markStaleSendingUnknown(db) {
  return db.prepare(`UPDATE outbox SET state='unknown',
      error=COALESCE(NULLIF(error,''), '进程重启，发送结果未知')
      WHERE state='sending'`).run().changes;
}

/**
 * 运行期把卡住的 sending 收口成 unknown（2026-11-04 复核 P1）。
 *
 * `finishSend` 抛错时发送方故意把行留在 sending（消息可能已送达，不能改判失败），
 * 但只有重启时的 markStaleSendingUnknown 会处理它。进程不重启，这行就一直算进
 * getChatMeta().held，整个会话的入站、唤醒与 5 秒回收循环全部跳过 —— 表现为
 * "这个群再也不回话"；控制台默认又只列 unknown，运维连可核对的行都看不到。
 *
 * 超过 maxAgeMs 的 sending 降级为 unknown：结果仍然"未知、不自动重发"，但会进入
 * 人工核对清单，磁盘/锁恢复后下一轮 tick 就能收口，不必等重启。
 */
export function ageStaleSending(db, maxAgeMs) {
  const cutoff = Date.now() - Math.max(60_000, Number(maxAgeMs) || 0);
  return db.prepare(`UPDATE outbox SET state='unknown',
      error=COALESCE(NULLIF(error,''), '发送结果未知：超过时限仍未记账')
      WHERE state='sending' AND created_at < ?`).run(cutoff).changes;
}
