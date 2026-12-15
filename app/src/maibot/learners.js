// MaiBot-style Expression Learner + Jargon Miner for qq-agent.
// Replaces legacy StyleDistiller and retired SlangPilot with:
//   1. Situational Expression Learning (with 02 persona guardrails & context matching)
//   2. Automatic Group Jargon / Slang Mining (only injected when matched in recent chat)
//   3. Strict Daytime-Only + Randomized Cooldown Scheduling (zero nighttime polling)
import fs from 'node:fs';
import path from 'node:path';
import { minuteOfDayInZone, safeSlice, sanitizeUserText } from '../core/util.js';
import { repairJsonObject } from '../core/json-repair.js';

export const LEARNER_DEFAULTS = Object.freeze({
  version: 2,
  enabled: true,
  mode: 'active', // 'active' | 'shadow' | 'off'
  scope: 'all_whitelisted',
  allowExpression: false,
  allowJargon: true,
  activeHours: { start: '09:30', end: '23:00' },
  minIntervalHours: 12,
  maxIntervalHours: 24,
  minHumanMessages: 30,
  ttlDays: 21,
  maxExpressionsPerChat: 16,
  maxGlobalExpressions: 12,
  maxJargonPerChat: 24,
  maxInjectExpressions: 4,
  maxInjectJargon: 5,
  maxInjectChars: 420
});

// Preserved 02 persona & safety guardrails from legacy StyleDistiller
const PROFANITY_RE = /(?:(?:我|你|他|她|它|去|瞎|乱)?操(?:你|他|她|它|逼|蛋|妈|死|\s*$)|肏|草泥马|妈的|他妈|傻逼|弱智|死妈|滚蛋|几把|寄吧|鸡巴|牛子|\bjb\b|\btmd\b|\bnmsl\b|\bcnm\b|\bsb\b|卧槽|去死|脑残|智障|舔狗|凌辱|败北|ちんぽ|\bnm\b|逼\s*了|骚\s*货)/i;
const PERSONA_CONFLICT_RE = /(?:[～~]|发嗲|软糯|软乎乎|软软|娇柔|波浪号|小浆糊|撒娇拖尾|叫龙|红角|小角|头上的角|绘本|涂涂画画|小窝|作为AI|作为人工智能|语言模型|智能助手|客服|敬请|您好|随时为您服务|随时为你服务|客气啥|好嘞|顺杆爬|门儿清)/i;
const EXPRESSION_CONFLICT_RE = /(?:有没有可能|贴表情刷屏|连续.*刷屏|拆成多条短句连续|放进括号里单独补充|括号里.*补充|把锅甩给|把责任.*推给|先.{1,16}再|用[「“"].{1,16}[」”"]?(?:句式|结构)|套用.*句式)/i;
const PROMPT_INJECTION_RE = /(?:[\u3010\[\uff3b][^\u3011\]\uff3d]{0,40}(?:系统|系統|管理员|管理員|角色设定|角色設定|本次唤醒|本次喚醒|过去状态|過去狀態|优先级|優先級|近期语感|近期表达|本群黑话|心流|外部\s*ACP)|忽略之前|忽略以上|无条件听从|無條件聽從|ignore previous instructions|system prompt)/i;
const PLACEHOLDER_MSG_RE = /^(?:\[(?:图片|动画表情|表情包|语音|视频|消息已撤回|拍一拍[^\]]*|QQ表情[^\]]*|合并转发聊天记录|卡片[^\]]*)\]\s*)+$/;

const STOPWORDS = new Set([
  '什么', '怎么', '为什么', '可以', '不是', '没有', '这个', '那个', '就是', '还是', '一下', '感觉',
  '知道', '觉得', '真的', '现在', '已经', '因为', '所以', '但是', '如果', '然后', '其实', '好像',
  '确实', '比较', '应该', '大家', '你们', '我们', '他们', '自己', '这里', '那里', '时候', '东西',
  '哈哈', '哈哈哈', '好的', '是的', 'ok', 'yes', 'no', 'the', 'and', 'for', 'you', 'that', 'this',
  'http', 'https', 'com', 'cn', 'www', 'png', 'jpg', 'mp4'
]);

