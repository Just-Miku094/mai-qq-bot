import { withMediaConversation } from './media-budget.js';
import { withDecisionTrace, traceDecision } from './decision-trace.js';
import path from 'node:path';
import { resolveDirectDelayWithImageGrace } from '../llm/midrun-inbox.js';
import { buildToolDefs } from '../tools/tools.js';
import { canRun } from './access.js';
import { DATA_DIR, getConfig, updateConfig } from './config.js';
import { createDecisionLog } from './decision-explanation.js';
import { mentionsOrPokesBot } from './directed-at-bot.js';
import { closeOpenHistoryExclusions } from './history-exclusions.js';
import { newTraceId, withTrace } from './logger.js';
import { trackConsolidation } from './consolidation-jobs.js';
import { maybeConsolidateMemory, performConsolidation } from './memory-consolidation.js';
import { directWakeDelayFor } from './message-burst.js';
import { readOwnerUin } from './notify-owner.js';
import { releaseStaleUnknown } from './outbox-auto-release.js';
import {
  fireDueReminders, fireDueScheduledWakes, maybeScheduleFollowUp, scheduleInitiativeWake, startProactiveLoop,
  startReminderLoop, startScheduledWakeTicker, stopReminderLoop
} from './proactive-runner.js';
import {
  TimeControlError, assertTimeAllowed, isTimeActive, watchTimeWindow, withTimeScope
} from './time-gate.js';
import { wakeBudget } from './wake-budget.js';
import { prepareWakeInput } from './wake-input.js';
import { commitWake, failWake, finishFailedWake, finishSuccessfulWake, guardWakeStep } from './wake-settlement.js';
import {
  applySessionTrigger, applyWaitingConversation, budgetWouldDrop, chatRuntimeDecision, ensurePacedWake,
  pacingApplies, predictTier, unreadScanLimit
} from './turn-decision.js';
import { lookupChatName, runAgent } from './turn-executor.js';
import { log } from './turn-policy.js';
import { abortWaiting, discardWaiting, previewWaiting, promoteWaiting } from './waiting-session.js';
import { WakeScheduler } from './wake-scheduler.js';
import { unavailableTarget } from './delivery-guard.js';
import { createEventBus, todayKey, settleWithDeadline } from './util.js';
import { pendingModelTransports } from '../llm/llm-resilience.js';

export {
  followUpPlan, proactiveWindows, proactiveWindowState, proactiveProbability, proactiveScopes,
  proactiveCandidates
} from './proactive-runner.js';
export { estimateNextPromptTokens } from '../llm/audit-estimate.js';
export { randomWakeDelay, triggerKindForTier } from './turn-policy.js';
export { shouldAutoConsolidate, consolidationRejectionReason } from './memory-consolidation.js';
export { finishBarrierBlock } from './turn-executor.js';
export { isDirectedAtBot } from './directed-at-bot.js';
export { parseInlineToolCalls } from '../tools/inline-tools.js';

// 先撤下全部定时器。单个会话的存储或广播失败不能阻止其他会话收尾。
function clearPendingWakes(agent, finish) {
  for (const { waitingSessionId } of agent.wakeQueue.drain()) {
    if (!waitingSessionId) continue;
    try {
      finish(agent, waitingSessionId);
    } catch (error) {
      log.warn('[orchestrator] 清理等待会话失败：', error);
    }
  }
}

// 编排器：事件驱动的"无状态运行"核心。
//
// 流程（对应需求）：
//   机器人空闲 → 用户发言 → 防抖聚批(wakeDelayMs) → 新开会话（一次独立的 agent 处理）
//   → 领取未读批次租约 → agent 用工具发言/决定不发言 → 成功后确认该批次
//   → 会话弃置（不留 LLM 历史）→ 发现 JSON 里有未读 → drainDelayMs 后再新开会话 → …
//   → 直到没有未读 → 回到空闲。
//
// 同一会话（群/私聊）同时最多一个运行；运行期间新消息只写 JSON（未读），不叠加触发。
// 不同会话之间并行，受 maxConcurrentRuns 全局限流。

