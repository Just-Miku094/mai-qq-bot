import path from 'node:path';
import { resolveDirectDelayWithImageGrace } from '../llm/midrun-inbox.js';
import { canRun, chatAllowed } from './access.js';
import { DATA_DIR, getConfig } from './config.js';
import { mentionsOrPokesBot } from './directed-at-bot.js';
import { idList } from './list.js';
import { directWakeDelayFor } from './message-burst.js';
import {
  readFollowUpAt, readProactiveAttempts, readProactiveState, writeFollowUpAt, writeProactiveAttempt,
  writeProactiveChatAttempts
} from './proactive-state.js';
import { buildReminderNote, reminderNoteCost } from './reminders.js';
import { isTimeActive, timeUntilActive } from './time-gate.js';
import { budgetHardBlock, budgetWouldDrop, chatRuntimeDecision, unreadScanLimit } from './turn-decision.js';
import { log } from './turn-policy.js';
import { minuteOfDayInZone, randInt, safeSlice } from './util.js';

// ── 主动开话题的时间段：窗口外不主动开口（聊天回复不受影响）──

// 主动开话题的"上次判定时间"要落盘，否则重启后 15 秒就能再开一次，与“约 5 小时一次”不符。
const PROACTIVE_STATE_FILE = path.join(DATA_DIR, 'proactive-state.json');
// 一次 tick 合并多条提醒时的 note 总长上限；放不下的条目留在 pending 等下一个 tick，
// 避免已标记 fired 的内容被后续 safeSlice(…, 600) 整段切掉。
const REMINDER_NOTE_BODY_MAX = 400;
// 主动唤醒被"接不了"（会话在跑 / 并发满 / 没配模型）时的重试间隔：
// 不设这个的话模型自安排的唤醒会在那些时刻被静默丢掉（2026-09-29 审查 P2）。
const WAKE_RETRY_MS = 60 * 1000;
/**
 * "我说了话但没人接" 的补话判定（纯函数，便于单测）。
 * 只给一次机会：20 分钟内不重复安排；有人刚说话/已有安排/不在发言时段都不安排。
 * followUpEnabled 是控制台里的独立开关（proactive.followUpEnabled）：关了就不安排，
 * 它跟"冷场开话题"(proactive.enabled) 互不影响。
 */
export function followUpPlan({
  sentCount = 0, unread = 0, lastFollowUpAt = 0, hasScheduledWake = false,
  windowActive = true, followUpEnabled = true, now = Date.now(), random = Math.random,
  followUpDelayMinutes = 10, followUpCooldownMinutes = 20
} = {}) {
  if (!followUpEnabled) return { schedule: false, reason: '补话开关已关闭' };
  if (!sentCount) return { schedule: false, reason: '本轮没发言' };
  if (unread > 0) return { schedule: false, reason: '有人刚说话，走正常回复' };
  if (hasScheduledWake) return { schedule: false, reason: '已有唤醒安排' };
  if (!windowActive) return { schedule: false, reason: '不在可主动发言的时段' };
  const base = Math.max(1, Number(followUpDelayMinutes) || 10);
  // 冷却必须长于「实际补话延迟 + 最大抖动」，否则把 delay 调大后条件恒成立，会无限补话。
  const cooldownMs = Math.max((base + 3) * 60000, (Number(followUpCooldownMinutes) || 20) * 60000);
  if (now - Number(lastFollowUpAt || 0) < cooldownMs) {
    return { schedule: false, reason: `${Math.round(cooldownMs / 60000)} 分钟内已经给过机会` };
  }
  return { schedule: true, minutes: base + Math.floor(random() * 3), reason: '发言后没人接话' };
}