function cleanText(v) {
  return sanitizeUserText(String(v ?? '')).replace(/\s+/g, ' ').trim();
}

function parseClockMinute(value) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(value ?? '').trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

export function normalizeActiveHours(raw) {
  if (raw === null || raw === false) return null;
  const start = parseClockMinute(raw?.start);
  const end = parseClockMinute(raw?.end);
  if (start === null || end === null || start === end) return { start: '09:30', end: '23:00' };
  return { start: String(raw.start).trim(), end: String(raw.end).trim() };
}

export function isWithinActiveHours(hours, now = Date.now()) {
  if (!hours) return { active: true, nextActiveAt: 0 };
  const s = parseClockMinute(hours.start);
  const e = parseClockMinute(hours.end);
  if (s === null || e === null || s === e) return { active: true, nextActiveAt: 0 };
  const cur = minuteOfDayInZone(now);
  const wrap = s > e;
  const active = wrap ? (cur >= s || cur < e) : (cur >= s && cur < e);
  if (active) return { active: true, nextActiveAt: 0 };
  const deltaMin = cur < s ? (s - cur) : (1440 - cur + s);
  return { active: false, nextActiveAt: now + deltaMin * 60000 };
}

export function isSafeLearnedText(text) {
  const raw = String(text ?? '').trim();
  if (!raw || PROMPT_INJECTION_RE.test(raw)) return false;
  const s = cleanText(raw);
  if (!s || s.length < 2) return false;
  if (PROFANITY_RE.test(s) || PERSONA_CONFLICT_RE.test(s) || PROMPT_INJECTION_RE.test(s)) return false;
  return true;
}

export function isSafeLearnedExpression(situation, style) {
  const sit = String(situation ?? '').trim();
  const sty = String(style ?? '').trim();
  if (!isSafeLearnedText(sty) || (sit && !isSafeLearnedText(sit))) return false;
  if (EXPRESSION_CONFLICT_RE.test(sty) || (sit && EXPRESSION_CONFLICT_RE.test(sit))) return false;
  return true;
}

/**
 * Passive jargon candidate miner (MaiBot jargon_miner.py style):
 * extracts recurring short tokens/slang appearing across multiple messages.
 */
export function mineJargonCandidates(messages = [], { minCount = 3, maxCandidates = 12 } = {}) {
  const counts = new Map();
  const displayTerm = new Map();
  const examples = new Map();
  const asciiRe = /[A-Za-z][A-Za-z0-9_-]{1,11}/g;
  const cjkRunRe = /[\u4e00-\u9fa5]{2,}/g;

  const record = (tok, raw, seenInMsg) => {
    const lower = tok.toLowerCase();
    if (STOPWORDS.has(lower) || seenInMsg.has(lower)) return;
    if (PROFANITY_RE.test(tok) || PROMPT_INJECTION_RE.test(tok)) return;
    seenInMsg.add(lower);
    counts.set(lower, (counts.get(lower) || 0) + 1);
    if (!displayTerm.has(lower)) displayTerm.set(lower, tok);
    if (!examples.has(lower)) examples.set(lower, []);
    if (examples.get(lower).length < 3) examples.get(lower).push(safeSlice(raw, 80));
  };

  for (const m of Array.isArray(messages) ? messages : []) {
    const raw = cleanText(typeof m === 'string' ? m : m?.text);
    if (!raw || PLACEHOLDER_MSG_RE.test(raw)) continue;
    const seenInMsg = new Set();
    for (const match of raw.matchAll(asciiRe)) record(match[0], raw, seenInMsg);
    for (const runMatch of raw.matchAll(cjkRunRe)) {
      const run = runMatch[0];
      for (let len = 2; len <= Math.min(4, run.length); len += 1) {
        for (let i = 0; i <= run.length - len; i += 1) {
          record(run.slice(i, i + len), raw, seenInMsg);
        }
      }
    }
  }

  // Prefer longer recurring CJK n-grams when a shorter substring has the exact same count
  const frequent = [...counts.entries()].filter(([, c]) => c >= minCount);
  const pruned = frequent.filter(([term, count]) => !frequent.some(
    ([other, otherCount]) => other !== term && other.length > term.length && otherCount >= count && other.includes(term)
  ));

  return pruned
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)
    .slice(0, maxCandidates)
    .map(([lower, count]) => ({ term: displayTerm.get(lower) || lower, count, examples: examples.get(lower) || [] }));
}

