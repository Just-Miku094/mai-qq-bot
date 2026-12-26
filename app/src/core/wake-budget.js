import { isBlockedSender } from './blocklist.js';
import { budgetStatus } from './budget.js';
import { getConfig } from './config.js';
import { mentionsOrPokesBot } from './directed-at-bot.js';
import { fitUnreadBatch } from './unread-batch.js';
import { todayKey } from './util.js';

// 预检与执行用同一份策略。提醒和自主节奏也带 manual，只有控制台人工请求可豁免。
export function wakeBudget(agent, chatKey, { manual = false, paced = false, proactive = false } = {}) {
  const budget = budgetStatus(getConfig(), agent.sessions?.todayUsage?.(todayKey()) || {});
  const budgetExempt = manual && !paced;
  return {
    budget,
    blocked: budget.exceeded && budget.onExceed === 'block' && !budgetExempt,
    directOnly: budget.exceeded && budget.onExceed === 'degrade' && !budgetExempt
      && !proactive && String(chatKey).startsWith('group:')
  };
}

export function budgetHardBlock(agent) {
  return wakeBudget(agent, '', { proactive: true }).blocked;
}

// 与 claimUnread 的条数上限一致。只有实际派发需要检查字符数并确定领取起点。
export function unreadScanLimit() {
  return Math.min(100, Math.max(1, Number(getConfig().store?.batchLimit) || 100));
}

function directMatcher(agent, chatKey) {
  // 预检不修改未读，排除实际派发前 purgeBlockedPending 会移除的旧消息。
  return { test: (entry) => mentionsOrPokesBot(entry, agent.onebot.selfId)
    && !isBlockedSender(chatKey, entry.senderId) };
}

export function budgetWouldDrop(agent, chatKey) {
  const { blocked, directOnly } = wakeBudget(agent, chatKey);
  if (!directOnly) return blocked;
  const matcher = directMatcher(agent, chatKey);
  if (typeof agent.store.somePending === 'function') return !agent.store.somePending(chatKey, matcher);
  return !(agent.store.peekUnread(chatKey, unreadScanLimit()) || []).some(matcher.test);
}

// 字符数或条数截断都可能把直接互动挤出本批。靠后的 @ 单独起批，
// 保留前面的普通消息未读，并让档位、心流和实际领取使用同一批输入。
export function matchBudgetBatch(agent, chatKey, pendingEntries) {
  const maxChars = getConfig().store?.batchMaxChars;
  const mentionMatcher = directMatcher(agent, chatKey);
  const entries = fitUnreadBatch(pendingEntries, maxChars);
  if (entries.some(mentionMatcher.test)) return { fromId: 0, entries };
  const hit = typeof agent.store.findPending === 'function'
    ? agent.store.findPending(chatKey, mentionMatcher)
    : pendingEntries.find(mentionMatcher.test);
  if (!hit?.id) return null;
  const tail = agent.store.peekUnread(chatKey, unreadScanLimit(), hit.id) || [];
  // 预检与派发之间目标消息若已消失，不允许把权限转给其后的普通消息。
  if (tail[0]?.id !== hit.id || !mentionMatcher.test(tail[0])) return null;
  return { fromId: hit.id, entries: fitUnreadBatch(tail, maxChars) };
}
