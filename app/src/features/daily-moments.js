import crypto from 'node:crypto';
import fs from 'node:fs';
import { dailyWriterView } from '../core/daily-writer.js';
import path from 'node:path';
import { chatAllowed } from '../core/access.js';
import { DATA_DIR, getConfig } from '../core/config.js';
import { newTraceId, withTrace } from '../core/logger.js';
import { timeControlState } from '../core/time-control.js';
import { assertTimeAllowed, watchTimeWindow, withTimeScope } from '../core/time-gate.js';
import { cappedByTokenSaver, tokenSaverCapsOf } from '../core/token-saver.js';
import { formatClockTime, settleWithDeadline, shanghaiDayStart, todayKey } from '../core/util.js';
import { chatCompletionWithRetry, emptyUsage } from '../llm/llm.js';
import { MOMENT_PROMPT_VERSION, momentPersonaHash } from '../llm/moment-prompt.js';
import { safeFetchBinary, validateImageUrl } from '../llm/safe-fetch.js';
import { fetchWebPage } from '../llm/web-page.js';
import { webSearch } from '../llm/web-search.js';
import { DAY_MS, cleanText, dayStartFromKey, momentError } from './moment-content.js';
import { decideMoment, fabricationReason } from './moment-decision.js';
import { MOMENT_MIN_GAP_MS, normalizeMomentWindows, updateMomentPlan } from './moment-schedule.js';
import { collectMomentSnapshot, loadImageCandidate } from './moment-snapshot.js';

export { similarityReason, fabricationReason, dayRecapReason } from './moment-decision.js';

const STATE_FILE = path.join(DATA_DIR, 'daily-moments.json');

const BLOCKING_STATUSES = new Set([
  'running', 'skipped', 'publishing', 'published', 'publish-unknown', 'failed'
]);
const PUBLICATION_STATUSES = new Set(['publishing', 'published', 'publish-unknown']);
const automaticSource = (source) => source == null || ['scheduled', 'startup-catchup'].includes(source);
const automaticRecord = (record) => record.publicationSource === 'manual'
  ? false : automaticSource(record.source);

function samePublicationScope(existing, target) {
  if (target.scheduleSlotId && existing.scheduleSlotId === target.scheduleSlotId) return true;
  if (existing.dayKey !== target.dayKey) return false;
  // An unresolved external write remains a hold across both publication paths.
  if (['publishing', 'publish-unknown'].includes(existing.status)) return true;
  if (automaticRecord(existing) !== automaticRecord(target)) return false;
  return !automaticRecord(target)
    || (existing.scheduleSlotId || '') === (target.scheduleSlotId || '');
}


function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    // 状态文件坏掉时留档 .broken-<时间戳> 再回默认：直接回默认会让下一次落盘把损坏文件
    // 覆盖掉，事后无从排查（与 reminders / group-game 同口径；2026-10-12 审查）。
    if (error?.code !== 'ENOENT') {
      console.error(`[daily-moments] 读取 ${file} 失败，按默认状态处理，原文件已备份为 .broken-<时间戳>：`, error?.message ?? error);
      try { fs.renameSync(file, `${file}.broken-${Date.now()}`); } catch { /* 备份失败就留在原处 */ }
    }
    return fallback;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
}

function normalizedConfig(cfg = getConfig().dailyMoments || {}) {
  const visibility = [1, 4, 16, 64, 128].includes(Number(cfg.visibility))
    ? Number(cfg.visibility)
    : 4;
  return {
    enabled: cfg.enabled === true,
    source: ['self', 'group', 'mixed'].includes(String(cfg.source || '')) ? String(cfg.source) : 'self',
    autoPublish: cfg.autoPublish === true,
    hour: Math.min(23, Math.max(0, Number(cfg.hour) || 0)),
    minute: Math.min(59, Math.max(0, Number(cfg.minute) || 0)),
    scheduleWindows: normalizeMomentWindows(cfg.scheduleWindows),
    intervalDays: Math.min(30, Math.max(1, Math.round(Number(cfg.intervalDays) || 1))),
    startupCatchup: cfg.startupCatchup !== false,
    minMessagesPerGroup: Math.min(100, Math.max(0, Number(cfg.minMessagesPerGroup) || 0)),
    maxGroups: Math.min(50, Math.max(1, Number(cfg.maxGroups) || 12)),
    maxMessagesPerGroup: Math.min(300, Math.max(5, Number(cfg.maxMessagesPerGroup) || 80)),
    maxPromptChars: Math.min(500000, Math.max(20000, Number(cfg.maxPromptChars) || 120000)),
    allowImages: cfg.allowImages !== false,
    maxImages: Math.min(4, Math.max(0, Number(cfg.maxImages) || 0)),
    visibility,
    targetUins: (Array.isArray(cfg.targetUins) ? cfg.targetUins : [])
      .map(Number).filter(Number.isFinite).slice(0, 200),
    maxResearchCalls: Math.min(10, Math.max(0, Number(cfg.maxResearchCalls) || 0)),
    // 省 Token 模式：日说说的工具轮数也夹上限（关闭时上限为 null，原样取用户设置）。
    // ⚠️ 这里必须用**日说说自己的** cfg.maxRounds，不能借聊天模型的 api.maxRounds ——
    // 两者是不同的旋钮（日说说默认 8、聊天默认 12），换错了会让"轮次预算"多跑几轮、
    // 白烧 token（曾把 moment-publish 的用量用例跑成 180 vs 45）。
    maxRounds: Math.min(16, Math.max(2, cappedByTokenSaver(
      Number(cfg.maxRounds) || 8,
      tokenSaverCapsOf(getConfig())?.maxRounds
    )))
  };
}