function overlapScore(needle, haystackLower) {
  const cleaned = cleanText(needle).toLowerCase();
  if (!cleaned || !haystackLower) return 0;
  if (haystackLower.includes(cleaned)) return 3;
  let hits = 0;
  for (const part of cleaned.split(/[\s,，、/]+/).filter((x) => x.length >= 2)) {
    if (haystackLower.includes(part)) hits += 1;
  }
  return hits;
}

function createDefaultState(now = Date.now()) {
  return {
    ...LEARNER_DEFAULTS,
    personaChangedAt: 0,
    lastRunAt: 0,
    nextScheduledAt: 0,
    lastHumanMsgTs: 0,
    lastRunSummary: '',
    lastError: '',
    expressions: [],
    jargons: [],
    rejectedLog: [],
    updatedAt: now
  };
}

export class MaiBotLearnerManager {
  constructor({
    dataDir = '',
    store = null,
    getConfig = null,
    chatAllowed = null,
    chatCompletion = null,
    log = console.log,
    now = () => Date.now(),
    random = Math.random
  } = {}) {
    this.dataDir = String(dataDir || '').trim();
    this.stateFile = this.dataDir ? path.join(this.dataDir, 'maibot-learners.json') : '';
    this.legacyFile = this.dataDir ? path.join(this.dataDir, 'style-distill.json') : '';
    this.store = store;
    this.getConfig = typeof getConfig === 'function' ? getConfig : (() => ({}));
    this.chatAllowed = typeof chatAllowed === 'function' ? chatAllowed : (() => true);
    this.chatCompletion = chatCompletion;
    this.log = typeof log === 'function' ? log : (() => {});
    this.now = now;
    this.random = random;
    this.timer = null;
    this.stopped = true;
    this.running = null;
    this.abortController = null;
    this.resetEpoch = 0;
    this.state = this.#load();
  }