export class Orchestrator {
  constructor({
    store,
    memory,
    livingMemory = null,
    stickers,
    sender,
    sessions,
    onebot,
    reminders = null,
    effects = null,
    getGames = null,
    emit = null,
    random = Math.random,
    getIdentityPilot = null,
    getIncidentPilot = null,
    getPlugins = null,
    getMcp = null,
    getLifeFeed = null,
    getStyleDistiller = null,
    getHeartFlow = null
  }) {
    this.store = store;
    this.memory = memory;
    this.livingMemory = livingMemory;
    this.stickers = stickers;
    this.sender = sender;
    this.sessions = sessions;
    this.onebot = onebot;
    this.reminders = reminders;
    // 出站副作用账本（可选）：日报/提醒/游戏终局用它做幂等与 unknown 留痕
    this.effects = effects;
    this.getPlugins = typeof getPlugins === 'function' ? getPlugins : null;
    this.getMcp = typeof getMcp === 'function' ? getMcp : null;
    this.getLifeFeed = typeof getLifeFeed === 'function' ? getLifeFeed : null;
    this.getGames = typeof getGames === 'function' ? getGames : null;
    this.random = random;
    this.getIdentityPilot = typeof getIdentityPilot === 'function' ? getIdentityPilot : (() => null);
    this.getIncidentPilot = typeof getIncidentPilot === 'function'
      ? getIncidentPilot
      : (() => null);
    this.getStyleDistiller = typeof getStyleDistiller === 'function'
      ? getStyleDistiller
      : (() => null);
    this.getHeartFlow = typeof getHeartFlow === 'function'
      ? getHeartFlow
      : (() => null);
    this.emit = typeof emit === 'function' ? emit : ((b) => b.emit.bind(b))(createEventBus());
    this.toolDefs = buildToolDefs();

    this.chatNameCache = new Map();    // groupId -> name
    this.wakeQueue = new WakeScheduler();
    this.lastDecisions = createDecisionLog({ file: path.join(DATA_DIR, 'decision-log.json') });
    this.controllers = new Map();
    this.runTasks = new Set();
    this.memoryAbort = new AbortController();   // 记忆整理的后台模型调用也要随停机中止
    this.retryTimer = null;
    this.consolidating = new Set();    // 正在整理记忆的 chatKey
    this.runningChats = new Set();     // 正在运行的 chatKey
    // 本进程此刻仍在执行的租约 id。兜底回收必须绕开它们 —— 否则「租约先到期、执行还活着」
    // 的窗口里回收会把消息放回 pending，而那个执行稍后照样发出去 → 同一批被答两遍。
    // 详见 store.recoverExpired 的注释（2026-10-09 全面审查）。
    this.liveLeases = new Set();
    this.activeRuns = new Map();       // chatKey -> sessionId
    this.actionMemory = new Map();     // chatKey -> { at: { kind: ts } }（动作冷却跨轮）
    this.runSeq = new Map();           // chatKey -> 第几次处理（跨重启清零即可）
    this.paused = getConfig().runtime?.paused === true;
    this.pauseReason = null;
    this.proactiveTimers = new Map();   // scope(group/private) -> timer：两个范围各自排程
    this.proactiveEpoch = 0;            // 重启循环时 +1：旧 tick 不能再排新 timer
    this.proactiveSuppressions = new Set();
    // 模型自己安排的「稍后主动发言」：chatKey -> { at, note, timer }
    this.scheduledWakes = new Map();
    this.scheduledWakeTicker = null;
    this.aborted = false;
    this.draining = false;
  }

  setProactiveSuppressed(reason, suppressed) {
    const key = String(reason || 'background-task');
    if (suppressed) this.proactiveSuppressions.add(key);
    else this.proactiveSuppressions.delete(key);
  }

  enforceChatControl(chatKey) {
    const decision = chatRuntimeDecision(this, chatKey);
    if (decision.allowed) return decision;
    discardWaiting(this, this.wakeQueue.take(chatKey)?.waitingSessionId);
    this.controllers.get(chatKey)?.abort(Object.assign(
      new Error(decision.reason || '会话已被管理员阻塞'),
      { code: 'CHAT_BLOCKED' }
    ));
    return decision;
  }

  enforceTimeControl() {
    if (getConfig().timeControl?.enabled !== true) return;
    for (const chatKey of this.store.listChats()) {
      if (isTimeActive(chatKey)) continue;
      discardWaiting(this, this.wakeQueue.take(chatKey)?.waitingSessionId);
      this.controllers.get(chatKey)?.abort(new TimeControlError(chatKey));
      // Only pending inputs are retired; held/leased deliveries retain their audit state.
      if (this.store.markAllRead(chatKey)) this.emit('chat-update', chatKey);
    }
  }

  /**
   * 恢复后处理：所有当前有未读消息的会话都安排一次唤醒，把积压消息补处理掉。
   * 如果模型未配置，wake 会自然跳过（消息保留未读，不丢失）。
   */
  drainBacklogAfterResume() {
    if (this.draining) return;
    for (const chatKey of this.store.listChats()) {
      if (this.store.unreadCount(chatKey) <= 0) continue;
      // 同兜底回收：已有活跃租约的会话由那次执行的收尾自己 drain，这里再排一次只会
      // 空转出一个立刻被中止的会话（2026-10-09 全面审查，与上面 ticker 同一类问题）。
      if (this.store.hasLeasedRun(chatKey)) continue;
      if (budgetWouldDrop(this, chatKey)) continue;   // 同兜底回收：会丢的唤醒就不排
      this.scheduleWake(chatKey, 0);
    }
  }

  /**
   * 自动释放"未知已消解"的 held（Issue #84）。
   * 回收循环每 5 秒先回收过期租约、再走这里：过期租约可能当场产生 held，
   * 而它们的 outbox 如果已经终结，这一轮就该解除会话阻塞，不能等人工点「核对」。
   */
  releaseResolvedHeld() {
    releaseStaleUnknown({ store: this.store, effects: this.effects, emit: this.emit.bind(this) });
    let result;
    try {
      result = this.store.autoReleaseResolvedHeld();
    } catch (error) {
      log.error('[held] 自动释放检查失败（下一轮再试）：', error?.message ?? error);
      return { released: [], kept: [] };
    }
    for (const item of result.released) {
      log.info(`[held] 自动释放 ${item.chatKey} run=${item.runId}：${item.messages} 条消息`
        + `（${item.reason}，outbox=${JSON.stringify(item.outbox)}）`);
      try { this.emit('chat-update', item.chatKey); } catch { /* 控制台刷新失败不影响释放 */ }
    }
    return result;
  }

