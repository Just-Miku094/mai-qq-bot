import { bindVideoSession, videoCompletion } from '../video/turn.js';
import {
  timedPhase, completeChat, briefReplyHint, createReadEvidenceHint, createMidRunGuard,
  transcribeMessageAudio, withProjectionRequest, createDeliveryGuard, isDirectedAtBot
} from './turn-executor-deps.js';

export function prepareInbox({
  agent, session, cfg, chatKey, selfNickname, persona, proactive, manual, paced, triggerEntries,
  livingRecall, projectionRefs, builtinToolDefs, nextIncomingId, canSeeImages, asrEnabled, signal, ctx
}) {
  // Read the current lease, not ctx.triggerEntries (truncated for tool authorization).
  // Incoming rows are only previewed here. The guard still owns their validation and commit.
  const briefHintFor = (entries = triggerEntries) => briefReplyHint({
    chatKey, selfId: cfg.onebot?.selfId || ctx.selfId, selfNickname, botName: persona.botName,
    proactive, manual, paced, triggerEntries: entries
  });
  bindVideoSession(session, builtinToolDefs);
  const evidenceFor = createReadEvidenceHint();
  const midRunGuard = createMidRunGuard({
    briefHintFor,
    livingMemory: agent.livingMemory, initialRecall: livingRecall, projectionRefs,
    queryAvailable: builtinToolDefs.some(tool => tool.name === 'memory_query'),
    store: agent.store, chatKey, leaseId: session.leaseId, nextIncomingId, proactive,
    selfId: agent.onebot.selfId || cfg.onebot?.selfId, onebot: agent.onebot, stickers: agent.stickers,
    cfg, canSeeImages, asrEnabled, transcribeFn: transcribeMessageAudio, signal, ctx, triggerEntries, session
  });
  return { briefHintFor, evidenceFor, midRunGuard };
}

export function bindDelivery({
  agent, session, chatKey, kind, triggerEntries, midRunGuard, ctx, projectionRefs, signal, manual, persona, cfg
}) {
  const delivery = createDeliveryGuard({
    store: agent.store, chatKey, triggerEntries, session, midRunGuard, mediaSources: ctx.mediaSources, projectionRefs
  });
  // No stable ACP session for a prompt with revocable facts. The ordinary
  // execution path is unchanged for unrelated turns, including media-only turns.
  // Recheck the live lease on every physical attempt, including retries after backoff.
  const complete = args => !projectionRefs.length
    ? chatCompletionWithRetry({ ...args, beforeRequest: delivery.assertCurrent })
    : withProjectionRequest({
      store: agent.store, chatKey, refs: projectionRefs, signal, extraMids: ctx.mediaSources,
      assertRelated: delivery.assertCurrent
    }, options => chatCompletionWithRetry({ ...args, ...options, sessionKey: '', cacheKey: '' }));
  Object.defineProperty(ctx, 'assertProjection', {
    value: () => { if (projectionRefs.length) delivery.assertCurrent(); }
  });
  ctx.deliveryCurrent = delivery.beforeDelivery;
  ctx.sender = agent.sender?.forTurn?.(delivery.beforeDelivery) ?? agent.sender;
  const markActivity = (activity) => {
    session.activity = String(activity ?? '');
    agent.sessions.update(session.id);
    agent.emit('session-update', session.id);
  };
  const directedTurn = manual || isDirectedAtBot({
    kind,
    triggerEntries,
    persona,
    selfId: cfg.onebot?.selfId || agent.onebot.selfId || '',
    accountNickname: agent.onebot.selfNickname || ''
  });
  const ambientGroup = kind === 'group' && !directedTurn;
  const video = videoCompletion({
    agent, session, chatKey, delivery, projectionRefs, ctx, signal, complete: chatCompletionWithRetry
  });
  return { delivery, complete: video || complete, markActivity, ambientGroup };
}

function chatCompletionWithRetry(...args) {
  return timedPhase('model', () => completeChat(...args));
}
