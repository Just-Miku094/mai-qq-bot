import { purgeBlockedPending } from './blocklist.js';
import { conversationConfigForChat, getConfig, storeConfigForChat } from './config.js';
import { buildDecisionSnapshot } from './decision-explanation.js';
import { cappedByTokenSaver, tokenSaverCapsOf } from './token-saver.js';
import { predictTier } from './turn-decision.js';
import { log } from './turn-policy.js';
import { abortWaiting, discardWaiting } from './waiting-session.js';
import { matchBudgetBatch, unreadScanLimit } from './wake-budget.js';

function fullContext(chatKey, conversation, cfg) {
  const count = conversation.mode === 'lifecycle' ? conversation.lifecycleContextCount
    : conversation.mode === 'threaded' ? conversation.continuationContextCount
    : storeConfigForChat(chatKey).allCount;
  return cappedByTokenSaver(Math.min(500, Math.max(1, Number(count) || 100)), tokenSaverCapsOf(cfg)?.allCount);
}

function skipBatch(agent, chatKey, waitingSessionId, decision) {
  const { pendingEntries } = decision;
  const marked = agent.store.markRead(chatKey, pendingEntries.map((entry) => entry.id));
  if (marked) agent.getHeartFlow?.()?.observeSkippedBatch?.(chatKey, {
    entries: pendingEntries, selfId: agent.onebot.selfId
  });
  discardWaiting(agent, waitingSessionId);
  const snapshot = buildDecisionSnapshot({
    ...decision, chatKey, selfId: agent.onebot.selfId, outcome: 'skipped'
  });
  agent.lastDecisions.set(chatKey, snapshot);
  agent.emit('chat-update', chatKey);
  if (marked) log.info(`[orchestrator] ${chatKey} ${marked} 条未命中触发条件（概率 ${snapshot.percent}%，${snapshot.reason}），已标记已读、不响应`);
  if (agent.store.unreadCount(chatKey) > 0) agent.scheduleWake(chatKey);
}

// 同步完成选择，最后一步才领取。领取返回后由调用方立即接管租约。
export function prepareWakeInput(agent, chatKey, {
  proactive, manual, paced, waitingSessionId, pendingRoll, budget, directOnly
}) {
  const cfg = getConfig();
  const conversation = conversationConfigForChat(chatKey);
  let pendingEntries = [];
  let claimFromId = 0;
  let tierResult;
  if (!proactive) {
    purgeBlockedPending(agent.store, chatKey);
    pendingEntries = agent.store.peekUnread(chatKey, unreadScanLimit()) || [];
    if (directOnly) {
      const match = matchBudgetBatch(agent, chatKey, pendingEntries);
      if (!match) {
        discardWaiting(agent, waitingSessionId);
        return null;
      }
      claimFromId = match.fromId;
      pendingEntries = match.entries;
    }
    if (!pendingEntries.length && !manual) {
      abortWaiting(agent, waitingSessionId);
      return null;
    }
    const roll = pendingRoll && Date.now() - pendingRoll.at < 120000 ? pendingRoll.roll : undefined;
    tierResult = predictTier(agent, chatKey, { roll, entries: pendingEntries });
    if (claimFromId > 0) tierResult.shouldRespond = true;
    if (!manual && tierResult.shouldRespond === false) {
      skipBatch(agent, chatKey, waitingSessionId, {
        cfg, conversationMode: conversation.mode, pendingEntries, tierResult, budget, roll
      });
      return null;
    }
    // 没有未读的人工唤醒仍可使用现有上下文。
    if (!pendingEntries.length) proactive = true;
  }

  if (manual || proactive) {
    tierResult = {
      ...tierResult, tier: 4, count: fullContext(chatKey, conversation, cfg), shouldRespond: true,
      reason: manual ? (paced ? '自主节奏唤醒' : '控制台主动唤醒') : '主动机会'
    };
  }

  const runTimeoutMs = Math.min(240000, Math.max(1000, Number(cfg.api.runTimeoutMs) || 180000));
  return {
    cfg, conversation, tierResult, pendingEntries, proactive, runTimeoutMs,
    lease: proactive ? null : agent.store.claimUnread(chatKey, {
      limit: cfg.store.batchLimit, maxChars: cfg.store.batchMaxChars, leaseMs: runTimeoutMs + 60000,
      fromId: claimFromId,
      expectedIds: directOnly ? pendingEntries.map((entry) => entry.id) : undefined
    })
  };
}
