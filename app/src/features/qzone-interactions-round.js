import crypto from 'node:crypto';
import { getConfig } from '../core/config.js';
import { emptyUsage } from '../llm/llm.js';
import { watchTimeWindow } from '../core/time-gate.js';
import { cleanText } from './qzone-interactions-policy.js';
import { automationAllowed, normalizedConfig } from './qzone-interactions-access.js';
import { save, recordFailure } from './qzone-interactions-state.js';
import { discoverFeeds, discoverReplies } from './qzone-interactions-discovery.js';
import { buildBatch } from './qzone-interactions-batch.js';
import { decide } from './qzone-interactions-decision.js';
import { executePlan } from './qzone-interactions-actions.js';

function finishSession(manager, session, run, error = null) {
  if (!session || !manager.sessions?.current?.has(session.id)) return;
  session.usage = { ...run.usage };
  session.model = run.model || session.model;
  session.finishReason = error ? run.error : `动态 ${run.selectedFeeds}，回复 ${run.selectedReplies}`;
  session.outcome = {
    sent: run.actions.filter((action) => action.status === 'done').length,
    finishReason: session.finishReason
  };
  if (error) session.error = run.error;
  manager.sessions.update(session.id);
  manager.sessions.finish(session.id, error ? 'error' : 'done');
  manager.emit('session-end', { sessionId: session.id, chatKey: session.chatKey });
}