  /**
   * 长跑进程的 deferred 兜底：富化任务异常/停服竞态可能留下永久不可见的行。
   * 这是最后兜底，不是队列调度：同一会话的富化是串行的，队列可能正常排几十秒；
   * 只在 5 分钟仍未放行时才按占位符收掉，且 app 侧任务真正开始时会把 deferred_at 刷新。
   */
  releaseStaleDeferred() {
    const timeout = Math.max(200, Number(getConfig().messageTypes?.enrichTimeoutMs) || 5000);
    const olderThanMs = Math.max(5 * 60 * 1000, timeout * 4 + 5000);
    let chats = [];
    try {
      chats = this.store.releaseStaleDeferred?.({ olderThanMs }) || [];
    } catch (error) {
      log.error('[ingest] 兜底放行 deferred 失败（下一轮再试）：', error?.message ?? error);
      return [];
    }
    for (const chatKey of chats) {
      log.warn(`[ingest] ${chatKey} 的延迟富化超过 ${Math.round(olderThanMs / 1000)}s，按占位符放行`);
      try { this.emit('chat-update', chatKey); } catch { /* 控制台刷新失败不影响放行 */ }
    }
    return chats;
  }

  startRecoveryLoop() {
    if (this.draining) return;
    clearInterval(this.retryTimer);
    // sending 行的年龄上限：一次发送最多等 runTimeoutMs，再留 60 秒给记账。
    // 运行期也必须收口 —— 只在启动时收（markStaleSendingUnknown）会让记账失败的
    // 那一行把会话永久挡到下一次重启（2026-11-04 复核 P1）。
    const staleSendingMs = () => Math.max(5 * 60_000,
      (Number(getConfig().api?.runTimeoutMs) || 180_000) + 60_000);
    // 启动首轮与周期 tick 同口径：SQLITE_BUSY/磁盘暂时不可用不能把整个进程带崩，
    // 更不能让 retryTimer 没装上。下一轮 5 秒后重试。
    try {
      this.store.ageStaleSending?.(staleSendingMs());
      this.store.recoverExpired(Date.now(), { live: this.liveLeases });
      this.releaseResolvedHeld();
      this.releaseStaleDeferred();
      this.store.expireConversationThreads?.();
    } catch (error) {
      log.error('[recovery] 启动首轮回收失败（5 秒后重试）：', error?.message ?? error);
    }
    this.retryTimer = setInterval(() => {
      // 兜底回收不能把进程带走：SQLITE_BUSY、磁盘满、库损坏都可能在恢复期间抛出，
      // 而 server.js 的 uncaughtException 会直接 process.exit(1)。下一个 tick 再试即可。
      try {
        this.store.ageStaleSending?.(staleSendingMs());
        this.store.recoverExpired(Date.now(), { live: this.liveLeases });
        this.releaseResolvedHeld();
        this.releaseStaleDeferred();
        this.store.expireConversationThreads?.();
        if (this.paused || this.draining) return;
        // ⚠️ 「今天别再花钱」（onExceed=block）时**不能**继续给有未读的会话排唤醒：
        // wake 会在预算闸门处直接 return，未读原地不动 → 下一个 tick 又排一次 ——
        // 每 tick 新建并中止一个会话、当日 runs 计一次，永不停止（2026-10-04 全面复审 P2
        // 实测：5 tick → 5 个会话文件、runs=5、模型调用 0；配合会话保留策略会挤掉真实历史）。
        // ⚠️ degrade 同样会空转（只是没有模型调用与 runs 计数）：wake 走到 degrade 闸门 →
        // 建好的等待会话被立刻丢弃 → 未读原地不动 → 下个 tick 再来。所以这里**逐会话**判
        // 「这个唤醒会不会被预算闸门丢掉」，会丢的就不排（2026-10-04 复审 P2）。
        for (const key of this.store.listChats()) {
          // ⚠️ hasLeasedRun：硬崩溃后 runs 表会留下未过期的 leased 残行，此时排唤醒 →
          // claimUnread 返回 null → 静默中止，每 5 秒建一个空会话（详见 store.recoverExpired）。
          if (!canRun(key) || this.runningChats.has(key) || this.wakeQueue.has(key)
            || this.store.unreadCount(key) <= 0
            || this.store.hasLeasedRun(key)
            || !chatRuntimeDecision(this, key).allowed) continue;
          if (budgetWouldDrop(this, key)) continue;
          // 自主节奏：兜底回收也不能绕过 pacing 直接排 8–12 秒的即时唤醒，
          // 否则普通消息会在十几秒内被处理，概率档下还会被 markRead 静默丢弃
          // （2026-10-31 盲审 P1）。只保证"有一次 paced 安排"，已存在则不顶掉。
          if (pacingApplies(key)) {
            const pending = this.store.peekUnread(key, unreadScanLimit()) || [];
            const mentioned = pending.some((message) => mentionsOrPokesBot(message, this.onebot.selfId));
            if (!(mentioned && getConfig().pacing?.instantOnMention !== false)) {
              ensurePacedWake(this, key);
              continue;
            }
          }
          this.scheduleWake(key);
        }
      } catch (error) {
        log.error('[recovery] 兜底回收这一轮出错（不影响下一轮）:', error?.message ?? error);
      }
    }, 5000);
    this.retryTimer.unref?.();
  }