function activeHoursMinuteOf(value, end = false) {
  if (end && String(value) === '24:00') return 1440;
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(value ?? ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/** 解析时间段：支持 {start,end} 或 {windows:[{start,end},…]}；未配置 = 全天。 */
export function proactiveWindows(raw) {
  const list = [];
  const push = (w) => {
    const start = activeHoursMinuteOf(w?.start);
    const end = activeHoursMinuteOf(w?.end, true);
    if (start != null && end != null && start !== end) list.push({ start, end });
  };
  if (Array.isArray(raw?.windows)) raw.windows.forEach(push);
  else push(raw);
  return list;
}

/** 现在是否在某个窗口内；不在时给出最近的窗口开始时间。 */
export function proactiveWindowState(raw, now) {
  const windows = proactiveWindows(raw);
  if (!windows.length) return { active: true, nextActiveAt: now };
  const minute = minuteOfDayInZone(now);
  let best = null;
  for (const w of windows) {
    const wrap = w.start > w.end;
    const active = wrap ? (minute >= w.start || minute < w.end) : (minute >= w.start && minute < w.end);
    if (active) return { active: true, nextActiveAt: now };
    const delta = minute < w.start ? w.start - minute : 1440 - minute + w.start;
    if (best == null || delta < best) best = delta;
  }
  return { active: false, nextActiveAt: now + best * 60000 };
}

/**
 * 「冷场开话题」每轮真的发言的概率：0 是合法取值（= 不再随机开话题），别用 `|| 默认值` 把它吞掉；
 * 越界值夹到 [0,1]，非数字才回落到默认 0.25（2026-10-01 审查）。
 */
export function proactiveProbability(raw) {
  const n = Number(raw);
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0.25;
}

/**
 * 冷场开话题的作用范围。默认群聊开、私聊关（与升级前行为一致）；
 * tick 的早退与候选选择共用这一处，避免两处各写一份默认值后漂移。
 */
export function proactiveScopes(cfg = {}) {
  return {
    groups: cfg.proactive?.groupEnabled !== false,
    private: cfg.proactive?.privateEnabled === true
  };
}

/**
 * 挑出这次"冷场主动开话题"可以去的会话（纯函数，便于单测）。
 *
 * 作用范围由控制台两个复选框决定：
 *   · 群聊（proactive.groupEnabled，默认开）：沿用 allow.groups / allowAllWhenEmpty；
 *   · 私聊（proactive.privateEnabled，默认关）：沿用 allow.private（deny 优先、名单空时看
 *     allowAllWhenEmpty），与平时回复私聊的白名单规则一致，不另建名单。
 */
export function proactiveCandidates({
  chatKeys = [], cfg = {}, metaOf = () => ({}), now = Date.now(),
  canWake = () => true, isRunning = () => false
} = {}) {
  // 注入点先落本地 const（ops scan --strict 只认 const/let；同 capabilities.js 约定）
  const metaOfFn = metaOf;
  const canWakeFn = canWake;
  const isRunningFn = isRunning;
  const idleMs = Math.max(300000, Number(cfg.proactive?.idleThresholdMs) || 1800000);
  const allowGroups = idList(cfg.allow?.groups);
  const scopes = proactiveScopes(cfg);
  const out = [];
  for (const chatKey of chatKeys) {
    const [kind, id] = String(chatKey).split(':');
    if (kind === 'group') {
      if (!scopes.groups) continue;
      if (allowGroups.length > 0 ? !allowGroups.includes(id) : !cfg.allowAllWhenEmpty) continue;
    } else if (kind === 'private') {
      if (!scopes.private) continue;
    } else {
      continue;
    }
    if (!canWakeFn(chatKey)) continue;
    if (isRunningFn(chatKey)) continue;
    const meta = metaOfFn(chatKey) || {};
    if (meta.unread > 0) continue;
    if (now - (Number(meta.lastTs) || 0) < idleMs) continue;
    out.push(chatKey);
  }
  return out;
}

/**
 * 说了话但没人接 —— 安排一次短唤醒，让自己决定要不要补一句。
 * 真人在群里说完没动静时，偶尔会补一句短的（"？""人呢""算了"），也会就此打住；
 * 这里只给一次机会，避免变成刷屏。
 */
function maybeScheduleFollowUp(agent, chatKey, session) {
  try {
    const cfgNow = getConfig();
    // 主动私聊默认关闭：补话也不能绕过这个范围开关。
    if (chatKey.startsWith('private:') && cfgNow.proactive?.privateEnabled !== true) return;
    const window = proactiveWindowState(cfgNow.proactive?.activeHours, Date.now());
    const now = Date.now();
    const plan = followUpPlan({
      sentCount: Array.isArray(session?.sent) ? session.sent.length : 0,
      unread: agent.store.unreadCount(chatKey),
      lastFollowUpAt: Math.max(
        Number(readFollowUpAt(PROACTIVE_STATE_FILE, chatKey)) || 0,
        Number(agent.followUpAt?.get(chatKey)) || 0
      ),
      hasScheduledWake: agent.scheduledWakes?.has(chatKey) === true,
      windowActive: window.active === true,
      // 独立开关：关掉后不再安排（已经排上的那份会在派发时被作废）
      followUpEnabled: cfgNow.proactive?.followUpEnabled !== false,
      followUpDelayMinutes: cfgNow.proactive?.followUpDelayMinutes,
      followUpCooldownMinutes: cfgNow.proactive?.followUpCooldownMinutes,
      now
    });
    if (!plan.schedule) {
      if (plan.reason === '补话开关已关闭') log.info(`[follow-up] ${chatKey} 跳过：补话开关已关闭`);
      return;
    }
    if (!agent.followUpAt) agent.followUpAt = new Map();
    agent.followUpAt.set(chatKey, now);
    writeFollowUpAt(PROACTIVE_STATE_FILE, chatKey, now);
    const share = session?.lastShare;
    const note = share
      ? `【系统提醒】你刚才分享了「${String(share.title || '').slice(0, 40)}」，到现在没人接话。想补就补一句针对这条的短话（例如问有没有人看过、补一个细节）——只有这一次机会，不补就到此为止；也可以判断没必要，直接安静结束。`
      : '【系统提醒】你刚才发过言，到现在没人接话。想补就补一句很短的（“？”/“人呢”/“算了”）——只有这一次机会，不补就到此为止；也可以判断没必要，直接安静结束。';
    agent.scheduleInitiativeWake(chatKey, plan.minutes * 60 * 1000, note, { kind: 'followUp' });
    log.info(`[follow-up] ${chatKey} 发言后没人接话，${plan.minutes} 分钟后给它一次补话机会`);
  } catch { /* 安排不上也不影响正常回复 */ }
}

// ── 主动开话题 ─────────────────────────────────────────────────────────

// ── 模型自主安排的稍后发言 ──────────────────────────────────────────────
// 与 proactive 定时器不同：这是模型自己决定"过一会儿再来看看"，
// 到点后按主动机会唤醒，并把模型当时留下的想法一起注入。
function startScheduledWakeTicker(agent) {
  if (agent.scheduledWakeTicker) return;
  agent.scheduledWakeTicker = setInterval(() => {
    // 不空吞：这条链路会碰 sqlite（SQLITE_BUSY/库锁）——静默抛每 30 秒一次，运维从日志里
    // 看不出"机器人不说话了"和"本来就没到点"的区别（2026-10-03 全量审查）。
    try { agent.fireDueScheduledWakes(); }
    catch (error) { log.error('[wake] 自安排唤醒调度出错（不影响下一轮）:', error?.message ?? error); }
  }, 30000);
  if (agent.scheduledWakeTicker.unref) agent.scheduledWakeTicker.unref();
}

function fireDueScheduledWakes(agent) {
  const now = Date.now();
  const cfgNow = getConfig();
  for (const [chatKey, item] of [...agent.scheduledWakes.entries()]) {
    if (!item || item.at > now) continue;
    const kind = item.kind || (item.paced ? 'paced' : 'selfWake');
    // 开关关掉后，已经排上队的主动开口一并作废（不然关了开关旧的安排还会冒出来一次）
    const blocked = (kind === 'followUp' && cfgNow.proactive?.followUpEnabled === false)
      || (kind === 'selfWake' && cfgNow.proactive?.selfWakeEnabled === false);
    agent.scheduledWakes.delete(chatKey);
    if (item.timer) clearTimeout(item.timer);
    if (blocked) {
      log.info(`[wake] ${chatKey} 跳过：${kind === 'followUp' ? '补话' : '自安排唤醒'}开关已关闭，这次安排作废`);
      continue;
    }
    // 会话被移出允许列表（allow.groups/private 改动）后不该再唤醒：显式作废并记日志，
    // 不能放任它走到 #wake 被 canRun 静默拒掉 —— 那时安排已删、留言无声消失（2026-10-12 审查）。
    // 与静默时段不同：白名单不会自己恢复，顺延只会无限重排，所以直接作废。
    if (!item.paced && !chatAllowed(chatKey)) {
      log.info(`[wake] ${chatKey} 不在允许列表里，这次唤醒作废（留言不再保留）：${String(item.note || '').slice(0, 60)}`);
      continue;
    }
    // 时间/模式维（2026-10-10 补，与 fireDueReminders 同款）：#wakePreflight 的 canRun 会
    // 静默拒掉这次唤醒而安排已删 —— 静默段顺延到窗口恢复（留言原样保留）；观察模式无法
    // 兑现，作废并记日志，避免留下每分钟重排的空转。
    if (wakeTimeBlocked(chatKey)) {
      if (getConfig().runtime?.mode !== 'active') {
        log.info(`[wake] ${chatKey} 观察模式下自安排唤醒无法兑现，留言作废（切回 active 后可重新安排）`);
        continue;
      }
      const wait = timeUntilActive(chatKey);
      const at = Date.now() + Math.min(Math.max(wait, 60 * 1000), 24 * 60 * 60 * 1000);
      const timer = setTimeout(() => { try { agent.fireDueScheduledWakes(); } catch { /* 忽略 */ } }, (at - Date.now()) + 50);
      if (timer.unref) timer.unref();
      agent.scheduledWakes.set(chatKey, { ...item, at, timer });
      continue;
    }
    // 任何主动唤醒（冷场、自安排、补话）到点时如果已经有未读：让普通回复链路接管，
    // 不能再按"主动开口"跑一轮 —— 否则同一批消息可能先被主动轮次回了，drain 又回一次。
    if (!item.paced && agent.store.unreadCount(chatKey) > 0) {
      const pending = agent.store.peekUnread(chatKey, unreadScanLimit()) || [];
      const direct = chatKey.startsWith('private:')
        || pending.some((m) => mentionsOrPokesBot(m, agent.onebot.selfId));
      log.info(`[wake] ${chatKey} 已有未读，主动唤醒改为普通回复`);
      agent.scheduleWake(chatKey, direct ? resolveDirectDelayWithImageGrace(chatKey, cfgNow, pending, directWakeDelayFor(chatKey, cfgNow)) : null, { direct });
      continue;
    }
    if (!item.paced) {
      const window = proactiveWindowState(cfgNow.proactive?.activeHours, now);
      if (!window.active) {
        // 静默时段不主动开口：顺延到下一个活跃窗口
        agent.scheduleInitiativeWake(chatKey, Math.max(60000, window.nextActiveAt - now + 1000), item.note, { kind });
        continue;
      }
    }
    // 到点但会话现在接不了这次唤醒（在跑 / 被阻塞 / 并发满 / 没配模型）：#wake 在这些分支上是
    // **静默 return**，而上面已经把安排删掉了 —— 模型给自己留的那句"我过会儿回来看"就永久消失
    // （与定时提醒同一类静默丢失，2026-09-29 审查）。顺延一轮再试，而不是丢掉。
    // paced 不在此列：它每次运行结束都会由 #ensurePacedWake 重新排，不需要这里兜。
    // 不走 scheduleInitiativeWake 重排：那个函数按默认 noteLimit(200) 截断留言，这里原样保留。
    // 只有 block 会让 proactive 唤醒也静默 return；degrade 只挡非 proactive（私聊/主动
    // 唤醒照常），不能把它一起顺延 24 小时，否则"过会儿回来看"的留言会被无谓压一天。
    const budgetDrop = !item.paced && budgetHardBlock(agent);
    if (!item.paced && (budgetDrop || wakeBlockedNow(agent, chatKey, cfgNow))) {
      const delay = budgetDrop ? 24 * 60 * 60 * 1000 : WAKE_RETRY_MS;
      const timer = setTimeout(() => { try { agent.fireDueScheduledWakes(); } catch { /* 忽略 */ } }, delay + 50);
      if (timer.unref) timer.unref();
      agent.scheduledWakes.set(chatKey, { ...item, at: Date.now() + delay, timer });
      if (budgetDrop) log.info(`[wake] ${chatKey} 预算闸门会丢掉这次主动唤醒，顺延 24 小时（留言保留）`);
      continue;
    }
    agent.wake(chatKey, item.paced
      ? { manual: true, paced: true, wakeNote: item.note }
      : { proactive: true, wakeNote: item.note })
      .catch((error) => log.error('[orchestrator] 自主唤醒出错:', error));
  }
}

/**
 * 这一轮 #wake 会不会因为"接不了"而静默丢弃（在跑 / 被暂停 / 被阻塞 / 并发满 / 没配模型）。
 * 主动派发（提醒、自安排唤醒）都必须在**派发前**问一次，否则会先标记完成/先删安排、
 * 再被 #wake 静默吞掉（2026-09-29 审查：同一模式在两处各犯过一次）。
 */
function wakeBlockedNow(agent, chatKey, cfg = getConfig()) {
  if (agent.aborted || agent.paused) return true;
  if (agent.runningChats.has(chatKey)) return true;
  if (!chatRuntimeDecision(agent, chatKey).allowed) return true;
  if (!String(cfg.api?.model || '').trim()) return true;
  return agent.runningChats.size >= Math.max(1, Number(cfg.maxConcurrentRuns) || 2);
}

// 派发预检的时间/模式维：#wakePreflight 的 canRun（src/core/access.js）还含
// runtime.mode==='active' 与 isTimeActive —— 预算维 2026-10-04 已对齐，时间/模式维
// 2026-10-10 补上同款：漏了就会出现"先 markFired/销毁安排、唤醒却被 canRun 静默拒掉"。
function wakeTimeBlocked(chatKey) {
  if (getConfig().runtime?.mode !== 'active') return true;   // observe：派不出去
  return !isTimeActive(chatKey);
}

/** 安排一次稍后的主动发言（模型调用 schedule_wake / 补话 / 自主节奏唤醒共用）。 */
function scheduleInitiativeWake(agent, chatKey, delayMs, note = '', { paced = false, kind = '', noteLimit = 200 } = {}) {
  const minMs = 60 * 1000;
  const maxMs = 4 * 60 * 60 * 1000;
  const wait = Math.max(minMs, Math.min(Number(delayMs) || minMs, maxMs));
  const at = Date.now() + wait;
  const prev = agent.scheduledWakes.get(chatKey);
  if (prev?.timer) clearTimeout(prev.timer);
  const timer = setTimeout(() => { try { agent.fireDueScheduledWakes(); } catch { /* 忽略 */ } }, wait + 50);
  if (timer.unref) timer.unref();
  // kind 只用于派发时按开关作废（followUp=补话 / selfWake=模型自安排 / paced=自主节奏），不进提示词
  const label = kind || (paced ? 'paced' : 'selfWake');
  agent.scheduledWakes.set(chatKey, { at, note: safeSlice(String(note || ''), noteLimit), timer, paced, kind: label });
  return at;
}

/** 定时提醒循环：到期 → 用主动唤醒让模型把提醒说出来（重启后由落盘数据继续）。 */
function startReminderLoop(agent) {
  if (agent.reminderTimer) return;
  const tick = () => {
    try { agent.fireDueReminders(); } catch (error) { log.error('[reminder] 派发出错（不影响下一轮）:', error?.message ?? error); }
  };
  tick();
  agent.reminderTimer = setInterval(tick, 30000);
  if (agent.reminderTimer.unref) agent.reminderTimer.unref();
}

function stopReminderLoop(agent) {
  if (agent.reminderTimer) clearInterval(agent.reminderTimer);
  agent.reminderTimer = null;
}

function fireDueReminders(agent, remindersInFlight) {
  if (!agent.reminders) return;
  // 控制台开关（设置 → 定时提醒）：关掉后不派发，已存数据保留，重新打开继续用
  if (getConfig().reminders?.enabled === false) return;
  const now = Date.now();
  // 离线太久（迟到 >12 小时）的直接作废：不补发一串"迟到的提醒"。
  // 周期项例外：作废整条会让"每天 9 点吃药"永久消失，改为跳过这一期、re-arm 到下一次
  //（2026-10-31 盲审 P2；暂停/held 超过 12 小时也会走到这里）。
  for (const item of agent.reminders.expired(now)) {
    if (item.repeat && typeof item.repeat === 'object') {
      agent.reminders.skipOccurrence(item.id, now);
      log.info(`[reminder] 周期提醒错过一期，已跳到下一次：${item.chatKey} ${String(item.text).slice(0, 30)}`);
      continue;
    }
    agent.reminders.markExpired(item.id, now);
    log.info(`[reminder] 过期作废（迟到超过 12 小时）：${item.chatKey} ${String(item.text).slice(0, 30)}`);
  }
  // 同一会话多条同时到期：**合并成一条 note 只排一次唤醒** —— scheduledWakes 每会话单槽，
  // 逐条排会互相覆盖：先排的被顶掉，却已经标记 fired，内容就永久丢了（2026-09-28 审查 P2）。
  const byChat = new Map();
  for (const item of agent.reminders.due(now)) {
    if (agent.aborted) continue;
    if (remindersInFlight.has(item.id)) continue;
    if (!canRun(item.chatKey)) {
      // canRun 含 isTimeActive 与 runtime.mode（access.js）：静默段/观察模式下派不出去。
      // 这里必须顺延而不是干等 —— 干等的话，持续静默超过 12 小时会被上面的 expired()
      // 静默作废（deferTo 重置作废时钟；2026-10-10 审查）。白名单被清空等其它原因不值得
      // 动到点时间，保持原样每 tick 重试。只在"新到点时间确实更晚"时才写，避免每 tick 落盘。
      if (wakeTimeBlocked(item.chatKey)) {
        const wait = timeUntilActive(item.chatKey);
        const later = now + (wait > 0 ? Math.min(wait, 24 * 60 * 60 * 1000) : 30 * 60 * 1000);
        if (later > item.at + 60 * 1000) agent.reminders.deferTo(item.id, later);
      }
      continue;
    }
    if (!byChat.has(item.chatKey)) byChat.set(item.chatKey, []);
    byChat.get(item.chatKey).push(item);
  }
  for (const [chatKey, items] of byChat) {
    // 一次只合并"能完整写进 note"的条目：note 在 #wake 里被 safeSlice(…, 600) 截断，
    // 而下面会对合并进来的每一条 markFired。无限合并（单条正文 200 字 × 每会话最多 10 条）
    // 会让第 4 条起的内容被截掉却照样标记已触发 —— 内容永久丢失（2026-09-29 审查 P1）。
    // 第一条无论如何都进（否则会永远卡在同一条上）；放不下的留到下一轮 tick 继续。
    // 预算口径在 reminderNoteCost（正文 + 归属名 + 引号/分隔开销），与 note 截断同一口径。
    const chosen = [];
    let bodyChars = 0;
    for (const item of items) {
      const cost = reminderNoteCost(item);
      if (chosen.length && bodyChars + cost > REMINDER_NOTE_BODY_MAX) break;
      chosen.push(item);
      bodyChars += cost;
    }
    // 派发话术的唯一真源在 reminders.buildReminderNote（含"谁提的/提醒谁"的归属）
    // **直接唤醒**，不走 scheduledWakes：那是"每会话单槽"，两批提醒只要落在相邻 tick
    // （30 秒一轮）就会互相顶掉——先被顶掉的那批已经标记 fired，内容永久丢失。
    // 2026-09-28 服务器实测：相隔 5 秒的两条提醒，第一条"喝水"从未发出。
    // manual+paced 与原先 paced:true 的派发形态一致：不按概率跳过、也不受活跃时段顺延。
    //
    // 派发前同步预检 #wake 的"静默空转"闸门（会话在跑 / 会话被阻塞 / 并发满 / 无模型，
    // 判据统一在 #wakeBlockedNow 里，与自安排唤醒共用）+ 该会话已有未过期租约：
    // 这些判断在 #wake 里也是同步做的，这里不满足就**本轮不派发、不 markFired**，
    // 留在 due() 里 30 秒后再试 —— 否则提醒被标成已发却永远没人说（2026-09-29 审查 P1）。
    // 最后那条租约闸门对应 #wake 里 claimUnread 取不到租约的静默 return：
    // 硬崩溃（kill -9/OOM）会留下 runs.state='leased' 的残行，recoverExpired 最多 5 秒后回收。
    const budgetDrop = budgetWouldDrop(agent, chatKey);
    const dispatchable = !wakeBlockedNow(agent, chatKey)
      && !agent.store.hasLeasedRun(chatKey)
      && !budgetDrop;
    if (!dispatchable) {
      // ⚠️ 只有"预算会丢"这一类才顺延（瞬时的在跑/断线不值得动到点时间）：
      // 上面注释说"明天预算重置后自然补发"，但 reminders 的 expired() 对迟到满
      // 12 小时的条目会静默作废 —— 持续超预算一整天，到点的提醒照样丢。
      // 显式把到点时间顺延 24 小时（作废窗口 12 小时 → 充分错开），
      // deferTo 只改 at、不动 status，作废时钟随新 at 重新起算（2026-10-04 复审 P2）。
      if (budgetDrop) {
        const later = Date.now() + 24 * 60 * 60 * 1000;
        for (const it of chosen) agent.reminders.deferTo(it.id, later);
        log.info(`[reminder] 预算超限，${chosen.length} 条顺延 24 小时后补发`);
      }
      continue;
    }
    // 账本（docs/EFFECT-LEDGER.md）：每条提醒按「提醒 id + 计划触发时刻」幂等。
    //   done      → 上一条命已经播报过，直接 markFired，不再唤醒（崩溃/重启不重复提醒）
    //   review    → 上次结果未知，停止自动重试，等人工核对
    //   in-flight → 同一进程正在处理，本轮跳过
    // 这三类都不进 note：已经发过/不打算再发的正文不能再喂给模型，否则它会再说一遍。
    const batch = [];
    for (const it of chosen) {
      // 幂等键用 occurrenceId，不能用 at：at 会被 deferTo（静默段/预算）改写，
      // 崩溃后顺延再派发就会换键，账本里的 planned/unknown 对不上，于是重复提醒。
      const occurrenceId = agent.reminders.ensureOccurrenceId?.(it.id) || String(Number(it.at) || 0);
      const began = agent.effects?.begin({
        kind: 'reminder',
        chatKey,
        idemKey: `reminder:${it.id}:${occurrenceId}`,
        detail: { reminderId: it.id, occurrenceId, at: Number(it.at) || 0 }
      });
      if (began) {
        if (began.action === 'done') {
          agent.reminders.markFired(it.id, now);
          log.info(`[reminder] ${chatKey} ${it.id} 已由上一轮播报，跳过`);
          continue;
        }
        if (began.action === 'review') {
          if (it.repeat) {
            // 周期项只作废这一期：markFired 会重算下一次并换 occurrenceId。
            // 用 failDelivery 会把整条每日/每周提醒永久停掉（2026-10-31 审查 P2）。
            agent.reminders.markFired(it.id, now);
            log.error(`[reminder] ${chatKey} ${it.id} 本期投递结果未知，跳过本期并重排下一次`);
          } else {
            agent.reminders.failDelivery(it.id, '上一次投递结果未知，已停止自动重试，请人工核对');
            log.error(`[reminder] ${chatKey} ${it.id} 上次投递结果未知，停止自动重试`);
          }
          continue;
        }
        if (began.action === 'in-flight') continue;
      }
      batch.push({ it, effectId: began?.id || null });
    }
    if (!batch.length) continue;
    const settleAll = (state, detail = {}) => {
      for (const pair of batch) try { if (pair.effectId) agent.effects.settle(pair.effectId, state, detail); } catch (error) { log.error(`[reminder] 账本结算失败（${state}）：`, error?.message ?? error); }
    };
    // 连续未确认播报：一次性提醒耗尽后停用（未知不能重发）；周期项耗尽只跳过本期，
    // 必须 re-arm 到下一次，否则“每天 9 点吃药”会在一次网关故障后永久消失。
    const retryOrRearm = (pair, later) => {
      // 周期项已经用完重试次数：直接跳过本期并 re-arm，不能先 retryLater 置 failed
      //（#prune 可能在 markFired 前把这条已完成记录清掉，导致永久停用）。
      if (pair.it.repeat && typeof pair.it.repeat === 'object'
        && Number(pair.it.deliveryAttempts) >= 3) {
        agent.reminders.markFired(pair.it.id, now);
        return 'rearmed';
      }
      const retry = agent.reminders.retryLater(pair.it.id, later, { maxAttempts: 3 });
      if (!retry.exhausted) return retry.missing ? 'missing' : 'retry';
      if (pair.it.repeat && typeof pair.it.repeat === 'object') {
        agent.reminders.markFired(pair.it.id, now);
        return 'rearmed';
      }
      return 'exhausted';
    };
    const note = buildReminderNote(batch.map((pair) => pair.it), { now });
    // 只把本次唤醒新产生的 unknown 当本轮不确定；includeSending 覆盖“记账失败留在 sending”
    // 的行，否则人工清掉 held 后提醒会重发一遍。
    const unknownBefore = new Set(agent.store.listUnknownOperations(chatKey, 100, { includeSending: true }).map((op) => op.id));
    for (const pair of batch) remindersInFlight.add(pair.it.id);
    agent.wake(chatKey, { manual: true, paced: true, wakeNote: note })
      .then((result) => {
        // 只认**本轮唤醒自己发出的消息**。用 hasSelfSince 会把日报/游戏/插件的自发消息
        // 误当成提醒已播报，提醒正文就永久丢了（2026-11-03 第五轮复审 A3）。
        const delivered = Array.isArray(result?.sent) && result.sent.length > 0;
        if (delivered) {
          settleAll('sent', { deliveredAt: Date.now() });
          for (const pair of batch) try { agent.reminders.markFired(pair.it.id, now); } catch (error) { log.error(`[reminder] 已送达但 markFired 失败：${pair.it.id}`, error?.message ?? error); }
          log.info(`[reminder] 已播报 ${batch.length} 条：${chatKey} ${batch.map((pair) => String(pair.it.text)).join(' / ')}`);
          return;
        }
        // 发送结果不确定（outbox unknown/sending）时绝不自动重试：换一轮 lease 后
        // 原来的 hasUncertainEffects 看不到这批副作用，重说一遍就会重复提醒。
        const uncertain = agent.store.listUnknownOperations(chatKey, 100, { includeSending: true })
          .some((op) => !unknownBefore.has(op.id));
        if (uncertain) {
          settleAll('unknown', { reason: 'outbox-unknown' });
          for (const pair of batch) {
            // 周期项不能被一次“结果未知”永久停掉：跳过本期、重排下一次；
            // 一次性提醒仍保留人工核对语义（未知绝不自动重发）。
            if (pair.it.repeat && typeof pair.it.repeat === 'object') {
              agent.reminders.markFired(pair.it.id, now);
            } else {
              agent.reminders.failDelivery(pair.it.id, '发送结果未知，已停止自动重试，请人工核对');
            }
          }
          log.error(`[reminder] 有未确认的外发，${batch.length} 条提醒停止自动重试：${chatKey}`);
          return;
        }
        // 本轮确实一条都没发：失败可重试（账本 failed 允许重新 begin）
        settleAll('failed', { reason: 'no-send' });
        const later = Date.now() + 5 * 60 * 1000;
        let exhausted = 0;
        let rearmed = 0;
        for (const pair of batch) {
          const outcome = retryOrRearm(pair, later);
          if (outcome === 'exhausted') exhausted += 1;
          else if (outcome === 'rearmed') rearmed += 1;
        }
        if (exhausted || rearmed) {
          const retried = batch.length - exhausted - rearmed;
          log.error(`[reminder] ${exhausted + rearmed} 条连续未确认播报，已停止自动重试`
            + (rearmed ? `（其中 ${rearmed} 条周期提醒已重排下一期）` : '')
            + (retried ? `；另外 ${retried} 条 5 分钟后重试` : '') + `：${chatKey}`);
        } else {
          log.warn(`[reminder] 本轮未检测到发送，${batch.length} 条 5 分钟后重试：${chatKey}`);
        }
      })
      .catch((error) => {
        // 唤醒本身抛错：没有任何发送证据，按 failed 处理（允许下一次重试）
        settleAll('failed', { reason: 'wake-error', error: String(error?.message ?? error).slice(0, 200) });
        const later = Date.now() + 5 * 60 * 1000;
        let exhausted = 0;
        let rearmed = 0;
        for (const pair of batch) {
          const outcome = retryOrRearm(pair, later);
          if (outcome === 'exhausted') exhausted += 1;
          else if (outcome === 'rearmed') rearmed += 1;
        }
        const retried = batch.length - exhausted - rearmed;
        log.error(`[reminder] 唤醒出错，`
          + (exhausted ? `${exhausted} 条已停止重试` : '')
          + (exhausted && rearmed ? '，' : '')
          + (rearmed ? `${rearmed} 条周期提醒已重排下一期` : '')
          + ((exhausted || rearmed) && retried ? '，' : '')
          + (retried ? `${retried} 条 5 分钟后重试` : '')
          + ':', error?.message ?? error);
      })
      .finally(() => {
        for (const pair of batch) remindersInFlight.delete(pair.it.id);
      });
    const deferred = items.length - chosen.length;
    // 全文进日志（单条正文 ≤200 字）：先记下派发内容，播报结果在 then/catch 里补。
    log.info(`[reminder] 到点派发 ${batch.length} 条：${chatKey} ${batch.map((pair) => String(pair.it.text)).join(' / ')}`
      + (deferred > 0 ? `（另有 ${deferred} 条本轮装不进提示词，30 秒后继续派发）` : ''));
  }
}

function startProactiveLoop(agent) {
  agent.stopProactiveLoop();
  const epoch = ++agent.proactiveEpoch;
  const scopeLabel = (scope) => (scope === 'private' ? '私聊' : '群聊');
  const schedule = (scope, delay) => {
    if (epoch !== agent.proactiveEpoch) return;   // 这一轮已被 stop/restart 作废
    const timer = setTimeout(() => { tick(scope).catch(() => {}); }, delay);
    timer.unref?.();
    agent.proactiveTimers.set(scope, timer);
  };
  const tick = async (scope) => {
    if (epoch !== agent.proactiveEpoch) return;   // stop/restart 后旧 tick 直接作废
    const cfg = getConfig();
    const nowTick = Date.now();
    const window = proactiveWindowState(cfg.proactive?.activeHours, nowTick);
    // 窗口外：下一次直接排到窗口开始，不白白消耗一个间隔
    const next = window.active
      ? randInt(
        Math.max(60000, Number(cfg.proactive?.checkIntervalMinMs) || 1800000),
        Math.max(120000, Number(cfg.proactive?.checkIntervalMaxMs) || 5400000)
      )
      : Math.max(60000, window.nextActiveAt - nowTick + 1000 + Math.round(agent.random() * 10 * 60000));
    schedule(scope, next);
    if (agent.aborted || agent.paused || cfg.proactive?.enabled !== true) return;
    if (!window.active) return;
    const scopes = proactiveScopes(cfg);
    if (scope === 'group' ? !scopes.groups : !scopes.private) return;
    // 距该范围上次判定不足一个间隔就跳过：重启/另一个范围判定都不额外换来一次机会
    const minGapMs = Math.max(60000, Number(cfg.proactive?.checkIntervalMinMs) || 1800000);
    const attempts = readProactiveAttempts(PROACTIVE_STATE_FILE);
    if (cfg.proactive?.scopeMode !== 'perChat' && nowTick - attempts[scope] < minGapMs) {
      log.info(`[proactive] 跳过（${scopeLabel(scope)}）：距上次判定不足一个间隔`);
      return;
    }
    if (agent.proactiveSuppressions.size > 0) {
      log.info(`[proactive] 跳过（${scopeLabel(scope)}）：有后台任务在跑`);
      return;
    }
    if (agent.runningChats.size >= Math.max(1, Number(cfg.maxConcurrentRuns) || 2)) {
      log.info(`[proactive] 跳过（${scopeLabel(scope)}）：并发任务已满`);
      return;
    }
    if (cfg.proactive?.scopeMode === 'perChat') {
      // perChat：每个群/私聊各自判定；概率仍按会话独立掷，但每轮最多开 maxPerTick 个，
      // 避免几十个群同时命中造成刷屏。
      const candidates = selectProactiveCandidates(agent, cfg, scope);
      if (!candidates.length) {
        log.info(`[proactive] 跳过（${scopeLabel(scope)}）：没有安静下来的会话，45 分钟后再看`);
        clearTimeout(agent.proactiveTimers.get(scope));
        schedule(scope, Math.round((30 + agent.random() * 30) * 60 * 1000));
        return;
      }
      const state = readProactiveState(PROACTIVE_STATE_FILE);
      const minGapMs = Math.max(60000, Number(cfg.proactive?.checkIntervalMinMs) || 1800000);
      const maxPerTick = Math.max(1, Math.min(10, Number(cfg.proactive?.perChatMaxPerTick) || 2));
      const chance = proactiveProbability(cfg.proactive?.probability);
      let sent = 0;
      const touched = [];
      for (const chatKey of candidates) {
        if (sent >= maxPerTick) break;
        if (nowTick - Number(state.chats[chatKey] || 0) < minGapMs) continue;
        if (agent.runningChats.size >= Math.max(1, Number(cfg.maxConcurrentRuns) || 2)) break;
        touched.push(chatKey);
        if (agent.random() > chance) continue;
        sent += 1;
        log.info(`[proactive] 主动开话题（${scopeLabel(scope)}·独立） → ${chatKey}`);
        agent.wake(chatKey, { proactive: true }).catch((error) => log.error('[orchestrator] proactive 出错:', error));
      }
      // 一轮只落盘一次：群多时不要为每个候选读/写整份状态文件。
      writeProactiveChatAttempts(PROACTIVE_STATE_FILE, touched, nowTick);
      if (!sent) log.info(`[proactive] 跳过（${scopeLabel(scope)}）：本轮独立判定没有命中`);
      return;
    }
    if (agent.random() > proactiveProbability(cfg.proactive?.probability)) {
      // 摇了不发言也算把这个范围这一轮用掉；另一个范围的机会不受影响
      log.info(`[proactive] 跳过（${scopeLabel(scope)}）：这次摇到了不发言`);
      writeProactiveAttempt(PROACTIVE_STATE_FILE, scope, nowTick);
      return;
    }
    // 只在该范围里挑一个"安静且允许"的会话
    const candidates = selectProactiveCandidates(agent, cfg, scope);
    if (!candidates.length) {
      // 选中的会话都正热闹、或都在忙：这不算消耗，45 分钟后再看，别白瞎一个间隔
      log.info(`[proactive] 跳过（${scopeLabel(scope)}）：没有安静下来的会话，45 分钟后再看`);
      clearTimeout(agent.proactiveTimers.get(scope));
      schedule(scope, Math.round((30 + agent.random() * 30) * 60 * 1000));
      return;
    }
    // 真要开口了，才把该范围这一轮用掉（另一个范围仍有自己的机会）
    writeProactiveAttempt(PROACTIVE_STATE_FILE, scope, nowTick);
    const chatKey = candidates[Math.floor(agent.random() * candidates.length)];
    log.info(`[proactive] 主动开话题（${scopeLabel(scope)}） → ${chatKey}`);
    agent.wake(chatKey, { proactive: true }).catch((error) => log.error('[orchestrator] proactive 出错:', error));
  };
  const scopes = proactiveScopes(getConfig());
  // 两个范围错开启动，避免重启/保存配置后同一秒同时判定、同时开口。
  if (scopes.groups) schedule('group', 15000);
  if (scopes.private) schedule('private', 45000);
}

function selectProactiveCandidates(agent, cfg, scope) {
  const prefix = scope === 'private' ? 'private:' : 'group:';
  return proactiveCandidates({
    chatKeys: agent.store.listChats().filter((key) => String(key).startsWith(prefix)),
    cfg,
    metaOf: (chatKey) => agent.store.getChatMeta(chatKey),
    canWake: (chatKey) => canRun(chatKey),
    isRunning: (chatKey) => agent.runningChats.has(chatKey)
  });
}

export {
  fireDueReminders, fireDueScheduledWakes, maybeScheduleFollowUp, scheduleInitiativeWake, startProactiveLoop,
  startReminderLoop, startScheduledWakeTicker, stopReminderLoop
};