export function nextDailyMomentAt(now = Date.now(), cfg = getConfig().dailyMoments || {}) {
  const c = normalizedConfig(cfg);
  const todayStart = shanghaiDayStart(now);
  const todayTarget = todayStart + (c.hour * 60 + c.minute) * 60 * 1000;
  return todayTarget > now ? todayTarget : todayTarget + DAY_MS;
}

function scheduledDayAt(now, cfg, startup) {
  const todayStart = shanghaiDayStart(now);
  const target = todayStart + (cfg.hour * 60 + cfg.minute) * 60 * 1000;
  if (now >= target) return todayKey(now);
  if (startup && cfg.startupCatchup) return todayKey(todayStart - 1);
  return '';
}

// 固定时刻模式的发送间隔：以上次成功发布为基准，满 intervalDays 天才到期。
// 没有发布记录（或间隔为 1）时视为到期；失败与跳过不重置基准，次日照常重试。
export function momentIntervalDue(now = Date.now(), cfg = getConfig().dailyMoments || {}, records = []) {
  const c = normalizedConfig(cfg);
  if (c.intervalDays <= 1) return true;
  let lastPublished = 0;
  for (const record of records || []) {
    if (!record || record.status !== 'published') continue;
    let at = Number(record.publishedAt) || Number(record.publishStartedAt) || 0;
    if (!at && record.dayKey) {
      try {
        at = dayStartFromKey(record.dayKey);
      } catch {
        at = 0;
      }
    }
    if (at > lastPublished) lastPublished = at;
  }
  if (!lastPublished) return true;
  const days = Math.round((shanghaiDayStart(now) - shanghaiDayStart(lastPublished)) / DAY_MS);
  return days >= c.intervalDays;
}

export class DailyMomentsManager {
  constructor({
    store,
    memory,
    stickers,
    onebot,
    sessions = null,
    resolveChatName = async () => '',
    emit = null,
    complete = chatCompletionWithRetry,
    search = webSearch,
    fetchPage = fetchWebPage,
    validateImage = validateImageUrl,
    fetchBinary = safeFetchBinary,
    setProactiveSuppressed = () => {},
    getLifeFeed = null,
    now = () => Date.now(),
    random = Math.random,
    log = console.log,
    stateFile = STATE_FILE
  }) {
    this.store = store;
    this.memory = memory;
    this.stickers = stickers;
    this.onebot = onebot;
    this.sessions = sessions;
    this.resolveChatName = resolveChatName;
    this.emit = typeof emit === 'function' ? emit : () => {};
    this.complete = complete;
    this.search = search;
    this.fetchPage = fetchPage;
    this.validateImage = validateImage;
    this.fetchBinary = fetchBinary;
    this.setProactiveSuppressed = setProactiveSuppressed;
    this.getLifeFeed = typeof getLifeFeed === 'function' ? getLifeFeed : (() => null);
    this.now = now;
    this.random = random;
    this.log = log;
    this.stateFile = stateFile;
    this.state = readJson(this.stateFile, { version: 1, records: [] });
    if (!Array.isArray(this.state.records)) this.state.records = [];
    if (!Array.isArray(this.state.scheduleSlots)) this.state.scheduleSlots = [];
    this.timer = null;
    this.running = null;
    this.controller = null;
    this.nextRunAt = 0;
    this.stopped = true;
    this.abortRequested = false;
    let recovered = false;
    for (const record of this.state.records) {
      if (!['running', 'publishing'].includes(record.status)) continue;
      const publishing = record.status === 'publishing';
      record.status = publishing ? 'publish-unknown' : 'interrupted';
      record.error = publishing
        ? '发布时服务中断，结果待核对，不会自动重发'
        : '生成期间服务中断，可以重新生成';
      record.endedAt = this.now();
      recovered = true;
    }
    for (const slot of this.state.scheduleSlots) {
      if (slot.status !== 'running') continue;
      const record = this.state.records.find((item) => item.scheduleSlotId === slot.id);
      slot.status = record?.status || 'interrupted';
      slot.reason = record?.error || '执行期间服务中断，未自动重试';
      recovered = true;
    }
    if (recovered) writeJson(this.stateFile, this.state);
  }

  start({ startup = true } = {}) {
    this.stop();
    this.abortRequested = false;
    const cfg = normalizedConfig();
    if (!cfg.enabled) return;
    const target = shanghaiDayStart(this.now()) + (cfg.hour * 60 + cfg.minute) * 60000;
    this.fixedSkipDay = !cfg.startupCatchup && this.now() >= target ? todayKey(this.now()) : '';
    this.#updatePlan(cfg, startup);
    this.stopped = false;
    this.#schedule(15000, startup);
  }

  reconfigure() {
    if (normalizedConfig().enabled) this.start({ startup: false });
    else {
      this.stop();
      void this.abort();
    }
  }

  stop() {
    this.stopped = true;
    this.scheduleVersion = (this.scheduleVersion || 0) + 1;
    clearTimeout(this.timer);
    this.timer = null;
    this.nextRunAt = 0;
  }

