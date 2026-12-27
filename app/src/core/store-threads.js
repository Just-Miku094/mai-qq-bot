import crypto from 'node:crypto';
import { threadEntry } from './store-thread-entry.js';
import { transaction } from './store-transaction.js';

const CURRENT_THREAD = 'SELECT * FROM conversation_threads WHERE chat_key=?';

function clearTurns(db, threadId) {
  db.prepare('DELETE FROM thread_turns WHERE thread_id=?').run(threadId);
}

function saveThread(db, thread) {
  db.prepare(`INSERT INTO conversation_threads
        (chat_key,thread_id,mode,state,disposition,topic,participant_ids,opened_at,updated_at,
         last_human_at,last_agent_at,engaged_until,idle_deadline,hard_deadline,
         resume_armed_until,expires_at,last_message_id,prompt_hash,transcript_chars,version,
         close_reason,prompt_tokens)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(chat_key) DO UPDATE SET
          thread_id=excluded.thread_id,mode=excluded.mode,state=excluded.state,
          disposition=excluded.disposition,topic=excluded.topic,
          participant_ids=excluded.participant_ids,opened_at=excluded.opened_at,
          updated_at=excluded.updated_at,last_human_at=excluded.last_human_at,
          last_agent_at=excluded.last_agent_at,engaged_until=excluded.engaged_until,
          idle_deadline=excluded.idle_deadline,hard_deadline=excluded.hard_deadline,
          resume_armed_until=excluded.resume_armed_until,expires_at=excluded.expires_at,
          last_message_id=excluded.last_message_id,prompt_hash=excluded.prompt_hash,
          transcript_chars=excluded.transcript_chars,version=excluded.version,
          close_reason=excluded.close_reason,prompt_tokens=excluded.prompt_tokens`)
    .run(
      thread.chatKey, thread.threadId, thread.mode, thread.state, thread.disposition,
      thread.topic, JSON.stringify(thread.participantIds), thread.openedAt,
      thread.updatedAt, thread.lastHumanAt, thread.lastAgentAt, thread.engagedUntil,
      thread.idleDeadline, thread.hardDeadline, thread.resumeArmedUntil,
      thread.expiresAt, thread.lastMessageId, thread.promptHash,
      thread.transcriptChars, thread.version, thread.closeReason, thread.promptTokens
    );
}

export function expireConversationThreads(store, reads, now, chatKey) {
  const { db } = store;
  const rows = chatKey
    ? reads.openThread(chatKey)
    : db.prepare("SELECT * FROM conversation_threads WHERE state!='closed'").all();
  const transitions = [];
  // 到期与在途只差几毫秒：先删 transcript 会让已接住的这轮从空线程开始。
  for (const row of rows) {
    if (reads.busy(row.chat_key)) continue;
    let nextState = '', reason = '';
    if ((row.mode || 'threaded') === 'lifecycle') {
      if (row.state === 'rollover_armed') {
        if (Number(row.resume_armed_until) > 0 && Number(row.resume_armed_until) <= now) {
          nextState = 'closed';
          reason = 'rollover-expired';
        }
        } else {
          const idleDeadline = Number(row.idle_deadline) || 0;
          const hardDeadline = Number(row.hard_deadline) || 0;
          const idleDue = idleDeadline > 0 && idleDeadline <= now, hardDue = hardDeadline > 0 && hardDeadline <= now;
          if (idleDue && (!hardDue || idleDeadline < hardDeadline)) {
            nextState = 'closed';
            reason = row.disposition === 'listening' ? 'silent-idle' : 'active-idle';
          } else if (hardDue) {
            nextState = row.disposition === 'active' && Number(row.resume_armed_until) > now
              ? 'rollover_armed'
              : 'closed';
            reason = nextState === 'rollover_armed' ? 'hard-lifetime' : 'hard-lifetime-silent';
          }
      }
    } else if (Number(row.expires_at) > 0 && Number(row.expires_at) <= now) {
      nextState = 'closed';
      reason = 'expired';
    }
    if (nextState) transitions.push({ row, nextState, reason });
  }
  if (!transitions.length) return 0;
  transaction(store, () => {
    for (const { row, nextState, reason } of transitions) {
      db.prepare(`UPDATE conversation_threads SET state=?,close_reason=?,
          transcript_chars=0,prompt_tokens=0,updated_at=?,version=version+1 WHERE chat_key=?`)
        .run(nextState, reason, now, row.chat_key);
      clearTurns(db, row.thread_id);
    }
  });
  return transitions.length;
}