  // ── 入站接口 ───────────────────────────────────────────────────────────

  /** 收到新消息（已通过白名单校验并写入 store）。 */
  onIncoming(chatKey, incoming = null) {
    if (this.paused || this.draining || !canRun(chatKey)) return;
    if (!chatRuntimeDecision(this, chatKey).allowed) return;
    if (this.runningChats.has(chatKey)) return;   // 运行结束后 drain 会接管
    // 直接互动（私聊 / @ / 拍一拍 / 引用机器人）走短聚批；普通群消息仍按 8-12 秒攒批。
    // 拍一拍/贴表情等事件调用方可能不传 payload，此时从当前未读里判断是否直接互动。
    const direct = chatKey.startsWith('private:')
      || (incoming
        ? mentionsOrPokesBot(incoming, this.onebot.selfId)
        : (this.store.peekUnread(chatKey, unreadScanLimit()) || [])
          .some((message) => mentionsOrPokesBot(message, this.onebot.selfId)));
    // 自主节奏：不即时唤醒，攒着等"自己安排的醒来"统一处理；被 @ 时例外
    if (pacingApplies(chatKey)) {
      // 窗口与 #wake / #budgetWouldDrop 同口径（#unreadScanLimit）：@ 落在窗口后半段时同样
      // 算"被 @ 了"，不该因为看少了而被丢进自主节奏排队。
      const pending = this.store.peekUnread(chatKey, unreadScanLimit()) || [];
      const mentioned = pending.some((m) => mentionsOrPokesBot(m, this.onebot.selfId));
      if (!(mentioned && getConfig().pacing?.instantOnMention !== false)) {
        ensurePacedWake(this, chatKey);
        return;
      }
    }
    this.scheduleWake(chatKey, direct ? resolveDirectDelayWithImageGrace(chatKey, getConfig(), this.store.peekUnread(chatKey, unreadScanLimit()), directWakeDelayFor(chatKey, getConfig()), incoming) : null, { direct });
  }

  /** 最近一次"为什么没回"（档位/原因/概率）；没有记录返回 null。 */
  decisionFor(chatKey) {
    return this.lastDecisions?.get(String(chatKey)) || null;
  }

  /** 最近决策历史（新→旧），供控制台解释“为什么回/不回”。 */
  decisionsFor(chatKey, limit = 20) {
    return this.lastDecisions?.list?.(String(chatKey), limit) || [];
  }

  // 保留旧诊断入口；调度状态只存于 WakeScheduler。
  get pendingWake() { return this.wakeQueue; }
  get firstPendingAt() { return this.wakeQueue.firstPendingAt; }

  scheduleWake(chatKey, delay = null, { direct = false, skipWaitingSession = false } = {}) {
    if (this.paused || this.draining || !canRun(chatKey)) return;
    if (!chatRuntimeDecision(this, chatKey).allowed) return;
    // 全局并发已满时只重排，不反复创建、落盘、丢弃等待会话。
    const preview = skipWaitingSession || this.runningChats.has(chatKey) ? null : (batch, ms) => {
      const predicted = predictTier(this, chatKey, { roll: batch.pendingRoll.roll });
      previewWaiting(this, chatKey, batch, predicted, ms);
    };
    try {
      return this.wakeQueue.schedule(chatKey, {
        config: getConfig(), random: this.random, delay, direct, preview,
        dispatch: (options) => {
          if (this.paused || this.draining || this.runningChats.has(chatKey)) {
            abortWaiting(this, options.waitingSessionId);
            return;
          }
          // wake 本身已登记到 runTasks，停机只需等待这一份。
          this.wake(chatKey, options).catch((error) => log.error(`[orchestrator] wake ${chatKey} 出错:`, error));
        }
      });
    } catch (error) {
      this.#abortSchedule(chatKey, error);
      return;
    }
  }