  abort(timeoutMs = 5000) {
    const running = this.running;
    this.abortRequested = true;
    this.controller?.abort(momentError('MOMENT_STOPPED', '每日动态已停止'));
    if (!running) return Promise.resolve();
    return settleWithDeadline([running], timeoutMs);
  }

  status() {
    const cfg = normalizedConfig();
    const slots = this.state.scheduleSlots;
    const nextSlot = slots.find((slot) => slot.status === 'pending');
    return {
      enabled: cfg.enabled,
      running: Boolean(this.running),
      task: this.task || null,
      intervalDays: cfg.intervalDays,
      nextRunAt: !cfg.enabled ? 0 : cfg.scheduleWindows
        ? (nextSlot ? Math.max(nextSlot.at, this.nextRunAt || 0) : 0)
        : (this.nextRunAt || nextDailyMomentAt(this.now(), cfg)),
      scheduleMode: cfg.scheduleWindows ? 'windows' : 'fixed',
      scheduleSlots: cfg.scheduleWindows
        ? slots.filter((slot) => slot.endAt >= shanghaiDayStart(this.now())).map((slot) => ({ ...slot }))
        : [],
      lastScheduleCheck: this.state.lastScheduleCheck || null,
      latest: this.state.records[0] || null,
      records: this.state.records.slice(0, 14)
    };
  }

  async runNow({
    dayKey = todayKey(this.now()),
    publish = false,
    force = false,
    confirmDuplicateRisk = false
  } = {}) {
    return this.run({
      dayKey,
      publish,
      force,
      confirmDuplicateRisk,
      source: publish ? 'manual-publish' : 'manual-preview'
    });
  }

  async run(options = {}) {
    return this.#exclusive('generate', () => this.#run(options));
  }