export function getConversationThread(store, reads, chatKey, now) {
  store.expireConversationThreads(now, chatKey);
  const row = reads.thread(chatKey);
  return !row || row.state === 'closed' ? null : threadEntry(row);
}

export function upsertConversationThread(store, chatKey, {
  participantIds, topic, lastMessageId, lastHumanAt, lastAgentAt, continuationWindowMs,
  ttlMs
}) {
  const { db } = store;
  const now = Date.now();
  store.expireConversationThreads(now, chatKey);
  return transaction(store, () => {
    const row = db.prepare(CURRENT_THREAD).get(chatKey);
    const current = row && row.state !== 'closed' ? threadEntry(row) : null;
    const existing = current?.mode === 'threaded' ? current : null;
    if (!existing && current?.threadId) {
      clearTurns(db, current.threadId);
    }
    const participants = [...new Set([
      ...(existing?.participantIds || []),
      ...(Array.isArray(participantIds) ? participantIds : [])
    ].map((id) => String(id).trim()).filter(Boolean))].slice(0, 32);
    const thread = {
      chatKey,
      threadId: existing?.threadId || crypto.randomUUID(),
      mode: 'threaded',
      state: 'engaged',
      disposition: 'active',
      topic: String(topic || existing?.topic || '').replace(/\s+/g, ' ').trim().slice(0, 200),
      participantIds: participants,
      openedAt: existing?.openedAt || now,
      updatedAt: now,
      lastHumanAt: Math.max(Number(lastHumanAt) || 0, existing?.lastHumanAt || 0),
      lastAgentAt: Number(lastAgentAt) || now,
      engagedUntil: now + Math.max(1000, Number(continuationWindowMs) || 180000),
      idleDeadline: 0,
      hardDeadline: 0,
      resumeArmedUntil: 0,
      expiresAt: now + Math.max(60000, Number(ttlMs) || 1800000),
      lastMessageId: Math.max(Number(lastMessageId) || 0, existing?.lastMessageId || 0),
      promptHash: '',
      transcriptChars: 0,
      promptTokens: 0,
      version: (existing?.version || 0) + 1,
      closeReason: ''
    };
    saveThread(db, thread);
    return thread;
  });
}

