import { normalizeMid } from '../tools/tools-core.js';
import { conversationConfigForChat, getConfig } from './config.js';
import { applyThreadSnapshot } from './turn-decision.js';
import { lastSentText, log } from './turn-policy.js';
import { safeSlice } from './util.js';

function handoffParticipantIds(triggerEntries) {
  return [...new Set((triggerEntries || [])
    .filter((m) => !m?.self && m?.senderId !== null && m?.senderId !== undefined)
    .map((m) => String(m.senderId).trim())
    .filter(Boolean))];
}

function continuationParticipantIds(session, triggerEntries, store, chatKey) {
  const ids = [];
  for (const item of session?.messages || []) {
    const call = item?.toolCall;
    if (!call || !['send_message', 'send_sticker', 'send_poke', 'send_voice'].includes(call.name)) continue;
    // 与 tools 层的校验/发送同口径归一化：模型会把 '#42' 这种形态传进来，
    // 直接存进 participantIds 的话后续 `participants.has(senderId)` 永远不命中
    // （该人再发言就不会触发确定性续接；2026-09-29 审查）。
    const atUserId = normalizeMid(call.args?.atUserId ?? call.args?.targetUserId ?? '');
    if (atUserId) ids.push(atUserId);
    const replyId = call.args?.replyToMessageId;
    if (replyId !== undefined && replyId !== null && String(replyId).trim()) {
      const replied = store.findByMid?.(chatKey, replyId);
      if (replied?.senderId && !replied.self) ids.push(String(replied.senderId));
    }
  }
  if (!ids.length) {
    const last = [...(triggerEntries || [])].reverse()
      .find((m) => !m?.self && String(m?.senderId || '').trim());
    if (last) ids.push(String(last.senderId));
  }
  return [...new Set(ids)].slice(0, 8);
}

function commitSessionHandoff(agent, session, { chatKey, triggerEntries, transientRecall }) {
  const cfg = getConfig();
  if (cfg.memory?.handoffEnabled === false || typeof agent.memory?.setHandoff !== 'function') return null;

  // A generated handoff cannot be revalidated after restart. Keep explicit
  // clear requests, but do not turn a temporary fact into a durable fallback.
  if (transientRecall && session.handoffDraft?.clearHandoff !== true) return null;
  let draft = transientRecall ? { clearHandoff: true } : session.handoffDraft;
  if (!draft && session.sent.length > 0) {
    const previous = typeof agent.memory.getHandoff === 'function'
      ? agent.memory.getHandoff(chatKey)
      : null;
    const incoming = (triggerEntries || [])
      .slice(-4)
      .map((m) => `${m.senderName || m.senderId || '群友'}：${String(m.text || '').replace(/\s+/g, ' ').trim()}`)
      .filter((line) => !line.endsWith('：'))
      .join('；')
      .slice(0, 500);
    const reply = lastSentText(session);
    const turnSummary = [
      incoming ? `本轮收到：${incoming}` : '',
      reply ? `本轮回复：${reply}` : ''
    ].filter(Boolean).join('；');
    draft = {
      topic: previous?.topic || safeSlice(String(triggerEntries?.[0]?.text || reply), 200),
      summary: [previous?.summary, turnSummary].filter(Boolean).join('；').slice(-1200)
    };
    session.handoffFallback = true;
  }
  if (!draft) return null;

  try {
    const handoff = agent.memory.setHandoff(chatKey, draft, {
      sourceSessionId: session.id,
      participantIds: handoffParticipantIds(triggerEntries),
      lastReply: lastSentText(session)
    });
    session.handoffUpdated = draft.clearHandoff !== true && Boolean(handoff);
    session.handoffCleared = draft.clearHandoff === true;
    session.handoffUpdatedAt = handoff?.updatedAt || Date.now();
    agent.emit('memory-update', {
      chatKey,
      phase: session.handoffCleared ? 'handoff-clear' : 'handoff-update'
    });
    return handoff;
  } catch (error) {
    session.handoffError = String(error?.message ?? error);
    log.warn(`[memory] ${chatKey} 保存会话交接失败:`, session.handoffError);
    return null;
  }
}