  async #exclusive(task, execute) {
    if (this.running) throw momentError('MOMENT_BUSY', '已有动态任务正在执行，请等待完成');
    // 「核对 / 确认结果 / 编辑草稿」都是本地操作：编辑不在活跃时段也应该能做
    //（否则管理员只能等窗口，草稿会被卡住 —— 2026-10-24 审查 P2）。
    if (!['reconcile', 'resolve-record', 'edit-draft'].includes(task)) assertTimeAllowed('');
    this.setProactiveSuppressed(true);
    this.task = task;
    this.running = Promise.resolve().then(execute).finally(() => {
      this.running = null;
      this.controller = null;
      this.task = null;
      this.setProactiveSuppressed(false);
      this.emit('daily-moments-status', this.status());
    });
    this.emit('daily-moments-status', this.status());
    return this.running;
  }

  #schedule(delay, startup = false, targetAt = 0) {
    clearTimeout(this.timer);
    if (this.stopped) return;
    const wait = Math.max(1000, Number(delay) || 1000);
    const version = this.scheduleVersion;
    this.nextRunAt = Number(targetAt) || (this.now() + wait);
    this.timer = setTimeout(() => {
      withTrace(newTraceId(), () => this.#tick(startup, version)).catch((error) => {
        this.log('[daily-moments] scheduler error:', error);
        if (!this.stopped && version === this.scheduleVersion) this.#schedule(60000);
      });
    }, wait);
    this.timer.unref?.();
  }

  async #tick(startup, version) {
    if (this.stopped || version !== this.scheduleVersion) return;
    const cfg = normalizedConfig();
    if (!cfg.enabled) return;
    if (cfg.scheduleWindows) return this.#tickWindows(cfg, startup, version);
    const timeState = timeControlState(getConfig().timeControl, '', this.now());
    if (!timeState.active) {
      this.deferredDay ||= scheduledDayAt(this.now(), cfg, startup);
      this.#schedule(timeState.nextActiveAt ? timeState.nextActiveAt - this.now() + 1 : 60000);
      return;
    }
    // 暂停/观察期间不跑：run() 要等模型返回后才在发布闸门抛 MOMENT_INACTIVE，而那个错误
    // 会被记成 failed 并进入阻断集合 —— 当天剩下的定时轮次全被挡掉（白花一次模型调用）。
    // 每分钟再检查一次，恢复后由正常的到期判定决定补发还是等下一个点。
    const runtime = getConfig().runtime || {};
    if (runtime.mode !== 'active' || runtime.paused) {
      // 不要在这里钉 deferredDay：暂停跨天后它会把"旧的一天"带进恢复后的运行。
      // 恢复时由 scheduledDayAt 重新判断（当天已过点就补发当天，未到点就等）；
      // startup 要继续传，否则启动时暂停会把"昨天错过点"的启动补发吞掉。
      this.#schedule(60000, startup);
      return;
    }
    if (cfg.enabled) {
      const dayKey = this.deferredDay || scheduledDayAt(this.now(), cfg, startup);
      this.deferredDay = '';
      const draft = dayKey && !cfg.autoPublish
        ? this.state.records.find((record) => record.dayKey === dayKey && record.status === 'preview')
        : null;
      const blocked = dayKey && (this.#blockingRecord({ dayKey, source: 'scheduled' }) || draft);
      if (dayKey && (blocked || dayKey === this.fixedSkipDay)) {
        this.#scheduleCheck({
          dayKey, status: blocked ? 'blocked' : 'missed',
          reason: blocked ? `定时任务已处理或发布结果待核对：${blocked.status}` : '启动时已错过固定时刻，未开启补跑',
          recordId: blocked?.id || ''
        });
      } else if (dayKey && !momentIntervalDue(this.now(), cfg, this.state.records)) {
        this.#scheduleCheck({
          dayKey, status: 'waiting',
          reason: `未到发送间隔（每 ${cfg.intervalDays} 天）`
        });
      } else if (dayKey) {
        try {
          await this.run({ dayKey, publish: cfg.autoPublish === true, source: startup ? 'startup-catchup' : 'scheduled' });
        } catch (error) {
          // MOMENT_BUSY（腾讯侧忙）与 TIME_CONTROL_INACTIVE 同样要"保持到期"：
          // 丢了 deferredDay 就等于跳过今天（窗口模式本来就把它判 pending，
          // 固定时刻模式却直接放走 —— 2026-10-10 审查 C3）。
          if (error?.code === 'TIME_CONTROL_INACTIVE' || error?.code === 'MOMENT_BUSY') this.deferredDay = dayKey;
          else this.log('[daily-moments] run failed:', error);
        }
      }
    }
    if (!this.stopped && version === this.scheduleVersion) {
      const next = this.deferredDay
        ? timeControlState(getConfig().timeControl, '', this.now()).nextActiveAt || this.now() + 60000
        : nextDailyMomentAt(this.now(), cfg);
      this.#schedule(
        Math.min(next - this.now() + 1000, 60 * 60 * 1000),
        false,
        next
      );
    }
  }

  #blockingRecord(target, publishingOnly = false) {
    return this.state.records.find((record) =>
      record.id !== target.id
      && samePublicationScope(record, target)
      && (publishingOnly ? PUBLICATION_STATUSES : BLOCKING_STATUSES).has(record.status));
  }

  #scheduleCheck(check) {
    this.state.lastScheduleCheck = { ...check, at: this.now() };
    writeJson(this.stateFile, this.state);
    this.emit('daily-moments-status', this.status());
  }

  #updatePlan(cfg, startup = false) {
    if (updateMomentPlan(this.state.scheduleSlots, cfg.scheduleWindows, this.now(), this.random, {
      startup, catchup: cfg.startupCatchup
    })) writeJson(this.stateFile, this.state);
  }

  #interruptSlot(slot) {
    const record = this.state.records.find((item) => item.scheduleSlotId === slot.id);
    slot.status = record?.status && record.status !== 'running' ? record.status : 'interrupted';
    slot.recordId = record?.id || '';
    slot.reason = record?.error || '执行已停止';
    writeJson(this.stateFile, this.state);
  }

  async #tickWindows(cfg, startup, version) {
    this.#updatePlan(cfg);
    const pending = this.state.scheduleSlots.filter((slot) => slot.status === 'pending');
    const slot = pending.find((item) => item.at <= this.now());
    if (slot) {
      const root = getConfig();
      const time = timeControlState(root.timeControl, '', this.now());
      const unresolved = this.state.records.find((record) =>
        ['publishing', 'publish-unknown'].includes(record.status));
      const lastAttempt = this.state.records.reduce((latest, record) =>
        Math.max(latest, Number(record.publishStartedAt) || Number(record.publishedAt) || 0), 0);
      const reason = this.running ? '其他动态任务正在执行'
        : root.runtime?.mode !== 'active' || root.runtime?.paused ? '机器人处于观察或暂停状态'
        : !time.active ? '等待活跃时间'
        : unresolved ? '存在发布结果待核对的动态'
        : this.now() - lastAttempt < MOMENT_MIN_GAP_MS ? '等待发布间隔（5 分钟）'
        : '';
      if (reason) {
        if (slot.reason !== reason) {
          slot.reason = reason;
          this.#scheduleCheck({ dayKey: slot.dayKey, slotId: slot.id, status: 'waiting', reason });
        }
      } else {
        slot.status = 'running';
        slot.reason = '';
        writeJson(this.stateFile, this.state);
        try {
          const result = await this.run({
            // 用槽位自己的 dayKey：跨午夜的槽在 0 点后执行时，todayKey 已是新的一天，
            // 查重/记录会挂错日期（2026-10-10 审查 C4）
            dayKey: slot.dayKey, publish: cfg.autoPublish === true,
            source: startup ? 'startup-catchup' : 'scheduled', scheduleSlot: { ...slot }
          });
          // 停机/重排后旧 tick 不能再把 slot 写回 running 或覆盖新一代计划。
          if (this.stopped || version !== this.scheduleVersion) return this.#interruptSlot(slot);
          slot.status = result.record.status;
          slot.recordId = result.record.id;
          slot.reason = result.record.error || result.record.reason || '';
        } catch (error) {
          if (this.stopped || version !== this.scheduleVersion) return this.#interruptSlot(slot);
          const record = this.state.records.find((item) => item.scheduleSlotId === slot.id);
          // 错误码优先于记录状态：被时间控制/忙碌打断时必须回 pending（窗口还开着就该再试），
          // 而 #run 已经把记录写成 'deferred' —— 那个值不在任何恢复分支里，计划会被静默吞掉（2026-10-13 全项目审查 P2-2）。
          slot.status = ['MOMENT_BUSY', 'TIME_CONTROL_INACTIVE'].includes(error.code)
            ? 'pending'
            : (record?.status || 'failed');
          slot.recordId = record?.id || '';
          slot.reason = cleanText(error?.message ?? error, 1000);
        }
        this.#scheduleCheck({ dayKey: slot.dayKey, slotId: slot.id, status: slot.status, reason: slot.reason, recordId: slot.recordId });
      }
    }
    if (!this.stopped && version === this.scheduleVersion) {
      const next = this.state.scheduleSlots.find((item) => item.status === 'pending');
      const nextAt = next ? (next.at <= this.now() ? Math.min(next.endAt, this.now() + 30000) : next.at) : this.now() + 3600000;
      this.#schedule(Math.min(3600000, nextAt - this.now()), false, nextAt);
    }
  }

  #saveRecord(record) {
    const index = this.state.records.findIndex((item) => item.id === record.id);
    if (index >= 0) this.state.records[index] = record;
    else this.state.records.unshift(record);
    this.state.records = this.state.records.slice(0, 90);
    writeJson(this.stateFile, this.state);
    this.emit('daily-moments-status', this.status());
  }

  async #run({
    dayKey = todayKey(this.now()),
    publish = true,
    force = false,
    confirmDuplicateRisk = false,
    source = 'scheduled',
    scheduleSlot = null
  } = {}) {
    const cfg = normalizedConfig();
    dayStartFromKey(dayKey);
    const automatic = automaticSource(source);
    const previous = (publish || automatic) && this.#blockingRecord({
      dayKey, source, scheduleSlotId: scheduleSlot?.id || ''
    }, !automatic);
    if (previous && publish && force && !confirmDuplicateRisk) {
      throw momentError(
        'MOMENT_DUPLICATE_CONFIRMATION_REQUIRED',
        '该日期可能已经发布；重新运行需明确确认重复发布风险'
      );
    }
    const allowManualDuplicate = !automatic && publish && force && confirmDuplicateRisk;
    if (previous && !allowManualDuplicate) {
      return { ok: true, alreadyAttempted: true, record: previous };
    }
    if (publish && getConfig().runtime?.mode !== 'active') {
      throw new Error('当前不是 active 模式，禁止自动发布说说');
    }

    const record = {
      id: crypto.randomUUID(),
      dayKey,
      source,
      scheduleSlotId: scheduleSlot?.id || '',
      scheduleAt: scheduleSlot?.at || 0,
      scheduleEndAt: scheduleSlot?.endAt || 0,
      promptVersion: MOMENT_PROMPT_VERSION,
      personaHash: momentPersonaHash(getConfig().persona, this.onebot?.selfNickname || ''),
      accountId: String(this.onebot.selfId || ''),
      publishAttempted: false,
      status: 'running',
      startedAt: this.now(),
      endedAt: 0,
      groupCount: 0,
      groupSummaries: [],
      decision: '',
      reason: '',
      content: '',
      imageIds: [],
      imageCount: 0,
      imageErrors: [],
      researchCalls: 0,
      tid: '',
      usage: emptyUsage(),
      model: '',
      error: ''
    };
    this.#saveRecord(record);
    this.controller = new AbortController();
    if (this.abortRequested) this.controller.abort(momentError('MOMENT_STOPPED', '每日动态已停止'));
    const releaseTimeGuard = watchTimeWindow((error) => this.controller?.abort(error), '');
    let releaseGroupGuards = () => {};
    const timeout = setTimeout(() => this.controller?.abort(new Error('Daily moments run timed out')), 10 * 60 * 1000);
    timeout.unref?.();
    const windowTimeout = scheduleSlot ? setTimeout(() => this.controller?.abort(
      momentError('MOMENT_WINDOW_EXPIRED', '已超过允许发布时间范围，本次未发布')
    ), Math.max(1, scheduleSlot.endAt - this.now())) : null;
    windowTimeout?.unref?.();
    let session = null;

    try {
      const snapshot = await collectMomentSnapshot(this, dayKey, cfg);
      const timeScopes = ['', ...snapshot.groups.map((group) => group.chatKey)];
      releaseGroupGuards = watchTimeWindow((error) => this.controller?.abort(error), timeScopes);
      this.controller.signal.throwIfAborted();
      record.groupCount = snapshot.groups.length;
      record.contentSource = snapshot.source;
      if (!snapshot.groups.length && snapshot.source !== 'self') {
        Object.assign(record, {
          status: 'skipped',
          decision: 'skip',
          reason: '当天没有达到条件的群聊记录',
          endedAt: this.now()
        });
        this.#saveRecord(record);
        return { ok: true, record };
      }

      session = this.sessions?.create({
        chatKey: 'system:daily-moments',
        trigger: 'daily-moments',
        triggerSummary: `${dayKey} 每日动态`
      }) || null;
      if (session) {
        record.sessionId = session.id;
        session.chatName = '每日动态';
        session.model = dailyWriterView(getConfig()).model;
        session.conversationMode = 'legacy';
      }

      const modelResult = await withTimeScope(timeScopes, () =>
        decideMoment(this, snapshot, cfg, session, this.controller.signal)
      );
      record.groupSummaries = modelResult.decision.groupSummaries;
      record.decision = modelResult.decision.decision;
      record.reason = modelResult.decision.reason;
      record.content = modelResult.decision.content;
      record.imageIds = modelResult.decision.imageIds;
      record.researchCalls = modelResult.researchCalls;
      record.researchSources = modelResult.researchSources;
      record.usage = modelResult.usage;
      record.model = modelResult.model;
      record.personaHash = modelResult.personaHash;
      record.imageRefs = record.imageIds.map((id) => {
        const candidate = snapshot.imageMap.get(id);
        const { prepared, fallbackUrl, ...ref } = candidate;
        return ref;
      });
      record.imageCount = record.imageIds.length;

      if (!publish) {
        record.status = 'preview';
        record.endedAt = this.now();
        this.#saveRecord(record);
        this.#finishSession(session, record);
        return { ok: true, preview: true, record };
      }
      if (record.decision !== 'publish' || !record.content) {
        record.status = 'skipped';
        record.endedAt = this.now();
        this.#saveRecord(record);
        this.#finishSession(session, record);
        return { ok: true, record };
      }

      const result = await this.#publishRecord(record, snapshot, this.controller.signal, {
        force,
        confirmDuplicateRisk
      });
      this.#finishSession(session, record);
      return result;
    } catch (error) {
      if (record.status !== 'publish-unknown') {
        record.status = error?.code === 'MOMENT_WINDOW_EXPIRED' ? 'missed'
          : error?.code === 'MOMENT_STOPPED' ? 'interrupted'
            : error?.code === 'TIME_CONTROL_INACTIVE' ? 'deferred' : 'failed';
        if (session) {
          record.usage = { ...session.usage };
          record.model = session.model || record.model;
        }
        record.error = cleanText(error?.message ?? error, 1000);
        record.endedAt = this.now();
        this.#saveRecord(record);
      }
      this.#finishSession(session, record, error);
      throw error;
    } finally {
      releaseTimeGuard();
      releaseGroupGuards();
      clearTimeout(timeout);
      clearTimeout(windowTimeout);
    }
  }

  #assertPublishAllowed(record, signal) {
    signal?.throwIfAborted();
    assertTimeAllowed(['', ...(record.groupSummaries || []).map((group) => group.chatKey)]);
    const cfg = getConfig();
    if (automaticRecord(record) && record.scheduleSlotId) {
      const slot = this.state.scheduleSlots.find((item) => item.id === record.scheduleSlotId);
      const window = cfg.dailyMoments?.scheduleWindows?.find((item) =>
        `${item.start}-${item.end}` === slot?.windowKey);
      if (!window || slot.index >= window.count) {
        throw momentError('MOMENT_SCHEDULE_CHANGED', '本次计划已取消或修改，未发布');
      }
      if (this.now() >= record.scheduleEndAt) {
        throw momentError('MOMENT_WINDOW_EXPIRED', '已超过允许发布时间范围，本次未发布');
      }
    }
    if (cfg.runtime?.mode !== 'active' || cfg.runtime?.paused) {
      throw momentError('MOMENT_INACTIVE', '机器人处于观察或暂停状态，禁止发布');
    }
    if (['scheduled', 'startup-catchup'].includes(record.source) && cfg.dailyMoments?.enabled !== true) {
      throw momentError('MOMENT_DISABLED', '每日动态已关闭，取消本次自动发布');
    }
    if (record.accountId && record.accountId !== String(this.onebot.selfId || '')) {
      throw momentError('MOMENT_ACCOUNT_CHANGED', 'QQ 登录账号已改变，请重新生成草稿');
    }
    if (record.promptVersion !== MOMENT_PROMPT_VERSION
      || record.personaHash !== momentPersonaHash(cfg.persona, this.onebot?.selfNickname || '')) {
      throw momentError('MOMENT_PERSONA_CHANGED', '草稿的人设或提示词已过期，请按当前设置重新生成');
    }
    if ((record.groupSummaries || []).some((group) => !chatAllowed(group.chatKey, cfg))) {
      throw momentError('MOMENT_SOURCE_CHANGED', '素材会话已移出白名单，请重新生成');
    }
  }

  async #publishRecord(record, snapshot, signal, {
    force = false,
    confirmDuplicateRisk = false
  } = {}) {
    this.#assertPublishAllowed(record, signal);
    const blocked = this.#blockingRecord(record, true);
    if (blocked && force && !confirmDuplicateRisk) {
      throw momentError(
        'MOMENT_DUPLICATE_CONFIRMATION_REQUIRED',
        '该日期可能已经发布；发布草稿需明确确认重复发布风险'
      );
    }
    if (blocked && !(force && confirmDuplicateRisk)) {
      return { ok: true, alreadyAttempted: true, record: blocked };
    }
    const cfg = normalizedConfig();
    const imageSources = [];
    record.imageErrors = [];
    for (const imageId of cfg.allowImages ? record.imageIds.slice(0, cfg.maxImages) : []) {
      try {
        const prepared = await loadImageCandidate(this, snapshot, imageId, signal);
        if (prepared?.uploadSource) imageSources.push(prepared.uploadSource);
        else record.imageErrors.push(`${imageId}: 图片来源已失效，本次不配此图`);
      } catch (error) {
        if (signal?.aborted) throw signal.reason;
        record.imageErrors.push(`${imageId}: ${cleanText(error?.message ?? error, 240)}`);
      }
    }
    const duplicate = await this.#findDuplicate(record.content, signal);
    if (duplicate) {
      Object.assign(record, {
        status: 'published', tid: String(duplicate.tid),
        deduplicated: true, endedAt: this.now(), error: ''
      });
      this.#saveRecord(record);
      return { ok: true, deduplicated: true, record };
    }

    this.#assertPublishAllowed(record, signal);
    const latestCfg = normalizedConfig();
    const images = latestCfg.allowImages ? imageSources.slice(0, latestCfg.maxImages) : [];
    Object.assign(record, {
      status: 'publishing', publishAttempted: true, publishStartedAt: this.now(),
      imageCount: images.length, visibility: latestCfg.visibility, error: ''
    });
    this.#saveRecord(record);
    try {
      const result = await this.#publishMoment(record.content, images, latestCfg, signal);
      if (typeof result?.tid !== 'string' || !result.tid.trim()) {
        throw momentError('MOMENT_PUBLISH_UNKNOWN', 'Qzone 未返回说说 ID，发布结果待核对', 502);
      }
      Object.assign(record, {
        status: 'published', tid: result.tid, endedAt: this.now(), publishedAt: this.now()
      });
      this.#saveRecord(record);
      return { ok: true, record };
    } catch (error) {
      // ⚠️ 只有**结果不确定**的失败才记 publish-unknown（超时 / 无 tid / 发送中重启 ——
      // 见 docs/DAILY_MOMENTS.md 那张表）。协议端**明确拒绝**（OneBotActionError 带
      // outcome:'failed' 与 retcode，如 retcode=100）是有确定答复的：这条根本没发出去，
      // 记成待核对会让 unresolved 挡住**所有**后续时段，直到人工去点 resolveRecord()
      //（2026-10-04 全面复审 P2：一个明确的拒绝就能把整条排期卡死）。
      const definite = error?.outcome === 'failed'
        || (error?.retcode !== undefined && error?.retcode !== null && error?.retcode !== '');
      record.status = definite ? 'failed' : 'publish-unknown';
      record.error = cleanText(error?.message ?? error, 1000);
      record.endedAt = this.now();
      this.#saveRecord(record);
      throw error;
    }
  }

  /** 编辑预览草稿的正文（发布前的人工修正）。只允许 preview+publish 决策的草稿。 */
  async editDraft(id, { content } = {}) {
    return this.#exclusive('edit-draft', async () => {
      const record = this.state.records.find((item) => item.id === id);
      if (!record) throw momentError('MOMENT_NOT_FOUND', '草稿不存在', 404);
      if (record.status !== 'preview' || record.decision !== 'publish') {
        throw momentError('MOMENT_NOT_DRAFT', '只有待发布的草稿可以编辑', 409);
      }
      const text = String(content ?? '').trim();
      if (!text) throw momentError('MOMENT_DECISION_INVALID', '正文不能为空', 422);
      if (text.length > 2000) throw momentError('MOMENT_DECISION_INVALID', '正文太长（上限 2000 字）', 422);
      // 先校验、后赋值：record 是内存里同一个对象，旧实现先写 record.content 再校验，
      // 校验失败只抛错不落盘 —— 但内存已经是违规正文，之后直接点发布就会把它发出去
      //（2026-10-24 审查 P1）。
      if (record.contentSource === 'self') {
        const fabricated = fabricationReason(text);
        if (fabricated) {
          throw momentError('MOMENT_DECISION_INVALID', `编辑后的正文${fabricated}，self 模式不发现实行动断言`, 422);
        }
      }
      record.content = text;
      record.editedAt = this.now();
      record.editedBy = 'manual';
      this.#saveRecord(record);
      return { ok: true, record };
    });
  }

  async publishDraft(id, {
    force = false,
    confirmDuplicateRisk = false
  } = {}) {
    return this.#exclusive('publish-draft', async () => {
      // 停机/停用收尾期间不再发起新的 Qzone 写：否则进程被杀后记录会停在 publishing 变成 unknown。
      if (this.abortRequested) throw momentError('MOMENT_STOPPED', '服务正在停止，本次发布已取消', 409);
      const record = this.state.records.find((item) => item.id === id);
      if (!record) throw momentError('MOMENT_NOT_FOUND', '草稿不存在', 404);
      if (PUBLICATION_STATUSES.has(record.status)) {
        return { ok: true, alreadyAttempted: true, record };
      }
      if (record.status !== 'preview' || record.decision !== 'publish' || !record.content?.trim()) {
        throw momentError('MOMENT_NOT_DRAFT', '这不是可发布的草稿，请重新生成');
      }
      // 发布前再判一次事实边界：旧实现只在编辑入口校验，内存被绕过（或手改记录）后
      // 违规正文仍能直接发出去（2026-10-24 审查 P1）。
      if (record.contentSource === 'self') {
        const fabricated = fabricationReason(record.content);
        if (fabricated) {
          throw momentError('MOMENT_DECISION_INVALID', `这份草稿${fabricated}，self 模式不发现实行动断言；请编辑后再发布`, 422);
        }
      }
      record.publicationSource = 'manual';
      this.controller = new AbortController();
      const scopes = ['', ...record.groupSummaries.map((group) => group.chatKey)];
      const release = watchTimeWindow((error) => this.controller?.abort(error), scopes);
      try {
        const snapshot = { imageMap: new Map((record.imageRefs || []).map((ref) => [ref.id, { ...ref }])) };
        return await this.#publishRecord(record, snapshot, this.controller.signal, {
          force,
          confirmDuplicateRisk
        });
      } catch (error) {
        if (!record.publishAttempted) {
          record.error = cleanText(error?.message ?? error, 1000);
          this.#saveRecord(record);
        }
        throw error;
      } finally {
        release();
      }
    });
  }

  async reconcile(id) {
    return this.#exclusive('reconcile', async () => {
      const record = this.state.records.find((item) => item.id === id);
      if (!record) throw momentError('MOMENT_NOT_FOUND', '记录不存在', 404);
      if (record.status === 'published') return { ok: true, matched: true, record };
      if (record.status !== 'publish-unknown' || !record.content) {
        throw momentError('MOMENT_NOT_UNCERTAIN', '该记录无需核对发布结果');
      }
      if (record.accountId && record.accountId !== String(this.onebot.selfId || '')) {
        throw momentError('MOMENT_ACCOUNT_CHANGED', '请使用发布时的 QQ 账号核对');
      }
      const found = await this.#findDuplicate(record.content);
      if (found) {
        Object.assign(record, { status: 'published', tid: String(found.tid), error: '', reconciledAt: this.now() });
        const slot = this.state.scheduleSlots.find((item) => item.id === record.scheduleSlotId);
        if (slot) {
          Object.assign(slot, { status: 'published', recordId: record.id, reason: '已在空间核对到发布结果' });
        }
        this.#saveRecord(record);
      }
      return { ok: true, matched: Boolean(found), record };
    });
  }

  /**
   * 人工终局：reconcile 只能靠"到空间里找到那条说说"来收敛，找不到时记录会一直停在
   * publish-unknown，#tickWindows 的 unresolved 检查会把**所有**时段的发布全部挡住，
   * 且记录没有保留期清理——等于功能无限期停摆。这里给管理员一个明确出口：
   *   missed → publish-missed（确认没发出去：解除阻断，同天允许重新发布）
   *   sent   → published（确认已发出：保持"这条已发布"的阻断语义，不会重发）
   * 只处理 publish-unknown / publishing 两种未决状态；必须由控制台带 confirm 调用。
   */
  async resolveRecord(id, { result = '' } = {}) {
    return this.#exclusive('resolve-record', async () => {
      const record = this.state.records.find((item) => item.id === id);
      if (!record) throw momentError('MOMENT_NOT_FOUND', '记录不存在', 404);
      if (!['publishing', 'publish-unknown'].includes(record.status)) {
        throw momentError('MOMENT_NOT_UNCERTAIN', '该记录无需人工核对', 409);
      }
      if (result === 'missed') {
        Object.assign(record, { status: 'publish-missed', error: '', resolvedAt: this.now() });
      } else if (result === 'sent') {
        Object.assign(record, { status: 'published', error: '', resolvedAt: this.now() });
      } else {
        throw momentError('MOMENT_RESOLVE_RESULT', 'result 必须是 missed（确认没发出去）或 sent（确认已发出）', 400);
      }
      const slot = this.state.scheduleSlots.find((item) => item.id === record.scheduleSlotId);
      if (slot) {
        Object.assign(slot, {
          status: record.status, recordId: record.id,
          reason: result === 'missed' ? '人工确认未发出，已解除待核对' : '人工确认已发出'
        });
      }
      this.#saveRecord(record);
      return { ok: true, record };
    });
  }

  #finishSession(session, record, error = null) {
    if (!session || !this.sessions?.current?.has(session.id)) return;
    session.usage = { ...record.usage };
    session.model = record.model || session.model;
    session.finishReason = record.reason || record.status;
    session.outcome = {
      sent: record.status === 'published' ? 1 : 0,
      finishReason: session.finishReason
    };
    if (record.status === 'published') {
      session.sent.push({
        type: 'qzone',
        text: record.content,
        at: formatClockTime(record.endedAt || this.now())
      });
    }
    if (error) session.error = cleanText(error?.message ?? error, 1000);
    this.sessions.update(session.id);
    this.sessions.finish(session.id, error ? 'error' : (record.status === 'published' ? 'done' : 'noreply'));
    this.emit('session-end', { sessionId: session.id, chatKey: session.chatKey });
  }

  async #findDuplicate(content, signal) {
    // 查重只是二次保险：协议端读不到列表（接口结构不稳定/未实现）时跳过，
    // 不阻断发布；同一 dayKey 是否已发过由发布闸门 #blockingRecord 把关。
    let data = null;
    try {
      data = typeof this.onebot.getQzoneMoments === 'function'
        ? await this.onebot.getQzoneMoments({ num: 30, signal })
        : await this.onebot.call('get_qzone_msg_list', { pos: 0, num: 30 }, 30000, signal);
    } catch (error) {
      console.log('[daily-moments] 空间列表读取失败，跳过查重继续发布：', error?.message ?? error);
      return null;
    }
    if (!Array.isArray(data?.msglist)) {
      console.log('[daily-moments] 空间列表结构异常，视为无历史说说继续发布');
      return null;
    }
    const target = cleanText(content, 1000);
    return data.msglist.find((item) =>
      item?.tid && cleanText(item.content, 1000) === target) || null;
  }

  async #publishMoment(content, images, cfg, signal) {
    if (typeof this.onebot.sendQzoneMoment === 'function') {
      return this.onebot.sendQzoneMoment(content, {
        images,
        ugcRight: cfg.visibility,
        targetUins: cfg.targetUins,
        signal
      });
    }
    const params = {
      content,
      images,
      ugc_right: cfg.visibility
    };
    if ([16, 128].includes(cfg.visibility)) params.target_uins = cfg.targetUins;
    return this.onebot.call('send_qzone_msg', params, 90000, signal);
  }
}