  #abortSchedule(chatKey, error) {
    log.error(`[orchestrator] 排程失败（${chatKey}）：`, error);
    abortWaiting(this, this.wakeQueue.take(chatKey)?.waitingSessionId, '排程失败');
  }

  #budgetNotifiedDay = '';

  /** 「今天的额度用完了」这句按 chatKey × 天去重：没有它，兜底回收每 5~25s 重排一次就会在群里刷屏。 */
  #budgetSaid = new Map();

  /** 模型最终失败时给直接互动的一句兜底：按会话冷却，避免故障期间刷屏。 */
  #failureNoticeAt = new Map();

  /**
   * 正在派发、还没确认播报的提醒 id。标记已触发改到了唤醒完成之后（2026-10-20），
   * 这中间状态仍是 pending；没有这个集合，30 秒后的下一轮会把同一条再派一次。
   */
  #remindersInFlight = new Set();

  /**
   * 额度用完的固定文案：同一天同一会话只发一次（2026-10-03 全量审查：原来无条件发，
   * 而该分支又不消费未读 → 兜底回收无限重排 → 同一天同一个群能刷出几十条）。
   * 跨天自动重来；条目按天淘汰（只保留当天的，内存不涨）。
   */
  async #maybeSayBudgetExhausted(chatKey) {
    const day = todayKey();
    if (this.#budgetSaid.get(chatKey) === day) return;
    this.#budgetSaid.set(chatKey, day);
    if (this.#budgetSaid.size > 500) {
      for (const [key, seenDay] of this.#budgetSaid) if (seenDay !== day) this.#budgetSaid.delete(key);
    }
    try { await this.sender.sendTextBatch(chatKey, ['今天的额度用完了，明天再聊'], {}); }
    catch { /* 发送失败不阻断 */ }
  }

  /**
   * 模型重试耗尽、直接互动（@/私聊/引用）一条都没发出去时，给等的人一句可见的兜底。
   * 只做一次短句 + 每会话冷却；普通群消息、主动唤醒、观察/安静时段都不发。
   */
  async #maybeSayFailureNotice(chatKey, {
    triggerEntries = [], sentCount = 0, proactive = false, manual = false, timeClosed = false
  } = {}) {
    // 停服/暂停触发的 abort 不是模型失败，不能给正在等的人发“卡了一下”。
    if (this.draining || this.paused || proactive || manual || timeClosed || sentCount > 0 || !canRun(chatKey)) return;
    if (!chatRuntimeDecision(this, chatKey).allowed) return;
    const cfg = getConfig().failureNotice || {};
    if (cfg.enabled === false) return;
    const direct = chatKey.startsWith('private:')
      || (triggerEntries || []).some((m) => mentionsOrPokesBot(m, this.onebot.selfId));
    if (!direct) return;
    const cooldownMs = Math.max(60000, (Number(cfg.cooldownMinutes) || 8) * 60000);
    const now = Date.now();
    if (now - Number(this.#failureNoticeAt.get(chatKey) || 0) < cooldownMs) return;
    const beforeDelivery = () => !this.draining && !this.paused && canRun(chatKey)
      && triggerEntries.every(m => !unavailableTarget(this.store, chatKey, m.mid)
        && !unavailableTarget(this.store, chatKey, m.reply?.messageId ?? m.reply?.id));
    try { if (!beforeDelivery()) return; } catch { return; }
    this.#failureNoticeAt.set(chatKey, now);
    if (this.#failureNoticeAt.size > 500) {
      for (const [key, at] of this.#failureNoticeAt) {
        if (now - Number(at) > cooldownMs) this.#failureNoticeAt.delete(key);
      }
    }
    /* persona-failure-notice-v1 */
    const customPool = Array.isArray(cfg.messages) ? cfg.messages.map((x) => String(x || '').trim()).filter(Boolean) : [];
    const noticeLine = customPool.length ? customPool[now % customPool.length] : '卡了一下，等下再说';
    try { await this.sender.sendTextBatch(chatKey, [noticeLine], { persona: true, beforeDelivery }); }
    catch { /* 兜底文案发不出去也不影响收尾 */ }
  }

  /**
   * 超限当天私聊管理员一次（改进方案 #8/J.3：去重键 = dayKey，内存态即可 —— 重启最多重发一条，
   * 不值得为此落盘）。发送走主进程 sender（WS 通道）；失败静默，不影响拦截逻辑。
   */
  #maybeNotifyBudgetExceeded(budget) {
    const day = todayKey();
    if (this.#budgetNotifiedDay === day) return;
    this.#budgetNotifiedDay = day;
    const owner = readOwnerUin(getConfig());
    if (!/^\d{5,15}$/.test(owner)) return;
    const unpriced = budget.unpricedRuns > 0 ? `（另有 ${budget.unpricedRuns} 次运行未计价，未计入金额）` : '';
    const text = `每日花费已达上限：估算已用 ¥${budget.spentYuan.toFixed(2)} / ¥${budget.limitYuan}${unpriced}。`
      + (budget.onExceed === 'block'
        ? '超限策略＝停止：新消息将不处理，明天自动恢复。'
        : '超限策略＝降级：群里只回应 @，私聊不受限，明天自动恢复。');
    Promise.resolve(this.sender?.sendTextBatch?.(`private:${owner}`, [text], {})).catch(() => { /* 通知失败静默 */ });
  }

  /** 兼容旧调用方的布尔接口。 */
  forceWake(chatKey) {
    return this.requestManualWake(chatKey).ok;
  }

  /** 手动触发一次处理，并返回供控制台展示的明确结果。 */
  requestManualWake(chatKey, { wakeNote = '' } = {}) {
    if (this.draining) return { ok: false, reason: 'Agent 正在停止' };
    if (this.paused) return { ok: false, reason: 'Agent 已暂停' };
    if (!canRun(chatKey)) {
      return { ok: false, reason: '当前运行模式、白名单或时间控制不允许唤醒' };
    }
    const chatDecision = chatRuntimeDecision(this, chatKey);
    if (!chatDecision.allowed) {
      return { ok: false, reason: chatDecision.reason || '该会话当前被阻塞' };
    }
    if (this.runningChats.has(chatKey)) {
      return { ok: false, reason: '该会话正在处理中' };
    }
    // 硬崩溃会留下未过期的 leased 残行：此时手动唤醒 → claimUnread 返回 null → 静默中止，
    // 控制台却显示"已触发"。与自动路径（ticker/drainBacklog 的 hasLeasedRun 闸门）同一口径
    //（2026-10-10 审查 A2）；正常情况下回收器几秒内清掉残行，稍后重试即可。
    if (this.store.hasLeasedRun(chatKey)) {
      return { ok: false, reason: '该会话有未回收的运行租约（上次运行可能硬崩溃），几秒后重试' };
    }
    if (this.runningChats.size >= Math.max(1, Number(getConfig().maxConcurrentRuns) || 2)) {
      return { ok: false, reason: '当前并发已满，请稍后重试' };
    }
    if (!String(getConfig().api.model || '').trim()) {
      return { ok: false, reason: '模型未设置' };
    }

    // 先完成会失败的读取；接管时连同等待会话及本批预判一起取走。
    const mode = this.store.unreadCount(chatKey) > 0 ? 'unread' : 'context';
    const batch = this.wakeQueue.take(chatKey);
    this.wake(chatKey, { ...batch, manual: true, wakeNote }).catch((error) =>
      log.error(`[orchestrator] manual wake ${chatKey} 出错:`, error));
    return { ok: true, mode };
  }

  // ── 核心循环 ───────────────────────────────────────────────────────────

  wake(chatKey, options = {}) {
    if (this.draining) return Promise.resolve();
    // #6：每次运行一个 trace id —— 运行期日志自动带 [id] 前缀，/api/status 的 lastTraceId
    // 记录"最近一次运行"（拿它去 journalctl / 日志文件捞整条链路）
    const task = withTrace(newTraceId(), () => withTimeScope(chatKey, () => withDecisionTrace(options.queuedAt,
      () => withMediaConversation(chatKey, () => this.#wake(chatKey, options)))));
    this.runTasks.add(task);
    task.then(() => this.runTasks.delete(task), () => this.runTasks.delete(task));
    return task;
  }

  // 从队列取出后，唤醒方负责收回未能启动的等待会话，包括前置检查读写失败。
  #wakePreflight(chatKey, waitingSessionId) {
    if (!canRun(chatKey) || !chatRuntimeDecision(this, chatKey).allowed) {
      discardWaiting(this, waitingSessionId);
      return false;
    }
    if (this.draining || this.paused || this.runningChats.has(chatKey)) {
      abortWaiting(this, waitingSessionId);
      return false;
    }

    // 模型未设置：不产生报错会话，消息保留为未读；设置模型后（下一条消息或手动唤醒）自动补处理
    if (!String(getConfig().api.model || '').trim()) {
      if (waitingSessionId) abortWaiting(this, waitingSessionId, '模型未设置');
      return false;
    }

    // 全局并发限制：满了就稍后重试
    if (this.runningChats.size >= Math.max(1, Number(getConfig().maxConcurrentRuns) || 2)) {
      if (waitingSessionId) discardWaiting(this, waitingSessionId);
      this.scheduleWake(chatKey, 3000, { skipWaitingSession: true });
      return false;
    }
    return true;
  }

  async #wake(chatKey, {
    proactive = false, manual = false, waitingSessionId = null, wakeNote = '', paced = false, pendingRoll = null
  } = {}) {
    try {
      if (!this.#wakePreflight(chatKey, waitingSessionId)) return;
    } catch (error) {
      log.error(`[orchestrator] 唤醒前置判定失败（${chatKey}）：`, error);
      if (waitingSessionId) abortWaiting(this, waitingSessionId, '前置判定失败');
      return;
    }

    const [kind, chatId] = String(chatKey).split(':');
    let input;
    try {
      const { budget, blocked, directOnly } = wakeBudget(this, chatKey, { manual, paced, proactive });
      if (budget.exceeded && budget.notify) {
        guardWakeStep(chatKey, '通知预算', () => this.#maybeNotifyBudgetExceeded(budget));
      }
      if (blocked) {
        if (!proactive && !paced && canRun(chatKey)) await this.#maybeSayBudgetExhausted(chatKey);
        abortWaiting(this, waitingSessionId, '本轮额度已用完');
        return;
      }
      input = prepareWakeInput(this, chatKey, { manual, paced, proactive, waitingSessionId, pendingRoll, budget, directOnly });
    } catch (error) {
      guardWakeStep(chatKey, '收回等待', () => abortWaiting(this, waitingSessionId, String(error?.message ?? error)));
      throw error;
    }
    if (!input) return;
    const { lease, conversation, tierResult, runTimeoutMs } = input;
    proactive = input.proactive;
    if (!proactive && !lease) {
      abortWaiting(this, waitingSessionId);
      return;
    }

    // 取得租约后，所有读写、观察器和回调都在同一个 finally 的保护范围内。
    let controller, runTimer, releaseTimeGuard, session, seq, status;
    this.runningChats.add(chatKey);
    if (lease) this.liveLeases.add(lease.id);
    try {
      let triggerEntries;
      try {
        triggerEntries = lease?.messages || [];
        input.triggerEntries = triggerEntries;
        if (!tierResult || (lease && !triggerEntries.length)) throw new Error('唤醒缺少档位或租约消息');
        // MaiSaka 心流只观察实际领取到的消息，主动唤醒没有输入批次。
        if (lease) {
          this.getHeartFlow?.()?.observeIncoming?.(chatKey, {
            entries: triggerEntries, directCall: tierResult.tier === 1, keywordHit: tierResult.tier === 2
          });
        }
        traceDecision();
        seq = (this.runSeq.get(chatKey) || 0) + 1;
        this.runSeq.set(chatKey, seq);
        const first = triggerEntries[0];
        const triggerSummary = manual
          ? (paced ? '到点唤醒' : '控制台主动唤醒')
          : proactive ? '主动机会（冷场开话题）'
          : (first ? `${first.senderName || first.senderId}：${String(first.text || '').slice(0, 40)}` : '');

        const existing = promoteWaiting(this.sessions, waitingSessionId, chatKey, triggerEntries, triggerSummary);
        session = existing || this.sessions.create({ chatKey, trigger: triggerEntries, triggerSummary });
        session.manual = manual === true;
        session.leaseId = lease?.id || session.id;
        applyWaitingConversation(this, session, tierResult, chatKey);
        applySessionTrigger(session, tierResult, { manual, proactive, chatKey });
        this.sessions.update(session.id);
        this.activeRuns.set(chatKey, session.id);
        controller = new AbortController();
        this.controllers.set(chatKey, controller);
        runTimer = setTimeout(() => controller.abort(new Error('Run deadline exceeded')), runTimeoutMs);
        releaseTimeGuard = watchTimeWindow((error) => controller.abort(error), chatKey);
        if (existing) this.emit('session-update', session.id);
        else this.emit('session-start', {
          sessionId: session.id, chatKey, triggerSummary,
          triggerKind: session.triggerKind, triggerReason: session.triggerReason
        });
        this.emit('chat-update', chatKey);
      } catch (error) {
        // 持久化先于通知。即使会话文件或监听器报错也不能遗留租约。
        failWake(this, chatKey, { lease, session, error });
        guardWakeStep(chatKey, '收回准备中的会话', () => {
          if (!session) return abortWaiting(this, waitingSessionId, String(error?.message ?? error));
          session.error = String(error?.message ?? error);
          this.sessions.finish(session.id, 'error');
          this.emit('session-end', { sessionId: session.id, chatKey, status: 'error', error: session.error });
        });
        throw error;
      }

      let completed = false;
      try {
        controller.signal.throwIfAborted();
        const result = await runAgent(this, session, {
          kind, chatId, chatKey, triggerEntries, proactive, wakeNote, paced, seq, manual,
          nextIncomingId: lease?.nextIncomingId, contextLimit: tierResult.count, tierInfo: tierResult, conversation, signal: controller.signal
        });
        controller.signal.throwIfAborted();
        completed = true;
        commitWake(this, chatKey, session, input, result);
      } catch (error) {
        const failure = failWake(this, chatKey, { lease, session, error, signal: controller.signal, completed });
        status = finishFailedWake(this, chatKey, session, error, failure);
        if (failure.mayNotify && controller.signal.reason?.message !== 'Run cancelled') await this.#maybeSayFailureNotice(chatKey, {
          triggerEntries, sentCount: session.sent.length, proactive, manual, timeClosed: failure.timeClosed
        }).catch(() => {});
      }
      // 只有处理和持久化都成功才进入成功分支。后置工作不能再次提交或回滚消息。
      if (!status) status = finishSuccessfulWake(this, chatKey, session, input, manual);
    } finally {
      clearTimeout(runTimer);
      this.controllers.delete(chatKey);
      this.activeRuns.delete(chatKey);
      this.runningChats.delete(chatKey);
      if (lease) this.liveLeases.delete(lease.id);
      if (releaseTimeGuard) guardWakeStep(chatKey, '释放作息监听', releaseTimeGuard);
      guardWakeStep(chatKey, '更新会话列表', () => this.emit('chat-update', chatKey));
    }

    guardWakeStep(chatKey, '安排后续消息', () => this.#drainAfterWake(chatKey, session));
    if (!this.draining) maybeConsolidateMemory(this, chatKey);
    return { sessionId: session.id, status, sent: session.sent };
  }

  #drainAfterWake(chatKey, session) {
    if (this.draining || this.paused) return;
    if (pacingApplies(chatKey)) {
      ensurePacedWake(this, chatKey);
      return;
    }
    const unread = this.store.unreadCount(chatKey);
    if (unread > 0) {
      // 0 是合法配置，仍应用 200ms 的最短间隔。
      const raw = Number(getConfig().drainDelayMs);
      this.scheduleWake(chatKey, Math.max(200, Number.isFinite(raw) ? raw : 1200));
    } else if (unread === 0) {
      maybeScheduleFollowUp(this, chatKey, session);
    }
  }

  /**
   * 取群名（公开版）。复用 lookupChatName 的缓存，供 HTTP 接口给 UI 显示用。
   * 与私有版的区别：这个不会因异常抛错，拿不到就返回空串（UI 自行退回显示群号）。
   */
  async getChatName(groupId) {
    try {
      return (await lookupChatName(this, groupId)) || '';
    } catch {
      return '';
    }
  }

  startScheduledWakeTicker() {
    if (this.draining) return;
    return startScheduledWakeTicker(this);
  }

  fireDueScheduledWakes() {
    if (this.draining) return;
    return fireDueScheduledWakes(this);
  }

  scheduleInitiativeWake(chatKey, delayMs, note = '', options = {}) {
    if (this.draining) return;
    return scheduleInitiativeWake(this, chatKey, delayMs, note, options);
  }

  startReminderLoop() {
    if (this.draining) return;
    return startReminderLoop(this);
  }

  stopReminderLoop() {
    return stopReminderLoop(this);
  }

  fireDueReminders() {
    if (this.draining) return;
    return fireDueReminders(this, this.#remindersInFlight);
  }

  startProactiveLoop() {
    if (this.draining) return;
    return startProactiveLoop(this);
  }

  // ── 群友印象自动整理 ──
  // 触发条件（二者同时满足）：印象条数超过阈值，且距上次整理超过冷却时间。
  //
  // 阈值原为硬编码 8，实测用户群里 5 位成员各 1 条印象（合计 5），5 > 8 恒 false
  // → 自动整理永远不触发。改为可配置（config.memory.consolidateMinImpressions），
  // 且默认值下调，避免在"人不多、印象还没攒起来"的群里彻底失灵。
  static MEMORY_THRESHOLDS = { memberImpression: 4 };
  static MEMBER_MIN_MESSAGES = 3;         // 整理条件：该群友在聊天记录里至少出现 3 条
  static MEMBER_MIN_IMPRESSIONS = 1;      // 整理条件：至少有 1 条印象（旧数据也可整理）
  // "发现新人"：批量整理时，聊天记录里发言够多但完全没有印象的人，也纳入整理（新建印象）。
  // 否则记忆为空的群点整理会得到"没有可整理的群友"，功能对新群完全无效。
  static DISCOVER_MIN_MESSAGES = 20;      // 至少发过这么多条才值得分析
  static DISCOVER_MAX_MEMBERS = 3;        // 单次最多发现几个人（控制成本）

  /**
   * 整理群友印象 —— 唯一入口。
   * 手动按钮、自动整理、针对特定群友，三种用法都走这里，避免逻辑分叉走样。
   *
   * @param {string} chatKey  会话 key
   * @param {object} [opts]
   * @param {string[]} [opts.userIds]  只整理这些人（指定群友时用）；不传 = 按规则筛选全部
   * @param {boolean} [opts.force]     跳过冷却/门槛检查（手动触发时用）
   * @returns {Promise<{ok, note, changed, results, skipped, failed}>}
   *
   * 身份识别（"同一个人"的判定）：
   *   1) 优先用记忆里的 userId（QQ 号）匹配聊天记录 senderId；
   *   2) 匹配不到时，用备注名/记忆名反查 senderName，命中后把 QQ 号回写进记忆；
   *   3) 仍匹配不到但有名字 → 允许整理（历史遗留的"按名字存"条目不能永远排队）；
   *   4) 既无名也无号 → 跳过。
   */
  consolidateMemoryForChat(chatKey, options = {}) {
    return trackConsolidation(this, chatKey, () => withTimeScope(chatKey, async () => {
      assertTimeAllowed();
      return performConsolidation(this, chatKey, options);
    }));
  }

  stopProactiveLoop() {
    this.proactiveEpoch = (this.proactiveEpoch || 0) + 1;
    for (const timer of this.proactiveTimers.values()) clearTimeout(timer);
    this.proactiveTimers.clear();
  }

  // ── 控制接口 ───────────────────────────────────────────────────────────

  beginDrain() {
    if (this.draining) return;
    this.draining = true;
    clearInterval(this.retryTimer);
    this.retryTimer = null;
    clearPendingWakes(this, abortWaiting);
    this.stopProactiveLoop();
    // 提醒循环与自安排唤醒 ticker 也是常驻 interval，不停掉会在 abortAll 之后继续跑。
    this.stopReminderLoop();
    if (this.scheduledWakeTicker) clearInterval(this.scheduledWakeTicker);
    this.scheduledWakeTicker = null;
    for (const item of this.scheduledWakes.values()) item?.timer && clearTimeout(item.timer);
    this.scheduledWakes.clear();
  }

  beginShutdown() {
    this.beginDrain();
    if (this.aborted) return;
    this.aborted = true;
    for (const controller of [...this.controllers.values(), this.memoryAbort]) controller.abort(new Error('Run cancelled'));
  }

  setPaused(paused, reason = 'manual') {
    // Direct internal callers retain their synchronous API. The console uses
    // applyRuntimePause only after its history/config/queue checkpoint.
    if (!paused) {
      closeOpenHistoryExclusions(DATA_DIR);
      updateConfig({ runtime: { paused: false } });
      this.applyRuntimePause(false);
      return;
    }
    try {
      updateConfig({ runtime: { paused: true } });
    } finally {
      this.applyRuntimePause(true, reason);
    }
  }

  cancelPendingRuns() {
    clearPendingWakes(this, discardWaiting);
    for (const controller of this.controllers.values()) controller.abort(new Error('Run cancelled'));
  }

  applyRuntimePause(paused, reason = 'manual') {
    this.paused = !!paused;
    if (this.paused) this.cancelPendingRuns();
    this.pauseReason = this.paused ? reason : null;
    this.emit('status', { paused: this.paused, pauseReason: this.pauseReason });
  }

  async abortAll() {
    const transports = [...this.controllers.values(), this.memoryAbort]
      .flatMap(controller => pendingModelTransports(controller.signal));
    this.beginShutdown();
    await Promise.allSettled([...this.runTasks, settleWithDeadline(transports, 1500)]);
  }

  statusSummary() {
    const cfg = getConfig();
    return {
      paused: this.paused,
      mode: cfg.runtime?.mode || 'observe',
      pauseReason: this.pauseReason ?? null,
      running: [...this.runningChats],
      activeSessions: [...this.activeRuns.entries()].map(([chatKey, sessionId]) => ({ chatKey, sessionId })),
      consolidating: [...this.consolidating],
      onebotConnected: this.onebot.connected,
      model: cfg.api.model,
      maxConcurrentRuns: cfg.maxConcurrentRuns
    };
  }
}
