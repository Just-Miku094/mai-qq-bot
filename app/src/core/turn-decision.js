import { resolveContextTier } from '../llm/prompt.js';
import { entryTargetsOtherHuman, isLoneStickerOrNoise } from '../maibot/vitality-governor.js';
import { resolvePersona } from '../personas.js';
import { budgetStatus } from './budget.js';
import { conversationConfigForChat, getConfig, storeConfigForChat } from './config.js';
import { mentionsOrPokesBot } from './directed-at-bot.js';
import { cappedByTokenSaver, tokenSaverCapsOf } from './token-saver.js';
import { log, triggerKindForTier } from './turn-policy.js';
import { todayKey } from './util.js';

function chatRuntimeDecision(agent, chatKey) {
  const held = typeof agent.store.heldCount === 'function'
    ? agent.store.heldCount(chatKey)
    : Number(agent.store.getChatMeta(chatKey)?.held) || 0;
  const pilot = agent.getIncidentPilot();
  if (pilot?.active) return pilot.chatDecision(chatKey, { held });
  return {
    allowed: held === 0,
    mode: 'legacy',
    effectiveState: held > 0 ? 'blocked' : 'normal',
    reason: held > 0 ? '该会话存在发送结果待确认' : ''
  };
}

/**
 * 这次唤醒会不会被 #wake 里的预算闸门**直接丢掉**（而不是"稍后再来"）。
 * 给"派发前预检"用：提醒这类派发完就 markFired 的路径，必须先在这里挡住 ——
 * #wake 闸门只管"这轮不跑"，管不了"派发侧已经把提醒记成已触发"（那等于把
 * 到点的提醒内容吞掉，2026-10-04 复审 P2）。
 * block：一律会丢。degrade：群里当前未读里没有 @ 的会丢（闸门判的就是这个）。
 */
function budgetHardBlock(agent) {
  const b = budgetStatus(getConfig(), agent.sessions?.todayUsage?.(todayKey()) || {});
  return Boolean(b.enabled && b.exceeded && b.onExceed === 'block');
}

function budgetWouldDrop(agent, chatKey) {
  const b = budgetStatus(getConfig(), agent.sessions?.todayUsage?.(todayKey()) || {});
  if (!b.enabled || !b.exceeded) return false;
  if (b.onExceed === 'block') return true;
  if (!String(chatKey).startsWith('group:')) return false;   // 私聊不受 degrade 影响
  // ⚠️ 窗口必须与 #wake 的 degrade 闸门一致（#unreadScanLimit = min(100, batchLimit)，即
  // claimUnread 真正领取的批次大小）：
  // 闸门看的是「这次要处理的那批未读里有没有 @」。窗口偏小时，落在窗口之后的 @ 会被这里
  // 判成"会丢"，提醒被无谓顺延 24 小时（#wake 其实照常派发）—— 2026-10-05 复审实测。
  if (typeof agent.store.somePending === 'function') {
    return !agent.store.somePending(chatKey, { test: (m) => mentionsOrPokesBot(m, agent.onebot.selfId) });
  }
  const pending = agent.store.peekUnread(chatKey, unreadScanLimit()) || [];
  return !pending.some((m) => mentionsOrPokesBot(m, agent.onebot.selfId));
}

/** 自主节奏是否作用于该会话（按 pacing.scope 判定）。 */
function pacingApplies(chatKey) {
  const p = getConfig().pacing || {};
  if (p.enabled !== true) return false;
  // 硬规则：私聊里每句话都是直接对它说的 —— 永远即时回复，不排队
  if (chatKey.startsWith('private:')) return false;
  const scope = String(p.scope || 'group');
  if (scope === 'all') return true;
  return chatKey.startsWith('group:');
}

// 未读扫描窗口：全部判定口（degrade 闸门 / #budgetWouldDrop / 即时@例外 / #predictTier）共用。
// 必须**等于**实际领取的批次大小：claimUnread 内部把它夹在 100 以内（store.js 的
// Math.min(100, …)），所以窗口开得更大反而有害 —— 超预算的群里，第 101 条之后的 @ 会让
// degrade 闸门判"有 @，可以回"，而真正领到的 100 条里没有 @，于是没被 @ 也回了一句
// （2026-10-08 审查）。两处取同一个值，别再各算一份。
function unreadScanLimit() {
  return Math.min(100, Math.max(1, Number(getConfig().store?.batchLimit) || 100));
}