export function updateLifecycleThread(store, chatKey, {
  disposition, participantIds, topic, lastMessageId, lastHumanAt, lastAgentAt,
  promptHash, promptTokens, silentIdleMs, activeIdleMs, hardLifetimeMs,
  rolloverArmedMs, acceptedAt, now
}) {
  const { db } = store;
  const acceptedTime = Number(acceptedAt) || now;
  store.expireConversationThreads(Math.min(now, acceptedTime), chatKey);
  return transaction(store, () => {
    const row = db.prepare(CURRENT_THREAD).get(chatKey);
    const current = row && row.state !== 'closed' ? threadEntry(row) : null;
    const reusable = current?.mode === 'lifecycle' && current.state !== 'rollover_armed';
    const openedAt = reusable ? current.openedAt : now;
    const hardDeadline = reusable
      ? current.hardDeadline
      : now + Math.max(60000, Number(hardLifetimeMs) || 1800000);
    const resumeArmedUntil = hardDeadline + Math.max(60000, Number(rolloverArmedMs) || 600000);
    const normalizedDisposition = disposition === 'active' ? 'active' : 'listening';
    const idleMs = normalizedDisposition === 'active'
      ? Math.max(60000, Number(activeIdleMs) || 1200000)
      : Math.max(10000, Number(silentIdleMs) || 300000);
    const idleDeadline = now + idleMs;
    const activeAtHardDeadline = normalizedDisposition === 'active'
      || (reusable && current.disposition === 'active' && acceptedTime <= hardDeadline);
    const state = now >= hardDeadline
      ? (activeAtHardDeadline ? 'rollover_armed' : 'closed')
      : normalizedDisposition;
    const participants = [...new Set([
      ...(reusable ? current.participantIds : []),
      ...(Array.isArray(participantIds) ? participantIds : [])
    ].map((id) => String(id).trim()).filter(Boolean))].slice(0, 32);
    const thread = {
      chatKey,
      threadId: reusable ? current.threadId : crypto.randomUUID(),
      mode: 'lifecycle',
      state,
      disposition: state === 'rollover_armed' ? 'active' : normalizedDisposition,
      topic: String(topic || (reusable ? current.topic : '') || '').replace(/\s+/g, ' ').trim().slice(0, 200),
      participantIds: participants,
      openedAt,
      updatedAt: now,
      lastHumanAt: Math.max(Number(lastHumanAt) || 0, reusable ? current.lastHumanAt : 0),
      lastAgentAt: Math.max(Number(lastAgentAt) || 0, reusable ? current.lastAgentAt : 0),
      engagedUntil: 0,
      idleDeadline,
      hardDeadline,
      resumeArmedUntil,
      expiresAt: state === 'rollover_armed' ? resumeArmedUntil : Math.min(idleDeadline, hardDeadline),
      lastMessageId: Math.max(Number(lastMessageId) || 0, reusable ? current.lastMessageId : 0),
      promptHash: String(promptHash || (reusable ? current.promptHash : '') || '').slice(0, 100),
      transcriptChars: reusable ? current.transcriptChars : 0,
      promptTokens: promptTokens !== null && promptTokens !== undefined
        && Number.isFinite(Number(promptTokens))
        ? Math.max(0, Math.round(Number(promptTokens)))
        : (reusable ? current.promptTokens : 0),
      version: (reusable ? current.version : 0) + 1,
      closeReason: state === 'rollover_armed' ? 'hard-lifetime' : (state === 'closed' ? 'hard-lifetime-silent' : '')
    };
    if (!reusable && current?.threadId) {
      clearTurns(db, current.threadId);
    }
    saveThread(db, thread);
    if (state === 'rollover_armed' || state === 'closed') {
      clearTurns(db, thread.threadId);
      thread.transcriptChars = 0;
      thread.promptTokens = 0;
    }
    return state === 'closed' ? null : thread;
  });
}

export function armLifecycleRollover(store, chatKey, reason, armedMs) {
  const { db } = store;
  return transaction(store, () => {
    const row = db.prepare(`SELECT thread_id FROM conversation_threads
        WHERE chat_key=? AND mode='lifecycle' AND state!='closed'`).get(chatKey);
    if (!row) return false;
    const now = Date.now();
    const until = now + Math.max(60000, Number(armedMs) || 600000);
    const changed = db.prepare(`UPDATE conversation_threads
        SET state='rollover_armed',disposition='active',resume_armed_until=?,
            expires_at=?,updated_at=?,close_reason=?,transcript_chars=0,
            prompt_tokens=0,version=version+1
        WHERE chat_key=?`).run(
        until, until, now, String(reason).slice(0, 100), chatKey
      ).changes;
    clearTurns(db, row.thread_id);
    return changed > 0;
  });
}

export function closeConversationThread(store, chatKey, reason) {
  const { db } = store;
  return transaction(store, () => {
    const row = db.prepare(`SELECT thread_id FROM conversation_threads
        WHERE chat_key=? AND state!='closed'`).get(chatKey);
    if (!row) return false;
    const changed = db.prepare(`UPDATE conversation_threads SET state='closed',
        close_reason=?,transcript_chars=0,prompt_tokens=0,updated_at=?,version=version+1
        WHERE chat_key=? AND state!='closed'`)
      .run(String(reason).slice(0, 100), Date.now(), chatKey).changes > 0;
    clearTurns(db, row.thread_id);
    return changed;
  });
}
