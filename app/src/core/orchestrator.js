import { withDecisionTrace, traceDecision } from './decision-trace.js';
import path from 'node:path';
import { isRetryableError } from '../llm/llm.js';
import { isAcpAccessStop } from '../maibot/acp-access.js';
import { resolveDirectDelayWithImageGrace } from '../llm/midrun-inbox.js';
import { resolveContextTier } from '../llm/prompt.js';
import { resolvePersona } from '../personas.js';
import { buildToolDefs } from '../tools/tools.js';
import { canRun } from './access.js';
import { purgeBlockedPending } from './blocklist.js';
import { budgetStatus } from './budget.js';
import {
  DATA_DIR, conversationConfigForChat, friendProposalEnabled, getConfig, storeConfigForChat, updateConfig
} from './config.js';
import { buildDecisionSnapshot, createDecisionLog } from './decision-explanation.js';
import { mentionsOrPokesBot } from './directed-at-bot.js';
import { closeOpenHistoryExclusions } from './history-exclusions.js';
import { newTraceId, withTrace } from './logger.js';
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
import { cappedByTokenSaver, tokenSaverCapsOf } from './token-saver.js';
import { commitConversationThread, commitSessionHandoff } from './turn-commit.js';
import {
  applySessionTrigger, applyWaitingConversation, budgetWouldDrop, chatRuntimeDecision, ensurePacedWake,
  markBatchRead, pacingApplies, predictTier, unreadScanLimit
} from './turn-decision.js';
import { lookupChatName, runAgent } from './turn-executor.js';
import { log, randomWakeDelay } from './turn-policy.js';
import { createEventBus, todayKey } from './util.js';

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
    this.wakeTimers = new Map();       // chatKey -> timer
    this.pendingWake = new Set();      // 防抖中等待聚批的 chatKey
    this.directPending = new Set();    // 这批等待来自 @/私聊/引用：普通消息不能把它延长回 8-12 秒
    this.lastDecisions = createDecisionLog({ file: path.join(DATA_DIR, 'decision-log.json') });
    this.pendingSessions = new Map();  // chatKey -> waiting sessionId（防抖期可见的“等待中”会话）
    this.firstPendingAt = new Map();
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
    // 预判时掷出的随机骰子：{ chatKey -> { roll, at } }。
    // 概率档下"要不要回"是随机的，预判（建等待会话）与实跑（真跑）必须用同一次，
    // 否则界面会自相矛盾（2026-09-22 审查发现）。
    this.pendingRolls = new Map();
    this.paused = getConfig().runtime?.paused === true;
    this.pauseReason = null;
    this.proactiveTimers = new Map();   // scope(group/private) -> timer：两个范围各自排程
    this.proactiveEpoch = 0;            // 重启循环时 +1：旧 tick 不能再排新 timer
    this.proactiveSuppressions = new Set();
    // 模型自己安排的「稍后主动发言」：chatKey -> { at, note, timer }
    this.scheduledWakes = new Map();
    this.scheduledWakeTicker = null;
    this.aborted = false;
  }

  setProactiveSuppressed(reason, suppressed) {
    const key = String(reason || 'background-task');
    if (suppressed) this.proactiveSuppressions.add(key);
    else this.proactiveSuppressions.delete(key);
  }

  enforceChatControl(chatKey) {
    const decision = chatRuntimeDecision(this, chatKey);
    if (decision.allowed) return decision;
    clearTimeout(this.wakeTimers.get(chatKey));
    this.wakeTimers.delete(chatKey);
    this.pendingWake.delete(chatKey);
    this.directPending.delete(chatKey);
    this.firstPendingAt.delete(chatKey);
    const waiting = this.pendingSessions.get(chatKey);
    if (waiting) this.#discardWaiting(waiting);
    this.pendingSessions.delete(chatKey);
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
      clearTimeout(this.wakeTimers.get(chatKey));
      this.wakeTimers.delete(chatKey);
      this.pendingWake.delete(chatKey);
      this.directPending.delete(chatKey);
      this.firstPendingAt.delete(chatKey);
      const waiting = this.pendingSessions.get(chatKey);
      if (waiting) this.#discardWaiting(waiting);
      this.pendingSessions.delete(chatKey);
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
        if (this.paused || this.aborted) return;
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
          if (!canRun(key) || this.runningChats.has(key) || this.pendingWake.has(key)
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
    if (this.paused || this.aborted || !canRun(chatKey)) return;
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

  scheduleWake(chatKey, delay = null, { direct = false, skipWaitingSession = false } = {}) {
    if (this.paused || this.aborted || !canRun(chatKey)) return;
    if (!chatRuntimeDecision(this, chatKey).allowed) return;
    const now = Date.now();
    // 已经排了直接互动的短聚批：后面的普通消息不能把它顶回 8-12 秒随机窗口。
    if (this.pendingWake.has(chatKey) && !direct && this.directPending.has(chatKey)) return;
    if (!this.firstPendingAt.has(chatKey)) this.firstPendingAt.set(chatKey, now);
    if (direct) this.directPending.add(chatKey);
    const hardLimit = Math.min(20000, Math.max(100, Number(getConfig().maxBatchWaitMs) || 20000));
    const desired = delay ?? randomWakeDelay(getConfig(), this.random);
    const ms = Math.max(0, Math.min(desired, this.firstPendingAt.get(chatKey) + hardLimit - now));
    if (this.pendingWake.has(chatKey)) clearTimeout(this.wakeTimers.get(chatKey));
    this.pendingWake.add(chatKey);

    // 等待窗口 > 0：在会话页立刻创建“等待中”会话，并随新消息重置倒计时
    //
    // ⚠️ 先预判再创建：档位非 4 时，若这批消息确定不会响应，
    //    就**不创建**"等待中"会话 —— 否则用户会在会话页看到一堆
    //    等半天最后变成"中止"的条目，既干扰又让人以为出了错。
    //    窗口结束前若来了新消息且命中，届时再创建（见下面 pendingSessions 分支）。
    // 因全局并发已满而 3 秒后重试时不建等待会话：preflight 每次都会把它丢弃再
    // 重排，等于每个被阻塞的会话每 3 秒创建+落盘+删除一次（2026-11-04 复核 P2）。
    if (ms > 0 && !skipWaitingSession && !this.runningChats.has(chatKey)) {
      // 概率档下"要不要回"是随机的：预判与实跑必须是同一次掷骰，
      // 否则会出现"会话页显示等待中、随后又干净消失"或者反过来的自相矛盾
      // （2026-09-22 审查发现）。这里掷一次存起来，wake 时取走。
      const roll = this.random() * 100;
      this.pendingRolls.set(chatKey, { roll, at: Date.now() });
      // 这一段里有 store 读（#predictTier 的档位判定、#applyWaitingConversation 的写回）：
      // 中间抛出去就会留下上面 #abortSchedule 注释里那两笔烂账，所以整体兜住（2026-10-08 审查）。
      try {
      const predicted = predictTier(this, chatKey, { roll });
      if (predicted.shouldRespond === false) {
        // 不响应：把已存在的等待会话撤掉（例如刚被艾特、随后判定又不成立的情况）
        const stale = this.pendingSessions.get(chatKey);
        if (stale) {
          this.#discardWaiting(stale);   // 干净消失，不留"中止"
          this.pendingSessions.delete(chatKey);
        }
        this.emit('chat-update', chatKey);
        // 定时器仍然保留：窗口内可能来新消息，届时重新预判
      } else {
      const unread = this.store.peekUnread(chatKey, 3);
      const first = unread[0];
      const summary = first ? `${first.senderName || first.senderId}：${String(first.text || '').slice(0, 40)}` : '等待新消息聚批';
      const waitUntil = Date.now() + ms;
      const existing = this.pendingSessions.get(chatKey);
      if (existing) {
        const s = this.sessions.current.get(existing);
        if (s && s.status === 'waiting') {
          s.waitUntil = waitUntil;
          s.triggerSummary = summary;
          s.trigger = unread;
          s.triggerText = unread.map((m) => `${m.senderName || m.senderId}: ${String(m.text || '').slice(0, 80)}`).join(' | ').slice(0, 500);
          applyWaitingConversation(this, s, predicted, chatKey);
          this.sessions.update(s.id);
          this.emit('session-update', s.id);
        } else {
          this.pendingSessions.delete(chatKey);
        }
      }
      if (!this.pendingSessions.has(chatKey)) {
        const session = this.sessions.create({
          chatKey,
          trigger: unread,
          triggerSummary: summary,
          status: 'waiting',
          waitUntil
        });
        applyWaitingConversation(this, session, predicted, chatKey);
        this.sessions.update(session.id);
        this.pendingSessions.set(chatKey, session.id);
        this.emit('session-start', { sessionId: session.id, chatKey, status: 'waiting', triggerSummary: summary });
      }
      this.emit('chat-update', chatKey);
      }
      } catch (error) {
        // 预测/创建"等待中"会话途中失败：把排程痕迹与会话一起收掉，别留下半成品。
        // 收完必须返回 —— 否则下面照常安装定时器，把刚收掉的排程原样装回去（2026-10-10 审查 A3）。
        this.#abortSchedule(chatKey, error);
        return;
      }
    }

    const timer = setTimeout(() => {
      this.pendingWake.delete(chatKey);
      this.directPending.delete(chatKey);
      this.wakeTimers.delete(chatKey);
      const queuedAt = this.firstPendingAt.get(chatKey);
      this.firstPendingAt.delete(chatKey);
      const waitingId = this.pendingSessions.get(chatKey);
      this.pendingSessions.delete(chatKey);
      if (this.paused || this.aborted || this.runningChats.has(chatKey)) {
        if (waitingId) this.#finishWaiting(waitingId, 'aborted');
        return;
      }
      const task = this.wake(chatKey, { waitingSessionId: waitingId ?? null, queuedAt })
        .catch((error) => log.error(`[orchestrator] wake ${chatKey} 出错:`, error))
        .finally(() => this.runTasks.delete(task));
      this.runTasks.add(task);
    }, ms);
    this.wakeTimers.set(chatKey, timer);
    return true;
  }

  /**
   * 丢弃一个"等待中"会话：让它从会话页**干净消失**，而不是变成"中止"。
   *
   * 用于档位判定"这次不响应"的场景 —— 用户看到的应该是"什么都没发生"，
   * 而不是一条等了半天最后标着"中止"的条目（那会让人以为机器人坏了）。
   * 只有真正运行过（消耗了 token）的会话才走 #finishWaiting 留痕。
   */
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
    if (this.aborted || proactive || manual || timeClosed || sentCount > 0) return;
    const cfg = getConfig().failureNotice || {};
    if (cfg.enabled === false) return;
    const direct = chatKey.startsWith('private:')
      || (triggerEntries || []).some((m) => mentionsOrPokesBot(m, this.onebot.selfId));
    if (!direct) return;
    const cooldownMs = Math.max(60000, (Number(cfg.cooldownMinutes) || 8) * 60000);
    const now = Date.now();
    if (now - Number(this.#failureNoticeAt.get(chatKey) || 0) < cooldownMs) return;
    this.#failureNoticeAt.set(chatKey, now);
    if (this.#failureNoticeAt.size > 500) {
      for (const [key, at] of this.#failureNoticeAt) {
        if (now - Number(at) > cooldownMs) this.#failureNoticeAt.delete(key);
      }
    }
    /* persona-failure-notice-v1 */
    const customPool = Array.isArray(cfg.messages) ? cfg.messages.map((x) => String(x || '').trim()).filter(Boolean) : [];
    const noticeLine = customPool.length ? customPool[now % customPool.length] : '卡了一下，等下再说';
    try { await this.sender.sendTextBatch(chatKey, [noticeLine], { persona: true }); }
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

  #discardWaiting(sessionId) {
    if (!sessionId) return;
    const s = this.sessions.current.get(sessionId);
    this.sessions.discard(sessionId);
    this.emit('session-end', {
      sessionId,
      chatKey: s?.chatKey || '',
      status: 'discarded',
      discarded: true
    });
  }

  #finishWaiting(sessionId, status, error = '') {
    if (!sessionId) return;
    const s = this.sessions.current.get(sessionId);
    if (!s || s.status !== 'waiting') return;
    if (error) s.error = error;
    this.sessions.finish(sessionId, status);
    this.emit('session-end', { sessionId, chatKey: s.chatKey, status, error: s.error || null });
  }

  /** 兼容旧调用方的布尔接口。 */
  forceWake(chatKey) {
    return this.requestManualWake(chatKey).ok;
  }

  /** 手动触发一次处理，并返回供控制台展示的明确结果。 */
  requestManualWake(chatKey, { wakeNote = '' } = {}) {
    if (this.aborted) return { ok: false, reason: 'Agent 正在停止' };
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

    // 如果自动防抖已经建了 waiting Session，手动唤醒应复用它并立刻开始，
    // 否则旧定时器稍后还会再跑一次，造成重复 Session。
    clearTimeout(this.wakeTimers.get(chatKey));
    this.wakeTimers.delete(chatKey);
    this.pendingWake.delete(chatKey);
    this.directPending.delete(chatKey);
    this.firstPendingAt.delete(chatKey);
    const waitingSessionId = this.pendingSessions.get(chatKey) || null;
    this.pendingSessions.delete(chatKey);
    const mode = this.store.unreadCount(chatKey) > 0 ? 'unread' : 'context';
    this.wake(chatKey, { manual: true, waitingSessionId, wakeNote }).catch((error) =>
      log.error(`[orchestrator] manual wake ${chatKey} 出错:`, error));
    return { ok: true, mode };
  }

  // ── 核心循环 ───────────────────────────────────────────────────────────

  wake(chatKey, options = {}) {
    // #6：每次运行一个 trace id —— 运行期日志自动带 [id] 前缀，/api/status 的 lastTraceId
    // 记录"最近一次运行"（拿它去 journalctl / 日志文件捞整条链路）
    const task = withTrace(newTraceId(), () => withTimeScope(chatKey, () => withDecisionTrace(options.queuedAt, () => this.#wake(chatKey, options))));
    this.runTasks.add(task);
    task.then(() => this.runTasks.delete(task), () => this.runTasks.delete(task));
    return task;
  }

  /**
   * #wake 的前置判定：能不能跑、要不要现在跑。返回 false ＝ 这一轮不跑（该收的会话已收掉）。
   *
   * 为什么单独成一个方法：这一段里有 **store 读写**（canRun 读配置、#chatRuntimeDecision 会
   * getChatMeta 并把过期线程写回）。任何一步抛出都会让 waiting 会话永远停在"等待中" —— 调用方
   * 已经把它从 pendingSessions 摘掉了，控制台清不掉、abortAll 也够不到它，直到重启。
   * 与 2026-10-06（add 之后）、2026-10-07（claimUnread 之后）修的两处是同一类窗口，
   * 这次把 add 之前的这一段也圈进来（2026-10-08 审查）。
   */
  #wakePreflight(chatKey, waitingSessionId) {
    if (!canRun(chatKey)) { if (waitingSessionId) this.#discardWaiting(waitingSessionId); return false; }
    if (!chatRuntimeDecision(this, chatKey).allowed) {
      if (waitingSessionId) this.#discardWaiting(waitingSessionId);
      return false;
    }
    if (this.aborted) { if (waitingSessionId) this.#finishWaiting(waitingSessionId, 'aborted'); return false; }
    if (this.paused) { if (waitingSessionId) this.#finishWaiting(waitingSessionId, 'aborted'); return false; }
    if (this.runningChats.has(chatKey)) return false;

    // 模型未设置：不产生报错会话，消息保留为未读；设置模型后（下一条消息或手动唤醒）自动补处理
    if (!String(getConfig().api.model || '').trim()) {
      if (waitingSessionId) this.#finishWaiting(waitingSessionId, 'aborted', '模型未设置');
      return false;
    }

    // 全局并发限制：满了就稍后重试
    if (this.runningChats.size >= Math.max(1, Number(getConfig().maxConcurrentRuns) || 2)) {
      if (waitingSessionId) this.#discardWaiting(waitingSessionId);
      this.scheduleWake(chatKey, 3000, { skipWaitingSession: true });
      return false;
    }
    return true;
  }

  /**
   * 排程/唤醒中途出错时把这一次的痕迹清干净。不清的话有两笔烂账：
   *   · pendingWake 会永久占着这个会话 —— 恢复循环 `pendingWake.has(key)` 直接 continue，
   *     这个群从此不会被自动唤醒（只有新消息能救回来）；
   *   · 刚刚 create 出来的"等待中"会话不在 pendingSessions 里，谁也收不掉。
   */
  #abortSchedule(chatKey, error) {
    log.error(`[orchestrator] 排程失败（${chatKey}）：`, error);
    this.pendingWake.delete(chatKey);
    this.directPending.delete(chatKey);
    const timer = this.wakeTimers.get(chatKey);
    if (timer) { clearTimeout(timer); this.wakeTimers.delete(chatKey); }
    this.firstPendingAt.delete(chatKey);
    this.pendingRolls.delete(chatKey);
    const waitingId = this.pendingSessions.get(chatKey);
    this.pendingSessions.delete(chatKey);
    if (waitingId) this.#finishWaiting(waitingId, 'aborted', '排程失败');
  }

  async #wake(chatKey, { proactive = false, manual = false, waitingSessionId = null, wakeNote = '', paced = false } = {}) {
    try {
      if (!this.#wakePreflight(chatKey, waitingSessionId)) return;
    } catch (error) {
      log.error(`[orchestrator] 唤醒前置判定失败（${chatKey}）：`, error);
      if (waitingSessionId) this.#finishWaiting(waitingSessionId, 'aborted', '前置判定失败');
      return;
    }

    // 未命中时只确认本次判定的快照；运行批次在模型处理成功后确认。
    const cfgNow = getConfig();
    // 2026-10-07 复审 P2：这段前置区（配置读取、预算判定、未读扫描、档位解析、claimUnread
    // 的 sqlite 读写）任何一步抛出，都会让 waiting 会话永远停在 waiting —— 调用方已把它从
    // pendingSessions 摘掉，控制台"等待中"清不掉、abortAll 也够不到它，直到重启。
    // 与 10-06 修的"add 之后准备段"是同一类窗口，范围补齐 add 之前。
    let conversation = null;
    let pendingEntries = [];
    let claimFromId = 0;   // degrade：@ 在扫描窗之外时，从这条开始领取
    let tierResult = null;
    let runTimeoutMs = 0;
    let lease = null;
    let triggerEntries = [];
    try {
    conversation = conversationConfigForChat(chatKey);
    // ── 每日预算拦截（改进方案 #8/J.3）──
    // block：本次运行不进行（active 模式下同一天同一会话只回一句固定文案）；degrade：只回应 @ ——
    // 群聊里非 @ 触发直接跳过、消息保留未读（等被 @ 或明天）。两者都只影响**新**运行，
    // 不打断进行中的会话；私聊、手动唤醒与主动唤醒不受 degrade 限制。
    // ⚠️ 这一段必须在 `if (!proactive)` **之外**：原来整段被塞在里面，于是"停止"策略下
    // 冷场开话题、模型自安排唤醒这些 proactive 唤醒照常整轮跑模型、照常花钱 ——
    // 管理员设 block 的意思就是"今天别再花钱"（2026-10-03 全量审查）。
    const budget = budgetStatus(getConfig(), this.sessions?.todayUsage?.(todayKey()) || {});
    // ⚠️ **自主节奏唤醒（paced）不是人工**：#ensurePacedWake 用 manual:true 派发它，是为了绕开
    // 唤醒侧的闸门（wakeBlockedNow / proactive 判定），但它**照样要花钱**。预算闸门若也按
    // `!manual` 判，开了 pacing 的实例在 onExceed=block 之后照样每轮整跑模型，管理员设的
    // 「今天别再花钱」形同虚设（2026-10-04 全面复审 P2 实测：block 与 degrade 下均有 12 次
    // 模型调用）。真正人工触发的（控制台点一下）才豁免。
    const budgetExempt = manual && !paced;
    if (budget.enabled && budget.exceeded) {
      if (budget.notify) this.#maybeNotifyBudgetExceeded(budget);
      if (budget.onExceed === 'block' && !budgetExempt) {
        const activeMode = String(getConfig().runtime?.mode || 'active') !== 'observe';
        // 只在"有新消息"这一路回话：主动/自主节奏唤醒没有人在等，插一句只会变成刷屏。
        if (activeMode && !proactive && !paced) await this.#maybeSayBudgetExhausted(chatKey);
        if (waitingSessionId) this.#finishWaiting(waitingSessionId, 'aborted', '本轮额度已用完');
        return;
      }
    }
    if (!proactive) {
      purgeBlockedPending(this.store, chatKey);   // 屏蔽名单动态：先收口屏蔽前入队、未领取的消息
      // peekUnread 只看不取；limit 与 claimUnread 的 batchLimit 同窗口（见 #unreadScanLimit）。
      pendingEntries = this.store.peekUnread(chatKey, unreadScanLimit()) || [];
      // 取用预判时那颗骰子（超过 2 分钟就当过期，避免串到后面的批次）
      const pendingRoll = this.pendingRolls.get(chatKey);
      this.pendingRolls.delete(chatKey);
      const roll = pendingRoll && Date.now() - pendingRoll.at < 120000 ? pendingRoll.roll : undefined;
      // degrade 只拦"新消息触发"的这一路（主动唤醒不在这个分支里，上面的 block 已经先判过了）
      if (budget.enabled && budget.exceeded && budget.onExceed === 'degrade' && !budgetExempt
        && String(chatKey).startsWith('group:')) {
        // 闸门要扫**整段未读**：degrade 下不 ack 任何消息，积压破扫描窗后最旧的一批里
        // 可能永远没有 @，新 @ 排在队尾 —— 只看 peekUnread 的窗口会让该群当天彻底失联。
        const mentionMatcher = { test: (entry) => mentionsOrPokesBot(entry, this.onebot.selfId) };
        const inWindow = pendingEntries.some((entry) => mentionsOrPokesBot(entry, this.onebot.selfId));
        const hit = typeof this.store.findPending === 'function'
          ? this.store.findPending(chatKey, mentionMatcher)
          : (inWindow ? { id: 0 } : null);
        if (!hit && !inWindow) {
          if (waitingSessionId) this.#discardWaiting(waitingSessionId);
          return;   // 保留未读：被 @ 时（或跨日重置后）自然会再进这里
        }
        // @ 不在这一批里：从 @ 那条开始领。否则闸门判"有 @"、实际领到的却是更早的
        // 一批普通消息 —— degrade 的"只回 @"变成连续空跑模型，还把普通消息当回复对象。
        if (hit && !inWindow) claimFromId = hit.id;
      }

      const predicted = predictTier(this, chatKey, roll === undefined ? {} : { roll });
      // degrade 下队尾命中的 @ 必回：档位是基于"最旧一批"预测的，不该把一个明确的 @ 判成不响应。
      if (claimFromId > 0) predicted.shouldRespond = true;
      const manualContextCount = cappedByTokenSaver(Math.min(500, Math.max(
        1,
        Number(conversation.mode === 'lifecycle'
          ? conversation.lifecycleContextCount
          : conversation.mode === 'threaded'
            ? conversation.continuationContextCount
            : storeConfigForChat(chatKey).allCount) || 100
      )), tokenSaverCapsOf(getConfig())?.allCount);
      if (pendingEntries.length === 0) {
        if (!manual) {
          if (waitingSessionId) this.#finishWaiting(waitingSessionId, 'aborted');
          return; // 自动唤醒没有未读时不空跑
        }
        // 控制台主动唤醒即使没有未读，也应基于最近存档运行一次。
        proactive = true;
        tierResult = {
          ...predicted,
          tier: 4,
          count: manualContextCount,
          shouldRespond: true,
          reason: paced ? '自主节奏唤醒' : '控制台主动唤醒'
        };
      }

      // 复用 scheduleWake 那一份判定逻辑，避免两处各写一套、日后漂移
      const tierResult0 = predicted;
      tierResult ||= manual
        ? {
            ...tierResult0,
            tier: 4,
            count: manualContextCount,
            shouldRespond: true,
            reason: paced ? '自主节奏唤醒' : '控制台主动唤醒'
          }
        : tierResult0;

      if (!manual && tierResult0.shouldRespond === false) {
        // 不响应：沉入历史（已读），不产生会话、不消耗 token。
        // 防抖窗口内后续到达的消息同样是"未读"状态，会在下一次唤醒时
        // 被一起判定 —— 若期间有人艾特机器人，它们会作为已读上下文带上。
        const marked = this.store.markRead(chatKey, pendingEntries.map((m) => m.id));
        if (marked) this.getHeartFlow?.()?.observeSkippedBatch?.(chatKey, { entries: pendingEntries, selfId: this.onebot.selfId });
        // 关键：让等待会话**干净消失**，而不是标成"中止"留在列表里
        if (waitingSessionId) this.#discardWaiting(waitingSessionId);
        const decision = buildDecisionSnapshot({ chatKey, tierResult: tierResult0, pendingEntries, cfg: cfgNow, budget, selfId: this.onebot.selfId, conversationMode: conversation?.mode, outcome: 'skipped', roll });
        this.lastDecisions.set(chatKey, decision);
        this.emit('chat-update', chatKey);
        if (marked) {
          log.info(`[orchestrator] ${chatKey} ${marked} 条未命中触发条件（概率 ${decision.percent}%，${decision.reason}），已标记已读、不响应`);
        }
        if (this.store.unreadCount(chatKey) > 0) this.scheduleWake(chatKey);
        return;
      }
    }

    runTimeoutMs = Math.min(240000, Math.max(1000, Number(cfgNow.api.runTimeoutMs) || 180000));
    lease = proactive ? null : this.store.claimUnread(chatKey, {
      limit: cfgNow.store.batchLimit, maxChars: cfgNow.store.batchMaxChars, leaseMs: runTimeoutMs + 60000,
      fromId: claimFromId
    });
    triggerEntries = lease?.messages || [];
    if (!proactive && triggerEntries.length === 0) {
      if (waitingSessionId) this.#finishWaiting(waitingSessionId, 'aborted');
      return; // 没有未读就不空跑
    }
    if (proactive && !tierResult) {
      // 主动开口（冷场开话题 / 自我安排的唤醒）没有触发消息，**不能**走随机档：
      // 概率 0 时 resolveContextTier 会给 count=0，提示词就变成"暂无历史记录，这是你第一次
      // 参与这个会话"（2026-09-22 审查发现）。主动开口一律带全量上下文。
      tierResult = {
        tier: 4,
        count: cappedByTokenSaver(Math.min(500, Math.max(
          1,
          Number(conversation.mode === 'lifecycle'
            ? conversation.lifecycleContextCount
            : conversation.mode === 'threaded'
              ? conversation.continuationContextCount
              : storeConfigForChat(chatKey).allCount) || 100
        )), tokenSaverCapsOf(getConfig())?.allCount),
        shouldRespond: true,
        reason: '主动机会'
      };
    }

    // ── 档位：响应时带多少条已读历史 ──
    // 在唤醒时算一次并固定下来（尤其是随机档的骰子结果），
    // 否则后续每次渲染提示词都会重新掷，会话记录与提示词会对不上。
    if (!tierResult) {
      const baseChatStore = storeConfigForChat(chatKey);
      const hfEval = triggerEntries.length > 0
        ? this.getHeartFlow?.()?.evaluateProbability?.(chatKey, { baseProbability: baseChatStore.randomPercent, entries: triggerEntries, selfId: cfgNow.onebot?.selfId || this.onebot.selfId || '' })
        : null;
      const effectiveChatStore = hfEval?.enabled
        ? { ...baseChatStore, randomPercent: hfEval.probability }
        : baseChatStore;
      tierResult = resolveContextTier({
        triggerEntries,
        selfNickname: resolvePersona(cfgNow, chatKey).selfNickname || this.onebot.selfNickname || '',
        botName: resolvePersona(cfgNow, chatKey).botName || '',
        selfId: cfgNow.onebot?.selfId || this.onebot.selfId || '',
        cfg: effectiveChatStore,
        conversationMode: conversation.mode
      });
    }
    // MaiSaka 心流：每个被认领的批次都要喂进去（以前这段写在上面 !tierResult 分支里，那里走不到）。
    if (!proactive && triggerEntries.length > 0) {
      this.getHeartFlow?.()?.observeIncoming?.(chatKey, {
        entries: triggerEntries,
        directCall: tierResult.tier === 1,
        keywordHit: tierResult.tier === 2
      });
    }
    } catch (error) {
      // 前置区答案：会话落终态（否则永远等待中），原样上抛让调用方照旧记日志/告警。
      if (waitingSessionId) this.#finishWaiting(waitingSessionId, 'aborted', String(error?.message ?? error));
      throw error;
    }

    traceDecision();
    this.runningChats.add(chatKey);
    // 租约在这里登记为「在跑」：再往后的任何出口（准备段抛错、主 try 的 finally）都会注销它。
    // 登记点放在 claimUnread 之后是安全的 —— 租约 `expires_at` 至少还有 runTimeoutMs+60s，
    // 而 recoverExpired 只回收 `expires_at <= now` 的行，这段间隔不可能被扫到。
    if (lease?.id) this.liveLeases.add(lease.id);
    // 2026-10-06 复审 P2：add 与主 try 之间原本是一大段无保护的同步准备 —— sqlite 读线程
    // （#applyWaitingConversation → getConversationThread 里还有 BEGIN IMMEDIATE）、会话落盘、
    // emit 监听器都可能抛（磁盘满/库损坏/监听器异常）。一旦抛出，主 try 的 finally 不会执行，
    // runningChats 就永远不清：该会话此后被 onIncoming、恢复循环、手动唤醒、主动候选全部绕开，
    // 静默卡死到重启。准备段单独兜底：清掉已挂上的控制器/定时器/租约，会话落终态后原样上抛。
    const [kind, chatId] = String(chatKey).split(':');
    let controller = null;
    let runTimer = null;
    let releaseTimeGuard = null;
    let seq = 0;
    let session = waitingSessionId ? this.sessions.get(waitingSessionId) : null;
    let createdSession = false;
    try {
      seq = (this.runSeq.get(chatKey) || 0) + 1;
      this.runSeq.set(chatKey, seq);

      // 触发摘要
      const first = triggerEntries[0];
      const triggerSummary = manual
        ? (paced ? '到点唤醒' : '控制台主动唤醒')
        : proactive
        ? '主动机会（冷场开话题）'
        : (first ? `${first.senderName || first.senderId}：${String(first.text || '').slice(0, 40)}` : '');

      // 把“等待中”会话原地转成运行中；没有等待会话（主动/手动唤醒）才新建
      if (session && session.status === 'waiting') {
        this.sessions.current.get(waitingSessionId).status = 'running';
        this.sessions.current.get(waitingSessionId).waitUntil = null;
        this.sessions.current.get(waitingSessionId).trigger = triggerEntries;
        this.sessions.current.get(waitingSessionId).triggerSummary = triggerSummary;
        this.sessions.current.get(waitingSessionId).triggerText = triggerEntries.map((m) => `${m.senderName || m.senderId}: ${String(m.text || '').slice(0, 80)}`).join(' | ').slice(0, 500);
        session = this.sessions.current.get(waitingSessionId);
      } else {
        session = this.sessions.create({ chatKey, trigger: triggerEntries, triggerSummary });
        createdSession = true;
      }
      // 手动唤醒可绕过自动分享额度（用户自己点的）；工具侧据此判断。
      session.manual = manual === true;
      applyWaitingConversation(this, session, tierResult, chatKey);
      applySessionTrigger(session, tierResult, { manual, proactive, chatKey });
      this.sessions.update(session.id);
      if (createdSession) {
        this.emit('session-start', {
          sessionId: session.id,
          chatKey,
          triggerSummary,
          triggerKind: session.triggerKind,
          triggerReason: session.triggerReason
        });
      } else {
        this.emit('session-update', session.id);
      }
      this.activeRuns.set(chatKey, session.id);
      session.leaseId = lease?.id || session.id;
      controller = new AbortController();
      this.controllers.set(chatKey, controller);
      runTimer = setTimeout(() => controller.abort(new Error('Run deadline exceeded')), runTimeoutMs);
      releaseTimeGuard = watchTimeWindow((error) => controller.abort(error), chatKey);
      this.emit('chat-update', chatKey);
    } catch (setupError) {
      if (runTimer !== null) clearTimeout(runTimer);
      releaseTimeGuard?.();
      if (controller) this.controllers.delete(chatKey);
      this.activeRuns.delete(chatKey);
      this.runningChats.delete(chatKey);
      if (lease?.id) this.liveLeases.delete(lease.id);
      try {
        if (session && session.status === 'running') this.sessions.finish(session.id, 'error');
        if (lease) {
          const setupTimeClosed = setupError?.code === 'TIME_CONTROL_INACTIVE' || !isTimeActive(chatKey);
          if (setupTimeClosed && !this.store.hasEffects(lease.id)) this.store.ackLease(lease.id);
          else this.store.failLease(lease.id, setupError, { retryable: !setupTimeClosed && isRetryableError(setupError) });
        }
      } catch (cleanupError) {
        log.warn(`[orchestrator] ${chatKey} 唤醒准备段中断后的清理失败：${cleanupError?.message ?? cleanupError}`);
      }
      throw setupError;
    }

    try {
      const runResult = await runAgent(this, session, { kind, chatId, chatKey, triggerEntries, proactive, wakeNote, paced, seq,
        manual, contextLimit: tierResult.count, tierInfo: tierResult, conversation, signal: controller.signal });
      controller.signal.throwIfAborted();
      if (conversation.mode === 'lifecycle') {
        // 回复已经发出去了：收尾写库失败（SQLITE_BUSY/磁盘满）不能把整批打成 held ——
        // 那会让该会话的后续唤醒全被 held 闸门挡住，而实际上用户已经收到回复。
        // 与 threaded 分支同一口径：只记录，不影响本轮的 ack。
        try {
          const handoff = commitSessionHandoff(this, session, { chatKey, triggerEntries });
          commitConversationThread(this, session, {
            chatKey, triggerEntries, handoff, conversation, runResult,
            leaseId: lease?.id || '', runId: session.leaseId
          });
        } catch (error) {
          session.threadError = String(error?.message ?? error);
          log.warn(`[lifecycle] ${chatKey} 收尾写库失败:`, session.threadError);
          // 失败的事务会把 ack 一起回滚；不补 ack 的话租约到期后 recoverExpired 看到
          // outbox 的 sent 行会把整批打成 held，整个会话从此不再回话。回复已经发出去了，
          // 这里 best-effort 收口（失败只记日志）。
          try {
            if (lease?.id) this.store.ackLease(lease.id);
            else this.store.completeRun(session.leaseId);
          } catch (ackError) {
            log.warn(`[lifecycle] ${chatKey} 收尾失败后补 ack 也失败:`, ackError?.message ?? ackError);
          }
        }
      } else {
        if (lease) this.store.ackLease(lease.id);
        else this.store.completeRun(session.leaseId);
        const handoff = commitSessionHandoff(this, session, { chatKey, triggerEntries });
        commitConversationThread(this, session, {
          chatKey, triggerEntries, handoff, conversation, runResult
        });
      }
      if (session.sent?.length > 0) this.getHeartFlow?.()?.observeBotReply?.(chatKey);   // lifecycle / threaded 两条路都记
      this.getHeartFlow?.()?.observeRunCompleted?.(chatKey, { usage: session.usage, replied: session.sent?.length > 0, proactive });
      this.lastDecisions.set(chatKey, buildDecisionSnapshot({ chatKey, tierResult: tierResult || {}, pendingEntries, cfg: cfgNow, budget: budgetStatus(getConfig(), this.sessions?.todayUsage?.(todayKey()) || {}), selfId: this.onebot.selfId, conversationMode: conversation?.mode, outcome: session.sent?.length ? 'replied' : session.visibleReply === true ? 'interaction' : 'noreply' }));
      // 已读回执（platform.readReceipts，默认关）：这批处理完就在 QQ 里标已读，
      // 各端未读数不再堆积；默认关是因为它会改变"你自己打开机器人 QQ 时的未读观感"。
      if (getConfig().platform?.readReceipts === true) markBatchRead(this, chatKey, triggerEntries);
      const status = session.sent.length > 0 ? 'done' : 'noreply';
      this.sessions.finish(session.id, status);
      // 写入走异步缓冲；总结、Embedding 或记忆服务失败绝不能拖慢/打断当前聊天回合。
      this.livingMemory?.captureTurn?.({
        chatKey,
        sessionId: session.id,
        triggerEntries,
        sent: session.sent
      });
      this.emit('session-end', { sessionId: session.id, chatKey, status,
        sent: session.sent.length, finishReason: session.finishReason, usage: session.usage });
      // 主动好友候选已整体退役（Issue #10，见 docs/KNOWN-ISSUES.md）：
      // 不再把成功回合喂给身份试点的提案管线，否则每个回合都会白烧一次模型评估、
      // 建出永远不会被派发的提案、还给管理员发一条"回复同意好友"的死信。
      if (!manual && !proactive && triggerEntries.length > 0 && friendProposalEnabled()) {
        const identityPilot = this.getIdentityPilot();
        identityPilot?.handleSuccessfulTurn?.({
          chatKey,
          triggerEntries,
          parentSessionId: session.id,
          triggerReason: tierResult?.reason || '',
          repliedThisRun: session.sent.length > 0
        }).catch((error) => {
          log.warn(`[identity-pilot] ${chatKey} 消息触发评估失败：${error?.message ?? error}`);
        });
      }
    } catch (error) {
      session.error = String(error?.message ?? error);
      const timeClosed = error?.code === 'TIME_CONTROL_INACTIVE' || !isTimeActive(chatKey);
      if (!/Delivery uncertain; batch held/.test(session.error)) {
        this.getIncidentPilot()?.capture(error, {
          source: 'orchestrator',
          category: 'session',
          severity: timeClosed ? 'info' : 'error',
          chatKey,
          sessionId: session.id,
          details: { rounds: session.rounds, sentCount: session.sent.length }
        });
        await this.#maybeSayFailureNotice(chatKey, {
          triggerEntries,
          sentCount: session.sent.length,
          proactive,
          manual,
          timeClosed
        }).catch(() => {});
      }
      // 租约/outbox 收尾单独包一层：sqlite 忙、磁盘满这类错误不能让下面的 sessions.finish
      // 被跳过 —— 否则会话会永久停在 running（控制台一直"运行中"，用量也不计账，2026-10-13 全项目审查 P2）。
      try {
        if (lease) {

          // 时间窗口关闭打断在途批次：无效果（模型没说话、无发送）时直接归档（ack）——
          // 这是文档化的刻意设计（README："非活跃期消息仅归档，不积压自动补回复"，
          // test/time-control-integration.test.mjs "prevents retry" 钉住了该语义），
          // 管理员可见性由上面的 info 级 incident 记录兜底。有发送效果时走 failLease
          // 进 held/failed 人工核对，不自动重试。
          if (timeClosed && !this.store.hasEffects(lease.id)) this.store.ackLease(lease.id);
          else this.store.failLease(lease.id, session.error, {
            // 「本轮跑超时」不能当可重试：同一批上下文再跑 1-2 次只会把模型费用翻倍，
            // 且非发送类工具的副作用（写记忆/提醒/生图）可能被重复执行。
            retryable: !timeClosed
              && !isAcpAccessStop(error)
              && controller.signal.reason?.message !== 'Run deadline exceeded'
              && (isRetryableError(error) || controller.signal.aborted)
          });
        } else {
          // 主动唤醒（无租约）失败也要收 outbox 的尾巴：成功路径会清掉 sent/failed 残行，
          // 失败路径漏了这步 → 残行永远留在 outbox（只能手动 resolveHeld，2026-10-10 审查 A4）。
          // unknown 行不动（本来就要人工核对）。
          this.store.completeRun(session.leaseId);
        }
      } catch (cleanupError) {
        log.warn('[orchestrator] 收尾失败（会话仍会正常收口）:', cleanupError?.message ?? cleanupError);
      }
      const status = timeClosed ? 'aborted' : 'error';
      this.sessions.finish(session.id, status);
      this.emit('session-end', { sessionId: session.id, chatKey, status, error: session.error });
    } finally {
      releaseTimeGuard();
      clearTimeout(runTimer);
      this.controllers.delete(chatKey);
      this.activeRuns.delete(chatKey);
      this.runningChats.delete(chatKey);
      if (lease?.id) this.liveLeases.delete(lease.id);
      this.emit('chat-update', chatKey);
    }

    // drain：运行期间来的新消息 → 再次新开会话处理（这是"确保看到所有发言"的关键）
    if (!this.aborted && !this.paused) {
      const pacedNow = pacingApplies(chatKey);
      const unread = this.store.unreadCount(chatKey);
      if (!pacedNow && unread > 0) {
        // drainDelayMs 的 0 是合法值（"连续批次之间不额外等"）：0 应当落到 200ms 的硬下限，
        // 而不是被 `|| 1200` 当成没配（2026-10-08 审查，与 sender 的 byLengthMs 同一类）
        const drainRaw = Number(getConfig().drainDelayMs);
        const drainDelay = Math.max(200, Number.isFinite(drainRaw) ? drainRaw : 1200);
        this.scheduleWake(chatKey, drainDelay);
      }
      // 自主节奏：本次处理完，确保还留着下一次"自己醒来"的安排
      if (pacedNow) ensurePacedWake(this, chatKey);
      // 说了话但没人接：给一次"要不要补一句"的机会（真人也常补一句"？""人呢"）
      if (!pacedNow && unread === 0) maybeScheduleFollowUp(this, chatKey, session);
    }

    // 记忆自动整理（后台静默，绝不阻塞/影响聊天主流程）
    maybeConsolidateMemory(this, chatKey);
    return { sessionId: session.id, status: session.sent.length > 0 ? 'done' : 'noreply', sent: session.sent };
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
    return startScheduledWakeTicker(this);
  }

  fireDueScheduledWakes() {
    return fireDueScheduledWakes(this);
  }

  scheduleInitiativeWake(chatKey, delayMs, note = '', options = {}) {
    return scheduleInitiativeWake(this, chatKey, delayMs, note, options);
  }

  startReminderLoop() {
    return startReminderLoop(this);
  }

  stopReminderLoop() {
    return stopReminderLoop(this);
  }

  fireDueReminders() {
    return fireDueReminders(this, this.#remindersInFlight);
  }

  startProactiveLoop() {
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
    return withTimeScope(chatKey, async () => {
      assertTimeAllowed();
      return performConsolidation(this, chatKey, options);
    });
  }

  stopProactiveLoop() {
    this.proactiveEpoch = (this.proactiveEpoch || 0) + 1;
    for (const timer of this.proactiveTimers.values()) clearTimeout(timer);
    this.proactiveTimers.clear();
  }

  // ── 控制接口 ───────────────────────────────────────────────────────────

  setPaused(paused, reason = 'manual') {
    // Persist the end of the owner's manual-use window before accepting any
    // new messages. Failure leaves the orchestrator paused and fails closed.
    if (!paused) closeOpenHistoryExclusions(DATA_DIR);
    this.paused = !!paused;
    try {
      updateConfig({ runtime: { paused: this.paused } });
    } finally {
      // updateConfig 在 config.json 被外部改过时会抛 CONFIG_CONFLICT（路由返回 409）。
      // 落盘失败不能只改一半内存：正在跑的 run 仍要中止、状态仍要广播，否则用户看到
      // "保存失败"但机器人已经半暂停（或恢复后积压没被处理）。
      if (this.paused) {
        for (const controller of this.controllers.values()) controller.abort(new Error('Run cancelled'));
      }
      this.pauseReason = this.paused ? reason : null;
      this.emit('status', { paused: this.paused, pauseReason: this.pauseReason });
    }
  }

  async abortAll() {
    this.aborted = true;
    clearInterval(this.retryTimer);
    for (const controller of [...this.controllers.values(), this.memoryAbort]) controller.abort(new Error('Run cancelled'));
    for (const timer of this.wakeTimers.values()) clearTimeout(timer);
    this.wakeTimers.clear();
    this.pendingWake.clear();
    this.firstPendingAt.clear();
    for (const sessionId of this.pendingSessions.values()) this.#finishWaiting(sessionId, 'aborted');
    this.pendingSessions.clear();
    this.stopProactiveLoop();
    // 提醒循环与自安排唤醒 ticker 也是常驻 interval，不停掉会在 abortAll 之后继续跑。
    this.stopReminderLoop();
    if (this.scheduledWakeTicker) clearInterval(this.scheduledWakeTicker);
    this.scheduledWakeTicker = null;
    for (const item of this.scheduledWakes.values()) item?.timer && clearTimeout(item.timer);
    this.scheduledWakes.clear();
    await Promise.allSettled([...this.runTasks]);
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