/** 确保该会话有一次自主节奏唤醒安排；已有且在合理范围内则不动。 */
function ensurePacedWake(agent, chatKey) {
  const p = getConfig().pacing || {};
  const minMs = Math.max(60000, (Number(p.minWakeMinutes) || 5) * 60000);
  const maxMs = Math.max(minMs, (Number(p.maxSilenceMinutes) || 45) * 60000);
  const defMs = Math.max(minMs, Math.min(maxMs, (Number(p.defaultWakeMinutes) || 20) * 60000));
  const existing = agent.scheduledWakes.get(chatKey);
  // 已有安排是模型自安排的唤醒（selfWake）或任何带留言的安排时不要顶掉：
  // scheduleInitiativeWake 是单槽覆盖，会把留言一起清掉 —— fireDueScheduledWakes 专门
  // 为 selfWake 绕开重排以保留言，这里却会先把槽覆写掉（2026-10-06 复审 P3：pacing 开启时
  // 群里来一条普通消息，模型 2 小时后带留言的唤醒就被换成 20 分钟后的无留言 paced）。
  if (existing && (existing.kind === 'selfWake' || String(existing.note || '').trim())) return;
  if (existing && existing.at - Date.now() <= maxMs) return;
  agent.scheduleInitiativeWake(chatKey, defMs, '', { paced: true });
}

/** 防抖聚批：等待 wakeDelayMs，期间每来一条消息重置计时。 */
/**
 * 对"当前这批未读"做档位预判：这批消息值不值得机器人响应？
 *
 * scheduleWake（建等待会话前）与 wake（真正运行前）共用这一个函数，
 * 避免两处各写一份判定、日后逻辑漂移。
 *
 * 注意：这里**不消费**未读（用 peekUnread 只看不取），
 * 所以防抖窗口期间每次来新消息都可以重新预判 ——
 * 先来一句闲聊（不命中、不显示），接着有人 @ 机器人（命中、立刻显示）。
 *
 * @returns {{shouldRespond:boolean, tier:number, count:number, reason:string}}
 */