export async function runRound(manager, { kind, source, includeExisting }) {
  // 双保险：tick 已经挡住自动轮询，但 runNow 是另一条入口。
  if (!automationAllowed()) {
    manager.log(`[qzone-interactions] 当前是 observe/暂停模式，跳过${source === 'manual' ? '手动' : '自动'}运行`);
    return { skipped: 'runtime-mode', reason: 'observe/paused' };
  }
  // 2026-10-06 复审 P2：持久化状态必须绑定账号。协议端（NapCat）换号登录后 selfId 变了，
  // 旧账号积压的动态/评论队列若照常出批，会以新账号身份对旧账号好友的动态点赞/评论、
  // 把回复发给旧账号的评论 —— daily-moments 对同一场景专门设了 MOMENT_ACCOUNT_CHANGED 闸，
  // 这里补齐同款防线：首次运行为空则回填当前账号；账号不匹配则拒绝执行（保留队列，
  // 换回原账号或清空状态后自动恢复）。
  const runSelfId = String(manager.onebot?.selfId || '');
  if (!manager.state.accountId) {
    if (runSelfId) {
      manager.state.accountId = runSelfId;
      save(manager);
    }
  } else if (manager.state.accountId !== runSelfId) {
    manager.log(`[qzone-interactions] QQ 登录账号已改变（状态属于 ${manager.state.accountId}，当前 ${runSelfId || '未知'}），本轮跳过执行；如确认切换账号，请清空 qzone-interactions 状态文件`);
    // 必须记失败走退避：裸 return 会让 lastFeedPollAt 停在过去，dueDelay 恒为 1000ms，
    // 巡检循环 1Hz 空转（2026-10-10 审查 C2）。账号不一致本身也值得让 owner 知道。
    recordFailure(manager, 'QQ 登录账号与 qzone-interactions 状态文件不一致，本轮跳过');
    return;
  }
  const cfg = normalizedConfig();
  const run = {
    id: crypto.randomUUID(),
    source,
    kind,
    status: 'running',
    startedAt: manager.now(),
    endedAt: 0,
    discoveredFeeds: 0,
    discoveredReplies: 0,
    selectedFeeds: 0,
    selectedReplies: 0,
    deferredFeeds: 0,
    deferredReplies: 0,
    actions: [],
    usage: emptyUsage(),
    model: '',
    error: ''
  };
  manager.state.runs.unshift(run);
  save(manager);
  const release = watchTimeWindow((error) => manager.controller?.abort(error), '');
  let session = null;
  try {
    let feedOk = false;
    if (kind === 'all' || kind === 'feed') {
      try {
        run.discoveredFeeds = await discoverFeeds(manager, cfg, manager.controller.signal);
        feedOk = true;
      } catch (error) {
        // 中止（手动停止/重启/离开活跃时段）照旧结束整轮，不算接口失败
        manager.controller?.signal?.throwIfAborted();
        // 好友动态这一路不再让整轮失败：腾讯侧偶发繁忙很常见，照 get_qzone_msg_list 的既有做法
        // 记下来继续跑——本轮仍然检查评论回复、处理已积压的未读。失败计数、退避和
        // "连续 3 次才上报"由 tick 统一处理，这里只留一条不出通知的日志。
        // 原因必须非空：下一轮要不要退避是看 feedError 真假的，空字符串会被当成"这轮没失败"，
        // 下次只隔 1 秒就又来一次——正是 2026-09-17 那次打密的形态。
        run.feedError = cleanText(error?.message ?? error, 500) || '好友动态接口调用失败（无错误信息）';
        console.log('[qzone-interactions] 好友动态本轮未取到，继续检查评论与积压:', run.feedError);
      }
    }
    if (kind === 'all' || kind === 'reply') {
      run.discoveredReplies = await discoverReplies(manager, cfg, manager.controller.signal);
    }
    // 基线只在本轮真的读到动态时才立：读失败就立基线，会把"上线前已存在的动态"错当成新内容
    const baselineFeed = feedOk && !manager.state.feedInitializedAt && (kind === 'all' || kind === 'feed');
    const baselineReply = !manager.state.replyInitializedAt && (kind === 'all' || kind === 'reply');
    if (baselineFeed) manager.state.feedInitializedAt = manager.now();
    if (baselineReply) manager.state.replyInitializedAt = manager.now();
    if (source === 'scheduled' && !includeExisting && (baselineFeed || baselineReply)) {
      if (baselineFeed) {
        for (const item of manager.state.feeds) if (item.status === 'unread') item.status = 'baseline';
      }
      if (baselineReply) {
        for (const item of manager.state.comments) if (item.status === 'unread') item.status = 'baseline';
      }
      run.status = 'baseline';
      run.endedAt = manager.now();
      save(manager);
      return { ok: true, run };
    }
    const batch = buildBatch(manager, kind, cfg);
    run.selectedFeeds = batch.feeds.length;
    run.selectedReplies = batch.replies.length;
    run.deferredFeeds = batch.deferredFeeds;
    run.deferredReplies = batch.deferredReplies;
    run.estimatedInputTokens = batch.estimatedTokens;
    run.inputBudgetTokens = batch.budget;
    if (!batch.feeds.length && !batch.replies.length) {
      run.status = run.feedError ? 'partial-feed-error' : 'idle';
      run.endedAt = manager.now();
      save(manager);
      return { ok: true, run };
    }
    session = manager.sessions?.create({
      chatKey: 'system:qzone-interactions',
      trigger: 'qzone-interactions',
      triggerSummary: kind === 'reply' ? '检查空间评论回复' : '阅览好友动态'
    }) || null;
    if (session) {
      run.sessionId = session.id;
      session.chatName = '动态互动';
      session.model = getConfig().api?.model || '';
      session.conversationMode = 'legacy';
    }
    const decided = await decide(manager, batch, cfg, session, manager.controller.signal);
    run.usage = decided.usage;
    run.model = decided.model;
    run.plan = decided.plan;
    // ⚠️ 这里**不要**提前把整批标成 reviewed（2026-10-03 全量审查）：下面 executePlan 的两个
    // 循环头会在"手动停止/窗口关闭"时 break，未执行的条目必须保持 unread 留给下个活跃窗口重试 ——
    // 提前标记会让它们既没被互动、又永远不再进批次（下一轮只挑 unread），静默吞掉。
    // 状态由 executePlan 逐条落（成功 reviewed / 失败 unknown / 未尝试保持原样）。
    save(manager);
    await executePlan(manager, decided.plan, batch, cfg, manager.controller.signal, run);
    run.status = run.actions.some((action) => action.status === 'unknown')
      ? 'partial-unknown'
      : (run.feedError ? 'partial-feed-error' : 'done');
    run.endedAt = manager.now();
    save(manager);
    finishSession(manager, session, run);
    return { ok: true, run };
  } catch (error) {
    run.status = error?.code === 'TIME_CONTROL_INACTIVE' ? 'deferred' : 'failed';
    run.error = cleanText(error?.message ?? error, 1000);
    run.endedAt = manager.now();
    if (session) {
      run.usage = { ...session.usage };
      run.model = session.model || run.model;
    }
    save(manager);
    finishSession(manager, session, run, error);
    throw error;
  } finally {
    release();
  }
}