function commitConversationThread(agent, session, {
  chatKey,
  triggerEntries,
  handoff,
  conversation,
  runResult = null,
  leaseId = '',
  runId = ''
}) {
  const mode = conversation?.mode || 'legacy';
  const draft = runResult?.transientRecall ? null : session.handoffDraft;
  const checkpointReply = () => runResult?.transientRecall ? '' : lastSentText(session);
  const currentMode = conversationConfigForChat(chatKey).mode;
  if (currentMode !== mode) {
    if (mode === 'lifecycle') {
      agent.store.commitLifecycleRun({
        chatKey, leaseId, runId, persistThread: false, closeReason: 'mode-changed'
      });
    } else {
      agent.store.closeConversationThread?.(chatKey, 'mode-changed');
    }
    applyThreadSnapshot(session, null, 'closed');
    session.threadCloseReason = 'mode-changed';
    return;
  }
  if (mode === 'legacy') return;
  const lastMessageId = Math.max(0, ...(triggerEntries || []).map((m) => Number(m.id) || 0));
  const lastHumanAt = Math.max(0, ...(triggerEntries || []).map((m) => Number(m.ts) || 0));
  const participantIds = mode === 'threaded'
    ? continuationParticipantIds(session, triggerEntries, agent.store, chatKey)
    : handoffParticipantIds(triggerEntries);
  if (mode === 'lifecycle') {
    const hasOpenWork = Boolean(
      handoff?.nextStep
      || handoff?.openQuestions?.length
      || handoff?.hypotheses?.length
    );
    const disposition = session.threadDisposition
      || (session.sent.length > 0 || hasOpenWork ? 'active' : 'listening');
    const closeReason = session.threadDisposition === 'close'
      ? 'model-close'
      : '';
    const persistThread = triggerEntries.length > 0
      || session.sent.length > 0
      || Boolean(session.threadDisposition);
    // 关掉会话交接后，旧会话对象里残留的 handoffDraft 也不能再进检查点
    const draftForCheckpoint = getConfig().memory?.handoffEnabled === false ? null : draft;
    const checkpointState = handoff || draftForCheckpoint || {
      summary: session.sent.length
        ? `本轮已发送 ${session.sent.length} 条消息`
        : '本轮已读取消息并保持沉默',
      lastReply: checkpointReply()
    };
    const result = agent.store.commitLifecycleRun({
      chatKey,
      leaseId,
      runId,
      persistThread,
      closeReason,
      threadOptions: {
        disposition,
        participantIds,
        topic: handoff?.topic || draft?.topic || '',
        lastMessageId,
        lastHumanAt,
        lastAgentAt: session.sent.length ? Date.now() : 0,
        promptHash: session.promptPrefixHash || '',
        promptTokens: session.callUsage?.at(-1)?.promptTokens || 0,
        silentIdleMs: conversation?.silentIdleMs,
        activeIdleMs: conversation?.activeIdleMs,
        hardLifetimeMs: conversation?.hardLifetimeMs,
        rolloverArmedMs: conversation?.rolloverArmedMs,
        acceptedAt: session.startedAt
      },
      checkpointState,
      sourceMessageIds: (triggerEntries || []).map((m) => m.id),
      messages: runResult?.providerTranscriptDelta || [],
      maxTranscriptChars: conversation?.maxTranscriptChars,
      forceRollover: runResult?.forceThreadRollover || '',
      rolloverArmedMs: conversation?.rolloverArmedMs
    });
    session.threadId = result.thread?.threadId || session.threadId || null;
    applyThreadSnapshot(session, result.thread, closeReason ? 'closed' : null);
    if (closeReason) session.threadCloseReason = closeReason;
    session.threadTranscriptChars = result.transcriptChars;
    return;
  }

  if (session.handoffDraft?.clearHandoff === true) {
    agent.store.closeConversationThread?.(chatKey, 'handoff-cleared');
    return;
  }
  try {
    if (mode === 'threaded') {
      if (!session.sent.length || typeof agent.store.upsertConversationThread !== 'function') return;
      const thread = agent.store.upsertConversationThread(chatKey, {
        participantIds,
        topic: handoff?.topic || draft?.topic || '',
        lastMessageId,
        lastHumanAt,
        lastAgentAt: Date.now(),
        continuationWindowMs: conversation?.continuationWindowMs,
        ttlMs: conversation?.threadTtlMs
      });
      session.threadId = thread.threadId;
      session.threadState = thread.state;
      agent.store.appendThreadCheckpoint(
        chatKey,
        thread.threadId,
        session.id,
        handoff || draft || {
          summary: `本轮已发送 ${session.sent.length} 条消息`,
          lastReply: checkpointReply()
        },
        (triggerEntries || []).map((m) => m.id)
      );
    }
  } catch (error) {
    session.threadError = String(error?.message ?? error);
    log.warn(`[thread] ${chatKey} 保存线程状态失败:`, session.threadError);
  }
}

export {
  commitConversationThread, commitSessionHandoff, handoffParticipantIds
};