function predictTier(agent, chatKey, { roll } = {}) {
  const cfg = getConfig();
  // 按群人设：判定"是否在回复机器人"要用这个群生效的名字（可能与全局不同）
  const persona = resolvePersona(cfg, chatKey);
  const conversation = conversationConfigForChat(chatKey);
  const entries = agent.store.peekUnread(chatKey, unreadScanLimit()) || [];
  if (chatKey.startsWith('private:')) {
    const caps = tokenSaverCapsOf(cfg);
    return {
      shouldRespond: entries.length > 0,
      tier: 4,
      // 私聊与群聊同口径：省 Token 模式下也要夹（以前这里直接取 atCount，模式对它不生效）
      // 0 是合法值（= 不读历史）：不能写成 `|| 300`，否则 off 档下与升级前不一致、
      // 界面显示"生效 0"而私聊实际读 300（审查抓出来的"表与实际不符"）。
      count: cappedByTokenSaver(cfg.store?.atCount, caps?.atCount),
      reason: '私聊',
      conversationMode: conversation.mode
    };
  }
  const baseChatStore = storeConfigForChat(chatKey);
  const hfPreview = entries.length > 0
    ? agent.getHeartFlow?.()?.previewProbability?.(chatKey, { baseProbability: baseChatStore.randomPercent, entries, selfId: cfg.onebot?.selfId || agent.onebot.selfId || '' })
    : null;
  const effectiveChatStore = hfPreview?.enabled
    ? { ...baseChatStore, randomPercent: hfPreview.probability }
    : baseChatStore;
  const result = resolveContextTier({
    triggerEntries: entries,
    selfNickname: persona.selfNickname || agent.onebot.selfNickname || '',
    botName: persona.botName || '',
    selfId: cfg.onebot?.selfId || agent.onebot.selfId || '',
    cfg: effectiveChatStore,  // MaiSaka 心流动态调制后的触发概率
    roll,                     // 传入已固定的骰子：预判与实跑必须用同一次
    conversationMode: conversation.mode
  });
  // 没有未读就不算"需要响应"（防抖窗口刚建立时的空转）
  if (entries.length === 0) {
    return { ...result, shouldRespond: false, reason: '无未读', conversationMode: conversation.mode };
  }
  if (entries.some((entry) => Number(entry.attempts) > 0)) {
    // 与正式领取同一口径按 mode 取上下文条数：原来固定读 lifecycleContextCount
    // （任何 mode 都有默认值），默认配置下 @ 批次首轮读 300 条、重试只读 100 条。
    const retryContext = conversation.mode === 'lifecycle'
      ? conversation.lifecycleContextCount
      : conversation.mode === 'threaded'
        ? conversation.continuationContextCount
        : storeConfigForChat(chatKey).allCount;
    return {
      tier: 8,
      count: cappedByTokenSaver(Math.min(
        500,
        Math.max(1, Number(retryContext) || result.count || 100)
      ), tokenSaverCapsOf(getConfig())?.allCount),
      reason: '失败批次重试',
      shouldRespond: true,
      conversationMode: conversation.mode
    };
  }
  if (result.shouldRespond) return { ...result, conversationMode: conversation.mode };
  if (conversation.mode === 'lifecycle') {
    return lifecycleTier(agent, chatKey, entries, result, conversation);
  }
  if (conversation.mode === 'threaded') {
    return continuationTier(agent, chatKey, entries, result, conversation);
  }
  return { ...result, conversationMode: 'legacy' };
}

function isReplyToSelf(agent, chatKey, entries) {
  const cfg = getConfig();
  const persona = resolvePersona(cfg, chatKey);
  const selfId = String(cfg.onebot?.selfId || agent.onebot.selfId || '');
  const names = new Set([
    persona.selfNickname,
    agent.onebot.selfNickname,
    persona.botName
  ].map((v) => String(v || '').trim()).filter(Boolean));
  return entries.some((m) => {
    if (selfId && String(m.reply?.senderId || '') === selfId) return true;
    return names.has(String(m.reply?.sender || '').trim());
  });
}

/**
 * 把这批消息的最后一条标为已读（platform.readReceipts，默认关）。
 * 只发最后一条：QQ 的已读是"读到某条"的语义，后面的自然覆盖前面的。
 * best-effort —— 失败只打个日志，绝不影响运行收尾。
 */
function markBatchRead(agent, chatKey, entries) {
  const mids = (Array.isArray(entries) ? entries : [])
    .map((m) => m?.mid)
    .filter((v) => v !== null && v !== undefined && String(v) !== '');
  const last = mids[mids.length - 1];
  if (last === undefined) return;
  Promise.resolve()
    .then(() => agent.onebot.markMessageRead?.(last))
    .catch((error) => log.warn(`[orchestrator] ${chatKey} 标已读失败（不影响本轮）：${error?.message ?? error}`));
}

function continuationTier(agent, chatKey, entries, fallback, conversation) {
  // 与手动/主动唤醒同口径：省 Token 模式夹上限（关闭时上限为 null，原样取会话配置）
  const count = cappedByTokenSaver(
    Math.min(500, Math.max(1, Number(conversation?.continuationContextCount) || 100)),
    tokenSaverCapsOf(getConfig())?.allCount
  );
  if (isReplyToSelf(agent, chatKey, entries)) {
    return {
      tier: 5, count, reason: '续接：引用机器人',
      shouldRespond: true, conversationMode: 'threaded'
    };
  }

  const thread = agent.store.getConversationThread?.(chatKey);
  if (!thread || thread.mode !== 'threaded' || thread.engagedUntil <= Date.now()) {
    return { ...fallback, conversationMode: 'threaded' };
  }
  const participants = new Set((thread.participantIds || []).map(String));
  const pEntries = entries.filter((m) => participants.has(String(m.senderId || '')));
  if (!pEntries.length) return { ...fallback, conversationMode: 'threaded' };
  const selfId = String(getConfig().onebot?.selfId || agent.onebot.selfId || '');
  if (pEntries.every((m) => entryTargetsOtherHuman(m, selfId) || isLoneStickerOrNoise(m))) {
    return { ...fallback, conversationMode: 'threaded' };
  }
  return {
    tier: 5,
    count,
    reason: '续接：参与者在活跃窗口内继续发言',
    shouldRespond: true,
    threadId: thread.threadId,
    conversationMode: 'threaded'
  };
}

