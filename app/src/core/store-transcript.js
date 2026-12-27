import { transaction } from './store-transaction.js';

export function appendThreadTurns(store, chatKey, threadId, runId, messages) {
  const { db } = store;
  if (!Array.isArray(messages) || !messages.length) return { added: 0, chars: 0 };
  return transaction(store, () => {
    const row = db.prepare(`SELECT transcript_chars FROM conversation_threads
        WHERE chat_key=? AND thread_id=? AND mode='lifecycle'
        AND state IN ('active','listening')`).get(chatKey, threadId);
    if (!row) return { added: 0, chars: 0 };
    let sequence = Number(db.prepare(`SELECT COALESCE(MAX(sequence),0) AS n
        FROM thread_turns WHERE thread_id=?`).get(threadId).n) || 0;
    const insert = db.prepare(`INSERT INTO thread_turns
        (thread_id,chat_key,run_id,sequence,message_json,created_at)
        VALUES (?,?,?,?,?,?)`);
    let chars = 0;
    for (const message of messages) {
      const json = JSON.stringify(message);
      chars += json.length;
      insert.run(threadId, chatKey, runId || null, ++sequence, json, Date.now());
    }
    const total = (Number(row.transcript_chars) || 0) + chars;
    db.prepare(`UPDATE conversation_threads SET transcript_chars=?,
        updated_at=? WHERE chat_key=? AND thread_id=?`)
      .run(total, Date.now(), chatKey, threadId);
    return { added: messages.length, chars: total };
  });
}

export function getThreadTurns(db, threadId) {
  const rows = db.prepare(`SELECT message_json FROM thread_turns
      WHERE thread_id=? ORDER BY sequence`).all(threadId);
  const messages = [];
  for (const row of rows) {
    try {
      const message = JSON.parse(row.message_json);
      if (['user', 'assistant', 'tool'].includes(message?.role)) messages.push(message);
    } catch { /* skip corrupt turn */ }
  }
  return messages;
}

export function commitLifecycleRun(store, {
  chatKey, leaseId, runId, persistThread, closeReason, threadOptions,
  checkpointState, sourceMessageIds, messages, maxTranscriptChars,
  forceRollover, rolloverArmedMs
}) {
  return transaction(store, () => {
    const acknowledged = leaseId
      ? store.ackLease(leaseId)
      : store.completeRun(runId);
    if (closeReason) {
      store.closeConversationThread(chatKey, closeReason);
      return { acknowledged, thread: null, checkpoint: null, transcriptChars: 0 };
    }
    if (!persistThread) {
      return { acknowledged, thread: store.getConversationThread(chatKey), checkpoint: null, transcriptChars: 0 };
    }

    let thread = store.updateLifecycleThread(chatKey, threadOptions);
    if (!thread) return { acknowledged, thread: null, checkpoint: null, transcriptChars: 0 };
    const checkpoint = store.appendThreadCheckpoint(
      chatKey,
      thread.threadId,
      runId,
      checkpointState,
      sourceMessageIds
    );
    let transcriptChars = thread.transcriptChars;
    if (messages.length) {
      transcriptChars = store.appendThreadTurns(
        chatKey,
        thread.threadId,
        runId,
        messages
      ).chars;
    }
    const maxChars = Math.min(1000000, Math.max(20000, Number(maxTranscriptChars) || 240000));
    if (forceRollover || transcriptChars > maxChars) {
      store.armLifecycleRollover(
        chatKey,
        forceRollover || 'context-budget',
        rolloverArmedMs
      );
      thread = store.getConversationThread(chatKey);
      transcriptChars = 0;
    }
    return { acknowledged, thread, checkpoint, transcriptChars };
  });
}

export function appendThreadCheckpoint(db, chatKey, threadId, runId, state, sourceMessageIds) {
  const thread = db.prepare(`SELECT version FROM conversation_threads
      WHERE chat_key=? AND thread_id=? AND state!='closed'`).get(chatKey, threadId);
  if (!thread) return null;
  const createdAt = Date.now();
  const result = db.prepare(`INSERT INTO thread_checkpoints
      (thread_id,chat_key,run_id,version,state_json,source_message_ids,created_at)
      VALUES (?,?,?,?,?,?,?)`).run(
      threadId, chatKey, runId || null, Number(thread.version) || 1,
      JSON.stringify(state || {}),
      JSON.stringify((sourceMessageIds || []).map(Number).filter(Number.isFinite)),
      createdAt
    );
  db.prepare(`DELETE FROM thread_checkpoints WHERE chat_key=? AND id NOT IN (
      SELECT id FROM thread_checkpoints WHERE chat_key=? ORDER BY id DESC LIMIT 200
    )`).run(chatKey, chatKey);
  return {
    id: Number(result.lastInsertRowid),
    threadId,
    chatKey,
    runId: runId || null,
    version: Number(thread.version) || 1,
    state: structuredClone(state || {}),
    sourceMessageIds: (sourceMessageIds || []).map(Number).filter(Number.isFinite),
    createdAt
  };
}

export function latestThreadCheckpoint(db, chatKey) {
  // 只认当前线程版本且未关闭的 checkpoint：rollover/策略变更后旧摘要不能继续注入。
  const row = db.prepare(`SELECT c.* FROM thread_checkpoints c JOIN conversation_threads t ON t.thread_id=c.thread_id WHERE c.chat_key=? AND t.state!='closed' ORDER BY c.id DESC LIMIT 1`).get(chatKey);
  if (!row) return null;
  let state = {};
  let sourceMessageIds = [];
  try { state = JSON.parse(row.state_json || '{}'); } catch { /* keep empty */ }
  try { sourceMessageIds = JSON.parse(row.source_message_ids || '[]'); } catch { /* keep empty */ }
  return {
    id: Number(row.id),
    threadId: row.thread_id,
    chatKey: row.chat_key,
    runId: row.run_id,
    version: Number(row.version) || 1,
    state,
    sourceMessageIds,
    createdAt: Number(row.created_at) || 0
  };
}