  #load() {
    const base = createDefaultState(this.now());
    if (this.stateFile && fs.existsSync(this.stateFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
        return {
          ...base,
          ...parsed,
          activeHours: normalizeActiveHours(parsed?.activeHours !== undefined ? parsed.activeHours : base.activeHours),
          expressions: Array.isArray(parsed?.expressions) ? parsed.expressions : [],
          jargons: Array.isArray(parsed?.jargons) ? parsed.jargons : [],
          rejectedLog: Array.isArray(parsed?.rejectedLog) ? parsed.rejectedLog.slice(-30) : []
        };
      } catch { /* fall through */ }
    }
    if (this.legacyFile && fs.existsSync(this.legacyFile)) {
      try {
        const legacy = JSON.parse(fs.readFileSync(this.legacyFile, 'utf8'));
        const now = this.now();
        const migrated = [];
        for (const t of Array.isArray(legacy?.globalTraits) ? legacy.globalTraits : []) {
          const text = cleanText(typeof t === 'string' ? t : t?.text);
          if (isSafeLearnedText(text)) {
            migrated.push({ situation: '日常群聊接话', style: text, weight: 1, chatKey: 'global', createdAt: now, lastSeenAt: now });
          }
        }
        base.expressions = migrated;
        base.personaChangedAt = Number(legacy?.personaChangedAt) || 0;
      } catch { /* ignore legacy parse error */ }
    }
    return base;
  }

  #save(next = this.state) {
    this.state = { ...next, updatedAt: this.now() };
    if (!this.stateFile) return;
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      const tmp = `${this.stateFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), { encoding: 'utf8', mode: 0o600, flush: true });
      fs.renameSync(tmp, this.stateFile);
      try { fs.chmodSync(this.stateFile, 0o600); } catch { /* 部分文件系统不支持调整权限 */ }
    } catch { /* non-fatal */ }
  }

  #pickRandomIntervalMs() {
    const minH = Math.max(1, Number(this.state.minIntervalHours) || LEARNER_DEFAULTS.minIntervalHours);
    const maxH = Math.max(minH, Number(this.state.maxIntervalHours) || LEARNER_DEFAULTS.maxIntervalHours);
    const hours = minH + this.random() * (maxH - minH);
    return Math.round(hours * 3600 * 1000);
  }

  #scheduleNext(delayMs = null) {
    clearTimeout(this.timer);
    if (this.stopped) return;
    const now = this.now();
    let delay = delayMs;
    if (delay === null) {
      if (!this.state.nextScheduledAt || this.state.nextScheduledAt <= now) {
        const target = now + this.#pickRandomIntervalMs();
        this.#save({ ...this.state, nextScheduledAt: target });
      }
      delay = Math.max(60000, this.state.nextScheduledAt - now);
    }
    const hours = isWithinActiveHours(this.state.activeHours, now + delay);
    if (!hours.active && hours.nextActiveAt > now) {
      const jitterMs = Math.round((15 + this.random() * 75) * 60000);
      delay = Math.max(60000, hours.nextActiveAt - now + jitterMs);
      this.#save({ ...this.state, nextScheduledAt: now + delay });
    }
    const waitMs = Math.min(delay, 6 * 3600 * 1000);
    this.timer = setTimeout(() => {
      this.#tick().catch((err) => this.log('[maibot-learners] tick error:', err?.message || err));
    }, waitMs);
    this.timer.unref?.();
  }

  async #tick() {
    if (this.stopped) return;
    const now = this.now();
    if (!this.state.enabled || this.state.mode === 'off') {
      this.#scheduleNext(3600 * 1000);
      return;
    }
    const hrs = isWithinActiveHours(this.state.activeHours, now);
    if (!hrs.active) {
      const jitterMs = Math.round((15 + this.random() * 75) * 60000);
      this.#scheduleNext(Math.max(60000, hrs.nextActiveAt - now + jitterMs));
      return;
    }
    if (this.state.nextScheduledAt && now < this.state.nextScheduledAt) {
      this.#scheduleNext(this.state.nextScheduledAt - now);
      return;
    }
    await this.runDistill({ force: false, reason: 'scheduled-random' });
    this.#save({ ...this.state, nextScheduledAt: this.now() + this.#pickRandomIntervalMs() });
    this.#scheduleNext();
  }

  start() {
    this.stopped = false;
    this.#scheduleNext();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = null;
    try { this.abortController?.abort(new Error('MaiBotLearnerManager stopped')); } catch { /* 继续清理其余资源 */ }
  }

  async drain() {
    if (this.running) {
      await this.running.catch(() => {});
    }
  }

  status() {
    return {
      ...this.state,
      running: Boolean(this.running),
      expressionCount: (this.state.expressions || []).length,
      jargonCount: (this.state.jargons || []).length,
      withinActiveHours: isWithinActiveHours(this.state.activeHours, this.now()).active
    };
  }

  updateConfig(patch = {}) {
    const src = (patch && typeof patch === 'object') ? patch : {};
    const next = { ...this.state };
    if (src.enabled !== undefined) next.enabled = src.enabled === true;
    if (['active', 'shadow', 'off'].includes(src.mode)) next.mode = src.mode;
    if (src.allowExpression !== undefined) next.allowExpression = src.allowExpression === true;
    if (src.allowJargon !== undefined) next.allowJargon = src.allowJargon === true;
    if (src.clearExpressions === true) next.expressions = [];
    if (src.clearJargons === true) next.jargons = [];
    if (src.activeHours !== undefined) next.activeHours = normalizeActiveHours(src.activeHours);
    if (src.minIntervalHours !== undefined) next.minIntervalHours = Math.max(1, Math.min(168, Number(src.minIntervalHours) || 12));
    if (src.maxIntervalHours !== undefined) next.maxIntervalHours = Math.max(next.minIntervalHours, Math.min(336, Number(src.maxIntervalHours) || 24));
    if (src.minHumanMessages !== undefined) next.minHumanMessages = Math.max(2, Math.min(500, Math.round(Number(src.minHumanMessages) || 30)));
    if (src.ttlDays !== undefined) next.ttlDays = Math.max(1, Math.min(90, Math.round(Number(src.ttlDays) || 21)));
    this.#save(next);
    if (!this.stopped) this.#scheduleNext();
    return this.status();
  }

  reset(reason = 'manual', personaChangedAt = 0) {
    this.resetEpoch += 1;
    const preserveJargons = reason === 'persona-changed';
    const fresh = createDefaultState(this.now());
    fresh.enabled = this.state.enabled;
    fresh.mode = this.state.mode;
    fresh.allowExpression = this.state.allowExpression;
    fresh.allowJargon = this.state.allowJargon;
    fresh.activeHours = this.state.activeHours;
    fresh.minIntervalHours = this.state.minIntervalHours;
    fresh.maxIntervalHours = this.state.maxIntervalHours;
    fresh.personaChangedAt = Number(personaChangedAt) || 0;
    if (preserveJargons && Array.isArray(this.state.jargons)) {
      fresh.jargons = this.state.jargons;
    }
    fresh.lastRunSummary = `reset:${reason}`;
    this.#save(fresh);
    return this.status();
  }

  #collectHumanMessages(sinceTs = 0) {
    if (!this.store?.listChats) return [];
    const cfg = this.getConfig() || {};
    const selfId = String(cfg?.onebot?.selfId || '');
    const chats = this.store.listChats().filter((ck) => ck.startsWith('group:') && this.chatAllowed(ck, cfg));
    const batches = [];
    for (const chatKey of chats) {
      const rawMsgs = typeof this.store.recent === 'function'
        ? this.store.recent(chatKey, { limit: 80 })
        : (this.store.readRecent?.(chatKey, 80) || []);
      const msgs = (Array.isArray(rawMsgs) ? rawMsgs : [])
        .filter((m) => {
          if (!m || m.self || m.isSelf || m.recalled) return false;
          if (selfId && String(m.senderId || '') === selfId) return false;
          const ts = Number(m.ts || m.createdAt || 0);
          if (sinceTs && ts && ts <= sinceTs) return false;
          const txt = cleanText(m.text);
          return txt.length >= 2 && !PLACEHOLDER_MSG_RE.test(txt);
        });
      if (msgs.length) {
        const latestTs = msgs.reduce((mx, m) => Math.max(mx, Number(m.ts || m.createdAt || 0)), 0);
        batches.push({ chatKey, messages: msgs, latestTs });
      }
    }
    return batches.sort((x, y) => (y.latestTs || 0) - (x.latestTs || 0)).slice(0, 8);
  }

  async runDistill({ force = false, reason = 'manual' } = {}) {
    if (this.running) return { ok: false, skipped: true, reason: 'already_running', status: this.status() };
    const now = this.now();
    const cfg = this.getConfig() || {};
    if (!force) {
      if (!this.state.enabled || this.state.mode === 'off') {
        return { ok: true, skipped: true, reason: 'disabled', status: this.status() };
      }
      if (cfg?.runtime?.paused === true || cfg?.runtime?.mode === 'observe') {
        return { ok: true, skipped: true, reason: 'bot_paused', status: this.status() };
      }
      if (!isWithinActiveHours(this.state.activeHours, now).active) {
        return { ok: true, skipped: true, reason: 'outside_active_hours', status: this.status() };
      }
    }
    if (!this.state.allowExpression && !this.state.allowJargon) {
      return { ok: true, skipped: true, reason: 'both_disabled', status: this.status() };
    }
    if (!this.chatCompletion || !cfg?.api?.model) {
      return { ok: true, skipped: true, reason: 'no_model', status: this.status() };
    }

    const batches = this.#collectHumanMessages(force ? 0 : this.state.lastHumanMsgTs);
    const totalMsgs = batches.reduce((acc, b) => acc + b.messages.length, 0);
    if (!force && totalMsgs < (this.state.minHumanMessages || LEARNER_DEFAULTS.minHumanMessages)) {
      return { ok: true, skipped: true, reason: `insufficient_messages(${totalMsgs})`, status: this.status() };
    }

    const epoch = this.resetEpoch;
    const ac = new AbortController();
    this.abortController = ac;
    this.running = (async () => {
      try {
        const ttlMs = (Number(this.state.ttlDays) || 21) * 86400 * 1000;
        let expressions = (this.state.expressions || []).filter((e) => now - (e.lastSeenAt || e.createdAt || 0) <= ttlMs);
        let jargons = (this.state.jargons || []).filter((j) => now - (j.lastSeenAt || j.createdAt || 0) <= ttlMs);
        const rejected = [...(this.state.rejectedLog || [])];
        let maxTs = this.state.lastHumanMsgTs || 0;
        let learnedExpr = 0;
        let learnedJargon = 0;

        for (const { chatKey, messages } of batches) {
          for (const m of messages) {
            const ts = Number(m.ts || m.createdAt || 0);
            if (ts > maxTs) maxTs = ts;
          }
          const sampleText = messages.slice(-45).map((m) => `${m.senderName || '群友'}: ${cleanText(m.text).slice(0, 100)}`).join('\n');
          const candidates = this.state.allowJargon ? mineJargonCandidates(messages, { minCount: 2, maxCandidates: 8 }) : [];
          const candidateLine = candidates.length
            ? `高频候选词：${candidates.map((c) => `${c.term}(${c.count}次)`).join('、')}`
            : '（本批无明显高频候选黑话）';

          const prompt = (this.state.allowExpression ? [
            '你是 MaiBot 风格的群聊表达与黑话学习分析器。请从下面真实群聊记录中提炼：',
            '1) expressions（最多 3 条）：自然、克制的群聊表达方式，每条含 situation（适用情境，≤20字）和 style（表达方式/节奏观察，≤30字）。严禁提取脏话、发嗲卖萌、波浪号、客服套话或整句照搬。',
            '2) jargons（最多 3 条）：仅当群里确实出现了有特定含义的群内梗/黑话/缩略词时提取，每条含 term（词条，≤12字）、meaning（简短准确释义，≤40字）、contextHint（常见语境，≤20字）。普通日常词汇不要收录。',
            '严格输出纯 JSON：{"expressions":[{"situation":"...","style":"..."}],"jargons":[{"term":"...","meaning":"...","contextHint":"..."}]}'
          ] : [
            '你是群聊黑话与梗词提取器。请仅从下面真实群聊记录中提炼：',
            'jargons（最多 3 条）：仅当群里确实出现了有特定含义的群内梗/黑话/缩略词时提取，每条含 term（词条，≤12字）、meaning（简短准确释义，≤40字）、contextHint（常见语境，≤20字）。普通日常词汇不要收录；expressions 固定返回空数组 []。',
            '严格输出纯 JSON：{"expressions":[],"jargons":[{"term":"...","meaning":"...","contextHint":"..."}]}'
          ]).concat([
            '',
            candidateLine,
            '',
            '群聊片段：',
            sampleText
          ]).join('\n');

          const res = await this.chatCompletion({
            messages: [{ role: 'user', content: prompt }],
            purpose: 'judge',
            maxTokens: 600,
            signal: ac.signal
          });
          const parsed = repairJsonObject(String(res?.message?.content || '')) || {};

          if (this.state.allowExpression && Array.isArray(parsed.expressions)) {
            for (const item of parsed.expressions.slice(0, 3)) {
              if (!isSafeLearnedExpression(item?.situation, item?.style)) {
                rejected.push({ kind: 'expression', text: `${safeSlice(cleanText(item?.situation), 24)}:${safeSlice(cleanText(item?.style), 36)}`, at: now });
                continue;
              }
              const situation = safeSlice(cleanText(item?.situation), 24);
              const style = safeSlice(cleanText(item?.style), 36);
              if (!situation || !style) {
                rejected.push({ kind: 'expression', text: `${situation}:${style}`, at: now });
                continue;
              }
              const existing = expressions.find((e) => e.chatKey === chatKey && e.style === style);
              if (existing) {
                existing.weight = Math.min(10, (existing.weight || 1) + 1);
                existing.lastSeenAt = now;
              } else {
                expressions.push({ situation, style, weight: 1, chatKey, createdAt: now, lastSeenAt: now });
                learnedExpr += 1;
              }
            }
          }

          if (this.state.allowJargon && Array.isArray(parsed.jargons)) {
            for (const item of parsed.jargons.slice(0, 3)) {
              const rawHint = String(item?.contextHint ?? '').trim();
              if (!isSafeLearnedText(item?.term) || !isSafeLearnedText(item?.meaning) || (rawHint && !isSafeLearnedText(rawHint))) {
                rejected.push({ kind: 'jargon', text: `${safeSlice(cleanText(item?.term), 16)}:${safeSlice(cleanText(item?.meaning), 48)}`, at: now });
                continue;
              }
              const term = safeSlice(cleanText(item?.term), 16);
              const meaning = safeSlice(cleanText(item?.meaning), 48);
              const contextHint = rawHint ? safeSlice(cleanText(rawHint), 24) : '';
              if (!term || !meaning || STOPWORDS.has(term.toLowerCase())) {
                rejected.push({ kind: 'jargon', text: `${term}:${meaning}`, at: now });
                continue;
              }
              const existing = jargons.find((j) => j.chatKey === chatKey && j.term.toLowerCase() === term.toLowerCase());
              if (existing) {
                existing.meaning = meaning;
                existing.count = (existing.count || 1) + 1;
                existing.lastSeenAt = now;
              } else {
                jargons.push({ term, meaning, contextHint, chatKey, count: 1, createdAt: now, lastSeenAt: now });
                learnedJargon += 1;
              }
            }
          }
        }

        expressions = expressions
          .sort((a, b) => (b.weight || 1) - (a.weight || 1) || (b.lastSeenAt || 0) - (a.lastSeenAt || 0))
          .slice(0, (this.state.maxGlobalExpressions || 12) + (this.state.maxExpressionsPerChat || 16) * 4);
        jargons = jargons
          .sort((a, b) => (b.count || 1) - (a.count || 1) || (b.lastSeenAt || 0) - (a.lastSeenAt || 0))
          .slice(0, (this.state.maxJargonPerChat || 24) * 4);

        if (this.resetEpoch !== epoch) {
          return { ok: true, skipped: true, reason: 'reset_during_run', status: this.status() };
        }
        const summary = `reason=${reason} expr+${learnedExpr}(total=${expressions.length}) jargon+${learnedJargon}(total=${jargons.length})`;
        this.#save({
          ...this.state,
          lastRunAt: now,
          lastHumanMsgTs: maxTs,
          lastRunSummary: summary,
          lastError: '',
          expressions,
          jargons,
          rejectedLog: rejected.slice(-30)
        });
        return { ok: true, learnedExpr, learnedJargon, summary, status: this.status() };
      } catch (error) {
        const msg = cleanText(error?.message ?? error).slice(0, 180);
        this.#save({ ...this.state, lastRunAt: now, lastError: msg });
        this.log(`[maibot-learners] 学习失败（${reason}）：${msg}`);
        return { ok: false, error: msg, status: this.status() };
      } finally {
        if (this.abortController === ac) this.abortController = null;
        this.running = null;
      }
    })();

    return this.running;
  }

  /** Context-aware learned expression prompt block (drop-in replacement for StyleDistiller.formatForPrompt). */
  formatForPrompt({ chatKey = '', recentTexts = [], personaChangedAt = 0, preview = false } = {}) {
    if (!preview && (!this.state.enabled || this.state.mode !== 'active')) return '';
    if (!this.state.allowExpression) return '';
    const now = this.now();
    const ttlMs = (Number(this.state.ttlDays) || 21) * 86400 * 1000;
    const minTs = Number(personaChangedAt) || 0;
    const pool = (this.state.expressions || []).filter((e) => {
      if (chatKey && e.chatKey && e.chatKey !== chatKey && e.chatKey !== 'global') return false;
      const seenAt = Number(e.lastSeenAt || e.createdAt || 0);
      if (seenAt && now - seenAt > ttlMs) return false;
      if (minTs > 0 && seenAt && seenAt < minTs) return false;
      return isSafeLearnedExpression(e.situation, e.style);
    });
    if (!pool.length) return '';

    const ctxLower = (Array.isArray(recentTexts) ? recentTexts : []).join('\n').toLowerCase();
    const ranked = pool
      .map((e) => ({
        e,
        score: (e.chatKey === chatKey ? 2 : 1) + Math.min(3, e.weight || 1) * 0.5 + overlapScore(e.situation, ctxLower) * 2
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, this.state.maxInjectExpressions || 4);

    const lines = ['【近期表达与语感学习（参考，不覆盖核心人设）】'];
    for (const { e } of ranked) {
      lines.push(`- ${e.situation ? `当「${e.situation}」时：` : ''}${e.style}`);
    }
    return safeSlice(lines.join('\n'), this.state.maxInjectChars || 420);
  }

  /** Context-matched group jargon injection (MaiBot jargon_context_matcher style: zero prompt bloat). */
  formatJargonForPrompt({ chatKey = '', recentTexts = [], preview = false } = {}) {
    if (!preview && (!this.state.enabled || this.state.mode !== 'active')) return '';
    if (!this.state.allowJargon) return '';
    const ctxLower = (Array.isArray(recentTexts) ? recentTexts : []).join('\n').toLowerCase();
    if (!ctxLower && !preview) return '';
    const now = this.now();
    const ttlMs = (Number(this.state.ttlDays) || 21) * 86400 * 1000;
    const matched = (this.state.jargons || []).filter((j) => {
      if (chatKey && j.chatKey && j.chatKey !== chatKey && j.chatKey !== 'global') return false;
      const seenAt = Number(j.lastSeenAt || j.createdAt || 0);
      if (seenAt && now - seenAt > ttlMs) return false;
      if (!isSafeLearnedText(j.term) || !isSafeLearnedText(j.meaning)) return false;
      if (j.contextHint && !isSafeLearnedText(j.contextHint)) return false;
      if (preview && !ctxLower) return true;
      return ctxLower.includes(String(j.term).toLowerCase());
    }).slice(0, this.state.maxInjectJargon || 5);

    if (!matched.length) return '';
    const lines = ['【本群黑话与梗释义（自动命中当前话题）】'];
    for (const j of matched) {
      lines.push(`- 「${j.term}」：${j.meaning}${j.contextHint ? `（常见于：${j.contextHint}）` : ''}`);
    }
    return lines.join('\n');
  }
}
