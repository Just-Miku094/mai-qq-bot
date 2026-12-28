import { getConfig } from '../core/config.js';
import { assertTimeAllowed, withTimeScope } from '../core/time-gate.js';
import { timeControlState } from '../core/time-control.js';
import { newTraceId, withTrace } from '../core/logger.js';
import { interactionError, activeHoursState, pollDue, nextDelayMs } from './qzone-interactions-policy.js';
import { automationAllowed, normalizedConfig } from './qzone-interactions-access.js';
import { save, recordFailure } from './qzone-interactions-state.js';
import { runRound } from './qzone-interactions-round.js';

/**
 * 哪些错误不算"这一轮失败了"：主动停止/重启（手动停用、换配置），以及全局时间控制把运行
 * 中止在非活跃时段。这两类都是正常结束，不该累计失败计数、更不该顶一条异常通知出来。
 */
export function isNonFailureRunError(error) {
  if (error?.code === 'TIME_CONTROL_INACTIVE') return true;
  return /Qzone interaction task stopped/i.test(String(error?.message ?? error));
}

export async function exclusive(manager, task, execute) {
  if (manager.running) throw interactionError('QZONE_INTERACTION_BUSY', '已有动态互动任务正在执行');
  assertTimeAllowed('');
  manager.task = task;
  manager.controller = new AbortController();
  manager.setProactiveSuppressed(true);
  manager.running = withTimeScope('', execute).finally(() => {
    manager.running = null;
    manager.task = null;
    manager.controller = null;
    manager.setProactiveSuppressed(false);
    manager.emit('qzone-interactions-status', manager.status());
  });
  manager.emit('qzone-interactions-status', manager.status());
  return manager.running;
}

export function schedule(manager, delay = 60000) {
  clearTimeout(manager.timer);
  if (manager.stopped) return;
  manager.nextRunAt = manager.now() + Math.max(1000, Number(delay) || 1000);
  manager.timer = setTimeout(() => {
    withTrace(newTraceId(), () => tick(manager)).catch((error) => {
      manager.log('[qzone-interactions] scheduler error:', error);
      // 这一轮炸了也要把下一次排上：否则 enabled:true 但永远不再跑，只有重启能恢复
      try { schedule(manager, 60000); } catch { /* 已停用 */ }
    });
  }, Math.max(1000, Number(delay) || 1000));
  manager.timer.unref?.();
}

async function tick(manager) {
  if (manager.stopped) return;
  // observe/暂停是全局闸门：不能只靠聊天发送的 assertCanSend，Qzone 写操作不经过它。
  if (!automationAllowed()) {
    schedule(manager, 60000);
    return;
  }
  const cfg = normalizedConfig();
  const now = manager.now();
  const time = timeControlState(getConfig().timeControl, '', now);
  if (!time.active) {
    schedule(manager, time.nextActiveAt ? time.nextActiveAt - now + 1 : 60000);
    return;
  }
  // 本功能自带活跃时段：窗口外不阅览动态（聊天回复不受影响）
  const hours = activeHoursState(cfg.activeHours, now);
  if (!hours.active) {
    const hasRand = cfg.feedIntervalMinMinutes != null && cfg.feedIntervalMaxMinutes != null;
    const entryJitter = Math.round(manager.random() * (hasRand ? 20 : 5) * 60000);
    schedule(manager, Math.max(1000, hours.nextActiveAt - now + 1 + entryJitter));
    return;
  }
  if (manager.running) {
    schedule(manager, 60000);
    return;
  }
  const feedIntervalMs = nextPollDelayMs(manager, 'feed', cfg);
  const hasFeedRange = cfg.feedIntervalMinMinutes != null && cfg.feedIntervalMaxMinutes != null;
  const hasReplyRange = cfg.replyIntervalMinMinutes != null && cfg.replyIntervalMaxMinutes != null;
  const due = pollDue(manager.state, cfg, now, hasFeedRange, hasReplyRange);
  let feedDue = due.feedDue;
  const replyDue = due.replyDue;
  if (feedDue && cfg.skipProbability > 0 && manager.random() < cfg.skipProbability) {
    manager.state.nextFeedPollAt = now + feedIntervalMs;
    save(manager);
    feedDue = false;
  }
  // 账号不一致时不进入 exclusive，
  // 且下面"成功清零"的分支不能吃掉这次失败（否则退避失效、退回 1Hz 空转，P1-2）
  const runSelfId = String(manager.onebot?.selfId || '');
  const accountMismatch = Boolean(manager.state.accountId) && manager.state.accountId !== runSelfId;
  if (accountMismatch) {
    // 账号不一致是**持久**状态：不进 exclusive 就等于连失败都不记 → failStreak 恒 0、
    // 退避失效、每 1 秒重排一次，功能静默停摆（2026-10-13 全项目审查 P2-1）。
    recordFailure(manager, `QQ 登录账号与 qzone-interactions 状态文件不一致（状态里是 ${manager.state.accountId}，当前是 ${runSelfId}），本轮跳过`);
  }
  if ((feedDue || replyDue) && !accountMismatch) {
    try {
      const result = await exclusive(manager, 'scheduled', () => runRound(manager, {
        kind: feedDue && replyDue ? 'all' : (feedDue ? 'feed' : 'reply'),
        source: 'scheduled',
        includeExisting: cfg.startupCatchup
      }));
      // 好友动态抓取失败（重试后仍没拿到）算这一轮降级：评论检查与未读积压已经照跑，
      // 但失败计数和退避照旧，保持"接口出问题就慢下来"的保护。
      const feedError = result?.run?.feedError;
      if (feedError) recordFailure(manager, `好友动态抓取失败（已重试一次）: ${feedError}`);
      else if (Number(manager.state.failStreak)) {
        manager.state.failStreak = 0;
        save(manager);
      }
    } catch (error) {
      // 主动停止/重启、或全局时间控制判定离开活跃时段：不是故障，不上报也不退避
      if (!isNonFailureRunError(error)) recordFailure(manager, String(error?.message ?? error));
    }
  }
  if (!manager.stopped) {
    const finishedAt = manager.now();
    if (hasFeedRange && (feedDue || !manager.state.nextFeedPollAt || manager.state.nextFeedPollAt <= finishedAt)) {
      manager.state.nextFeedPollAt = finishedAt + nextPollDelayMs(manager, 'feed', cfg);
      save(manager);
    }
    if (hasReplyRange && (replyDue || !manager.state.nextReplyPollAt || manager.state.nextReplyPollAt <= finishedAt)) {
      manager.state.nextReplyPollAt = finishedAt + nextPollDelayMs(manager, 'reply', cfg);
      save(manager);
    }
    schedule(manager, nextDelayMs(manager.state, cfg, finishedAt, hasFeedRange, hasReplyRange));
  }
}

function nextPollDelayMs(manager, kind, cfg) {
  const minM = kind === 'feed' ? cfg.feedIntervalMinMinutes : cfg.replyIntervalMinMinutes;
  const maxM = kind === 'feed' ? cfg.feedIntervalMaxMinutes : cfg.replyIntervalMaxMinutes;
  if (minM != null && maxM != null) {
    const lo = Math.min(minM, maxM);
    const hi = Math.max(minM, maxM);
    return Math.round((lo + manager.random() * (hi - lo)) * 60000);
  }
  const base = kind === 'feed' ? cfg.feedIntervalMinutes : cfg.replyIntervalMinutes;
  return Math.round(base * 60000 * (0.9 + manager.random() * 0.2));
}