function lifecycleTier(agent, chatKey, entries, fallback, conversation) {
  // 同上：生命周期续接读多少条也吃上限
  const count = cappedByTokenSaver(
    Math.min(500, Math.max(1, Number(conversation?.lifecycleContextCount) || 100)),
    tokenSaverCapsOf(getConfig())?.allCount
  );
  const thread = agent.store.getConversationThread?.(chatKey);
  if (thread?.mode === 'lifecycle') {
    if (thread.state === 'rollover_armed') {
      return {
        tier: 7, count, reason: '生命周期：硬上限后的任意消息续接',
        shouldRespond: true, threadId: thread.threadId,
        conversationMode: 'lifecycle', lifecycleState: thread.state
      };
    }
    if (thread.state === 'active' || thread.state === 'listening') {
      return {
        tier: 6, count, reason: `生命周期：${thread.state === 'active' ? '活跃' : '监听'}状态`,
        shouldRespond: true, threadId: thread.threadId,
        conversationMode: 'lifecycle', lifecycleState: thread.state
      };
    }
  }
  if (isReplyToSelf(agent, chatKey, entries)) {
    return {
      tier: 5, count, reason: '生命周期：引用机器人',
      shouldRespond: true, conversationMode: 'lifecycle'
    };
  }
  return { ...fallback, conversationMode: 'lifecycle' };
}

function applySessionTrigger(session, result, options = {}) {
  if (!session) return;
  session.triggerKind = triggerKindForTier(result, options);
  session.triggerReason = String(result?.reason || '').slice(0, 160);
  session.contextTier = Number.isFinite(Number(result?.tier))
    ? Number(result.tier)
    : null;
}

function applyThreadSnapshot(session, thread, fallbackState = null) {
  if (!session) return;
  session.threadState = thread?.state || fallbackState || session.threadState || null;
  session.threadOpenedAt = Number(thread?.openedAt) || Number(session.threadOpenedAt) || 0;
  session.threadIdleDeadline = Number(thread?.idleDeadline) || 0;
  session.threadHardDeadline = Number(thread?.hardDeadline) || 0;
  session.threadResumeArmedUntil = Number(thread?.resumeArmedUntil) || 0;
  session.threadExpiresAt = Number(thread?.expiresAt) || 0;
  session.threadCloseReason = String(thread?.closeReason || '');
}

function applyWaitingConversation(agent, session, predicted, chatKey) {
  if (!session) return;
  const mode = ['legacy', 'threaded', 'lifecycle'].includes(predicted?.conversationMode)
    ? predicted.conversationMode
    : conversationConfigForChat(chatKey).mode;
  const currentThread = mode !== 'legacy'
    ? agent.store.getConversationThread?.(chatKey)
    : null;
  const thread = currentThread?.mode === mode ? currentThread : null;
  session.conversationMode = mode;
  session.threadId = predicted?.threadId || thread?.threadId || null;
  applyThreadSnapshot(
    session,
    thread,
    predicted?.lifecycleState || (mode === 'lifecycle' && !session.threadId ? 'starting' : null)
  );
  session.lifecycleContinuation = mode === 'lifecycle' && Boolean(session.threadId);
  applySessionTrigger(session, predicted, { chatKey });
}

export {
  applySessionTrigger, applyThreadSnapshot, applyWaitingConversation, budgetHardBlock, budgetWouldDrop,
  chatRuntimeDecision, ensurePacedWake, markBatchRead, pacingApplies, predictTier, unreadScanLimit
};
