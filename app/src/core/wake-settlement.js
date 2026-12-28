import { terminalModelFailure } from '../llm/llm-resilience.js';
import { isRetryableError } from '../llm/llm.js';
import { isAcpAccessStop } from '../maibot/acp-access.js';
import { budgetStatus } from './budget.js';
import { friendProposalEnabled, getConfig } from './config.js';
import { buildDecisionSnapshot } from './decision-explanation.js';
import { isTimeActive } from './time-gate.js';
import { commitConversationThread, commitSessionHandoff } from './turn-commit.js';
import { markBatchRead } from './turn-decision.js';
import { log } from './turn-policy.js';
import { todayKey } from './util.js';

// 可选观察器和清理步骤不得互相阻断，更不能把已确认的回复送回失败分支。
export function guardWakeStep(chatKey, label, action) {
  const report = (error) => log.warn(`[orchestrator] ${chatKey} ${label}失败：`, error?.message ?? error);
  try {
    const result = action();
    if (result?.then) Promise.resolve(result).catch(report);
  } catch (error) {
    report(error);
  }
}

function acknowledge(store, lease, session) {
  if (lease) store.ackLease(lease.id);
  else store.completeRun(session.leaseId);
}

export function commitWake(agent, chatKey, session, input, runResult) {
  const { lease, conversation, triggerEntries } = input;
  const save = () => {
    const handoff = commitSessionHandoff(agent, session, {
      chatKey, triggerEntries, transientRecall: runResult?.transientRecall
    });
    commitConversationThread(agent, session, {
      chatKey, triggerEntries, handoff, conversation, runResult,
      leaseId: lease?.id || '', runId: session.leaseId
    });
  };
  if (conversation.mode === 'lifecycle') {
    // 生命周期把确认和检查点放在同一事务。事务回滚后只重做确认，绝不重跑模型。
    try {
      save();
      return;
    } catch (error) {
      session.threadError = String(error?.message ?? error);
      log.warn(`[lifecycle] ${chatKey} 收尾写库失败:`, session.threadError);
    }
    acknowledge(agent.store, lease, session);
  } else {
    acknowledge(agent.store, lease, session);
    guardWakeStep(chatKey, '保存会话交接', save);
  }
}

// 准备失败和执行失败共用此出口。只有执行中的失败可以触发通知，
// 已经跑完模型却未能写入确认时禁止自动重试，防止重复调用工具。
export function failWake(agent, chatKey, { lease, session, error, signal, completed = false }) {
  const timeClosed = error?.code === 'TIME_CONTROL_INACTIVE' || !isTimeActive(chatKey);
  const message = String(error?.message ?? error);
  const uncertain = /Delivery uncertain; batch held/.test(message);
  const cancelled = error?.code === 'DELIVERY_CANCELLED';
  let mayNotify = false;
  try {
    if (lease) {
      if (cancelled && !agent.store.hasUncertainEffects(lease.id)) {
        // 没有已送达的内容时，其余有效输入仍可正常处理。已送达的批次绝不自动重放。
        const withdrawnTarget = !error.cause && !error.invalidIds?.length;
        if (withdrawnTarget || agent.store.hasEffects(lease.id) || session?.sent?.length || session?.visibleReply || timeClosed) {
          agent.store.ackLease(lease.id);
        } else {
          agent.store.failLease(lease.id, message, { retryable: true, delayMs: 0, retire: error.invalidIds });
        }
      } else if (timeClosed && !agent.store.hasEffects(lease.id)) {
        agent.store.ackLease(lease.id);
      } else {
        // Only an interrupted service drain may resume a clean batch on restart.
        const interrupted = agent.draining && signal?.reason?.message === 'Run cancelled';
        const retryable = !completed && !terminalModelFailure(error) && !error?.noReplay && !timeClosed && !uncertain && !isAcpAccessStop(error)
          && signal?.reason?.message !== 'Run deadline exceeded'
          && (signal?.aborted ? Boolean(interrupted) : isRetryableError(error));
        // failLease 在事务内检查外发记录。held 或写库失败时不再追加兜底。
        const held = agent.store.failLease(lease.id, message, { retryable });
        mayNotify = held === false && !signal?.aborted && !completed && !uncertain && !timeClosed;
      }
    } else if (session?.leaseId) {
      // 主动运行不持有输入租约。仅清理已结束的发送，保留未知记录。
      agent.store.completeRun(session.leaseId);
    }
  } catch (cleanupError) {
    log.warn(`[orchestrator] ${chatKey} 消息收尾失败:`, cleanupError?.message ?? cleanupError);
  }
  return { timeClosed, uncertain, cancelled, mayNotify: mayNotify && !cancelled, message };
}

export function finishFailedWake(agent, chatKey, session, error, failure) {
  const { timeClosed, uncertain, message, cancelled } = failure;
  session.error = message;
  const status = timeClosed || cancelled ? 'aborted' : 'error';
  if (!uncertain && (!cancelled || error.cause)) guardWakeStep(chatKey, '记录故障', () => agent.getIncidentPilot()?.capture(error, {
    source: 'orchestrator', category: 'session', severity: timeClosed ? 'info' : 'error',
    chatKey, sessionId: session.id, details: { rounds: session.rounds, sentCount: session.sent.length }
  }));
  guardWakeStep(chatKey, '结束会话', () => agent.sessions.finish(session.id, status));
  guardWakeStep(chatKey, '广播会话结束', () => agent.emit('session-end', {
    sessionId: session.id, chatKey, status, error: message
  }));
  return status;
}

export function finishSuccessfulWake(agent, chatKey, session, input, manual) {
  const { cfg, conversation, tierResult, pendingEntries, triggerEntries, proactive } = input;
  const replied = session.sent.length > 0;
  const status = replied ? 'done' : 'noreply';
  const step = (name, fn) => guardWakeStep(chatKey, name, fn);
  if (replied) step('记录回复', () => agent.getHeartFlow?.()?.observeBotReply?.(chatKey));
  step('记录心流', () => agent.getHeartFlow?.()?.observeRunCompleted?.(chatKey, {
    usage: session.usage, replied, proactive
  }));
  step('记录触发判定', () => agent.lastDecisions.set(chatKey, buildDecisionSnapshot({
    chatKey, tierResult, pendingEntries, cfg, selfId: agent.onebot.selfId,
    budget: budgetStatus(getConfig(), agent.sessions?.todayUsage?.(todayKey()) || {}),
    conversationMode: conversation.mode,
    outcome: replied ? 'replied' : session.visibleReply === true ? 'interaction' : 'noreply'
  })));
  step('标记已读', () => {
    if (getConfig().platform?.readReceipts === true) markBatchRead(agent, chatKey, triggerEntries);
  });
  step('结束会话', () => agent.sessions.finish(session.id, status));
  step('采集记忆', () => agent.livingMemory?.captureTurn?.({
    chatKey, sessionId: session.id, triggerEntries, sent: session.sent
  }));
  step('广播会话结束', () => agent.emit('session-end', {
    sessionId: session.id, chatKey, status, sent: session.sent.length,
    finishReason: session.finishReason, usage: session.usage
  }));
  if (!manual && !proactive && triggerEntries.length) step('评估好友提案', () => {
    if (friendProposalEnabled()) return agent.getIdentityPilot()?.handleSuccessfulTurn?.({
      chatKey, triggerEntries, parentSessionId: session.id,
      triggerReason: tierResult.reason || '', repliedThisRun: replied
    });
  });
  return status;
}
