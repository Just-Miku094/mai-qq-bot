import { traceWeight } from '../core/decision-trace.js';
// MaiSaka HeartFlow & Attention Drift engine ported from Mai-with-u/MaiBot.
// Replaces flat mechanical reply probability with dynamic per-chat focus, momentum,
// fatigue damping, interest resonance, and associative attention-drift prompt guidance.
import fs from 'node:fs';
import path from 'node:path';
import { VitalityGovernor } from './vitality-governor.js';

export const DRIFT_LEVEL_RULES = Object.freeze({
  subtle: '漂移档位：轻微漂移。只在最近消息里出现非常自然的触发点时，轻轻联想一句；大多数时候继续当前话题。',
  active: '漂移档位：活跃联想。可以主动抓住新鲜、好笑、反差强或熟悉的细节接话，但回复仍要清楚、短促、能被最近消息解释。',
  scattered: '漂移档位：明显发散。你可以明显地被支线、关键词、熟人语气或反差点勾走，先接住那个点再回到正题；回复里允许出现一次可理解的突然拐弯。',
  wild: '漂移档位：强烈跳跃。你可以先被最有趣的细节劫走一下，出现短促插话、突然联想或半路拐弯；但每轮最多一次明显跳跃，不能无视明确提问，最后要让人看得出你在接哪条消息。'
});

export const ANCHOR_POLICY_RULES = Object.freeze({
  strict: '回钩策略：严格回钩。联想或短反应之后，要立刻回到当前正在聊的主题或被回复对象。',
  balanced: '回钩策略：自然回钩。可以短暂沿着支线说一句，但通常要让结尾或主要意思回到当前聊天。',
  loose: '回钩策略：宽松关联。可以保留更自由的相关联想，但不能凭空换话题，也不能无视明确提问。'
});

export const REACTION_STYLE_RULES = Object.freeze({
  reserved: '短反应风格：少量短反应。只有特别适合接话时，才用一句很短的反应开头。',
  natural: '短反应风格：自然短反应。遇到好笑、反差或熟人梗时，可以先自然抛出一句短反应再顺着说。',
  snappy: '短反应风格：干脆接梗。反应短促利落，抓到亮点直接接一句，不拖泥带水。'
});

export const HEARTFLOW_DEFAULTS = Object.freeze({
  enabled: true,
  vitalityEnabled: true,
  driftEnabled: false,
  driftLevel: 'active',
  anchorPolicy: 'balanced',
  reactionStyle: 'natural',
  halfLifeMinutes: 18,
  minFloorRatio: 0.28,
  maxBoostRatio: 1.75,
  maxProbabilityCap: 88,
  minProbabilityFloor: 5,
  fatigueStartReplies: 3,
  fatiguePenaltyPerReply: 14,
  momentumWindowMs: 5 * 60 * 1000,
  fatigueResetMs: 8 * 60 * 1000,
  maxTrackedChats: 64,
  quietHours: null
});

function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

function normalizeQuietHours(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.enabled === false) return null;
  const start = String(raw.start || '').trim();
  const end = String(raw.end || '').trim();
  if (!/^\d{2}:\d{2}$/.test(start) || !/^\d{2}:\d{2}$/.test(end)) return null;
  return {
    enabled: true,
    start,
    end,
    mult: clamp(Number(raw.mult ?? 0.25), 0.05, 1),
    tz: String(raw.tz || 'Asia/Shanghai').trim() || 'Asia/Shanghai'
  };
}

export function normalizeHeartFlowConfig(raw = {}) {
  const src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  const pickEnum = (val, table, fb) => (Object.prototype.hasOwnProperty.call(table, val) ? val : fb);
  return {
    enabled: src.enabled !== false,
    vitalityEnabled: src.vitalityEnabled !== false,
    driftEnabled: typeof src.driftEnabled === 'boolean' ? src.driftEnabled : HEARTFLOW_DEFAULTS.driftEnabled,
    driftLevel: pickEnum(src.driftLevel, DRIFT_LEVEL_RULES, HEARTFLOW_DEFAULTS.driftLevel),
    anchorPolicy: pickEnum(src.anchorPolicy, ANCHOR_POLICY_RULES, HEARTFLOW_DEFAULTS.anchorPolicy),
    reactionStyle: pickEnum(src.reactionStyle, REACTION_STYLE_RULES, HEARTFLOW_DEFAULTS.reactionStyle),
    halfLifeMinutes: clamp(Number(src.halfLifeMinutes) || HEARTFLOW_DEFAULTS.halfLifeMinutes, 2, 180),
    minFloorRatio: clamp(Number(src.minFloorRatio ?? HEARTFLOW_DEFAULTS.minFloorRatio), 0.05, 1),
    maxBoostRatio: clamp(Number(src.maxBoostRatio ?? HEARTFLOW_DEFAULTS.maxBoostRatio), 1, 3),
    maxProbabilityCap: clamp(Number(src.maxProbabilityCap ?? HEARTFLOW_DEFAULTS.maxProbabilityCap), 10, 99),
    minProbabilityFloor: clamp(Number(src.minProbabilityFloor ?? HEARTFLOW_DEFAULTS.minProbabilityFloor), 0, 50),
    fatigueStartReplies: clamp(Math.round(Number(src.fatigueStartReplies ?? HEARTFLOW_DEFAULTS.fatigueStartReplies)), 1, 10),
    fatiguePenaltyPerReply: clamp(Number(src.fatiguePenaltyPerReply ?? HEARTFLOW_DEFAULTS.fatiguePenaltyPerReply), 0, 40),
    momentumWindowMs: clamp(Number(src.momentumWindowMs ?? HEARTFLOW_DEFAULTS.momentumWindowMs), 30000, 30 * 60 * 1000),
    fatigueResetMs: clamp(Number(src.fatigueResetMs ?? HEARTFLOW_DEFAULTS.fatigueResetMs), 60000, 60 * 60 * 1000),
    maxTrackedChats: clamp(Math.round(Number(src.maxTrackedChats ?? HEARTFLOW_DEFAULTS.maxTrackedChats)), 8, 500),
    quietHours: normalizeQuietHours(src.quietHours)
  };
}

export function stateLabelOf(focus) {
  if (focus >= 0.72) return '专注连聊';
  if (focus >= 0.42) return '自然在线';
  if (focus >= 0.2) return '轻度旁观';
  return '淡出安静';
}

export function buildAttentionDriftPrompt(rawCfg = {}, chatState = null) {
  const cfg = normalizeHeartFlowConfig(rawCfg);
  if (!cfg.enabled || !cfg.driftEnabled) return '';
  const driftRule = DRIFT_LEVEL_RULES[cfg.driftLevel];
  const anchorRule = ANCHOR_POLICY_RULES[cfg.anchorPolicy];
  const reactionRule = REACTION_STYLE_RULES[cfg.reactionStyle];
  const focus = chatState && Number.isFinite(Number(chatState.focus)) ? Number(chatState.focus) : null;
  const focusLine = focus === null
    ? ''
    : `- 当前群聊注意力状态：${stateLabelOf(focus)}（专注度 ${Math.round(focus * 100)}%）；专注度高时顺着眼前话题自然短接，话题落音即收；专注度偏低时从容旁听，只在真被某个细节戳中时轻巧搭半句。`;
  return [
    '【心流与注意力漂移风格（MaiSaka）】',
    '- 你可以短暂被聊天里新鲜、好笑、反差强或熟悉的人和梗吸引，但每次漂移都必须能从最近消息里找到明确触发点。',
    '- 漂移不是单纯换话题，而是先抓一个突出的触发点，再用很短的拐弯制造“脑子突然亮了一下”的感觉。',
    '- 表现活跃联想，不要真的降效；不要为了显得分心而故意拖延、忽略明确提问或打散工具调用。',
    '- 不要医学化描述这种风格，不要自称 ADHD，也不要主动声明自己分心。',
    `- ${driftRule}`,
    `- ${anchorRule}`,
    `- ${reactionRule}`,
    ...(focusLine ? [focusLine] : [])
  ].join('\n');
}

function defaultChatState(now = Date.now()) {
  return {
    focus: 0.35,
    consecutiveReplies: 0,
    lastActivityAt: now,
    lastBotReplyAt: 0,
    lastInterestHits: [],
    updatedAt: now
  };
}

function matchInterestKeywords(entries = [], keywords = []) {
  const list = Array.isArray(keywords)
    ? keywords.map((k) => String(k || '').trim()).filter((k) => k.length >= 2)
    : [];
  if (!list.length) return [];
  const text = (Array.isArray(entries) ? entries : [])
    .map((e) => String(e?.text ?? ''))
    .join('\n')
    .toLowerCase();
  if (!text) return [];
  const hits = [];
  for (const kw of list) {
    if (text.includes(kw.toLowerCase())) hits.push(kw);
    if (hits.length >= 4) break;
  }
  return hits;
}

export class MaiBotHeartFlow {
  constructor({ dataDir = '', getConfig = null, now = () => Date.now() } = {}) {
    this.dataDir = String(dataDir || '').trim();
    this.stateFile = this.dataDir ? path.join(this.dataDir, 'maibot-heartflow.json') : '';
    this.getConfig = typeof getConfig === 'function' ? getConfig : (() => ({}));
    this.now = now;
    this.chats = new Map();
    this.vitality = new VitalityGovernor({ dataDir: this.dataDir, now: this.now });
    this.saveTimer = null;
    this.#load();
  }

  #cfg() {
    const root = this.getConfig() || {};
    return normalizeHeartFlowConfig(root?.maibot?.heartflow);
  }

  #interestKeywords() {
    const root = this.getConfig() || {};
    const extra = Array.isArray(root?.lifeFeed?.extraKeywords) ? root.lifeFeed.extraKeywords : [];
    const botName = String(root?.persona?.name || '').trim();
    const defaults = botName ? [botName] : [];
    const generalTopics = ['动漫', '番剧', '音乐', '游戏', '视频', '剪辑', '壁纸', '好看', '好听', '好吃'];
    return [...new Set([...extra, ...defaults, ...generalTopics].map((x) => String(x || '').trim()).filter(Boolean))];
  }

  #load() {
    if (!this.stateFile || !fs.existsSync(this.stateFile)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      const chats = parsed?.chats && typeof parsed.chats === 'object' ? parsed.chats : {};
      for (const [ck, st] of Object.entries(chats)) {
        if (!st || typeof st !== 'object') continue;
        this.chats.set(ck, {
          focus: clamp(Number(st.focus ?? 0.35), 0.05, 1),
          consecutiveReplies: Math.max(0, Math.round(Number(st.consecutiveReplies) || 0)),
          lastActivityAt: Number(st.lastActivityAt) || 0,
          lastBotReplyAt: Number(st.lastBotReplyAt) || 0,
          lastInterestHits: Array.isArray(st.lastInterestHits) ? st.lastInterestHits.slice(0, 4) : [],
          updatedAt: Number(st.updatedAt) || 0
        });
      }
    } catch { /* ignore corrupt state file */ }
  }

  #scheduleSave() {
    if (!this.stateFile) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      try {
        const obj = {};
        for (const [k, v] of this.chats.entries()) obj[k] = v;
        fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
        const tmp = `${this.stateFile}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify({ version: 1, chats: obj }, null, 2), { mode: 0o600 });
        fs.renameSync(tmp, this.stateFile);
      } catch { /* non-fatal persistence */ }
    }, 500);
    this.saveTimer.unref?.();
  }

  #prune(maxChats) {
    if (this.chats.size <= maxChats) return;
    const sorted = [...this.chats.entries()].sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0));
    this.chats = new Map(sorted.slice(0, maxChats));
  }

  #decayedState(chatKey, nowMs = this.now()) {
    const cfg = this.#cfg();
    const cur = this.chats.get(chatKey) || defaultChatState(nowMs);
    const elapsedMin = Math.max(0, (nowMs - (cur.lastActivityAt || nowMs)) / 60000);
    const decay = Math.pow(0.5, elapsedMin / cfg.halfLifeMinutes);
    const floorFocus = 0.08;
    const focus = clamp(floorFocus + (cur.focus - floorFocus) * decay, floorFocus, 1);
    const sinceBotReply = cur.lastBotReplyAt ? Math.max(0, nowMs - cur.lastBotReplyAt) : Infinity;
    const consecutiveReplies = sinceBotReply >= cfg.fatigueResetMs ? 0 : cur.consecutiveReplies;
    return { ...cur, focus, consecutiveReplies };
  }

  observeIncoming(chatKey, {
    entries = [],
    directCall = false,
    keywordHit = false,
    interestKeywords = null,
    now = this.now()
  } = {}) {
    if (!chatKey) return defaultChatState(now);
    const cfg = this.#cfg();
    const st = this.#decayedState(chatKey, now);
    const hits = matchInterestKeywords(entries, interestKeywords || this.#interestKeywords());

    let delta = 0;
    if (directCall) delta += 0.55;
    if (keywordHit) delta += 0.25;
    if (hits.length) delta += Math.min(0.24, 0.14 + (hits.length - 1) * 0.05);

    const sinceBot = st.lastBotReplyAt ? now - st.lastBotReplyAt : Infinity;
    if (sinceBot <= cfg.momentumWindowMs && entries.length > 0) {
      // Someone kept talking right after Bot spoke -> lively conversational momentum
      delta += 0.18;
    } else if (entries.length >= 3) {
      delta += 0.08;
    } else if (entries.length > 0) {
      delta += 0.04;
    }

    const next = {
      ...st,
      focus: clamp(st.focus + delta, 0.08, 1),
      lastActivityAt: now,
      lastInterestHits: hits,
      updatedAt: now
    };
    this.chats.set(chatKey, next);
    this.#prune(cfg.maxTrackedChats);
    this.#scheduleSave();
    return next;
  }

  observeBotReply(chatKey, { now = this.now() } = {}) {
    if (!chatKey) return;
    const cfg = this.#cfg();
    const st = this.#decayedState(chatKey, now);
    const next = {
      ...st,
      focus: clamp(Math.max(st.focus, 0.48), 0.08, 1),
      consecutiveReplies: st.consecutiveReplies + 1,
      lastActivityAt: now,
      lastBotReplyAt: now,
      updatedAt: now
    };
    this.chats.set(chatKey, next);
    this.vitality.resetChatDrought(chatKey, now);
    this.#prune(cfg.maxTrackedChats);
    this.#scheduleSave();
  }

  observeExternalSelfReply(chatKey, { now = this.now() } = {}) {
    if (!chatKey) return;
    const cfg = this.#cfg();
    const st = this.#decayedState(chatKey, now);
    const next = {
      ...st,
      focus: clamp(Math.max(st.focus, 0.62), 0.08, 1),
      lastActivityAt: now,
      lastBotReplyAt: now,
      updatedAt: now
    };
    this.chats.set(chatKey, next);
    this.vitality.resetChatDrought(chatKey, now);
    this.#prune(cfg.maxTrackedChats);
    this.#scheduleSave();
  }

  observeRunCompleted(chatKey, { usage = null, replied = false, proactive = false, now = this.now() } = {}) {
    this.vitality.recordRun(chatKey, {
      promptTokens: Number(usage?.promptTokens ?? usage?.prompt_tokens) || 0,
      cachedTokens: Number(usage?.cachedTokens ?? usage?.cached_tokens) || 0,
      completionTokens: Number(usage?.completionTokens ?? usage?.completion_tokens) || 0,
      replied: Boolean(replied),
      proactive: Boolean(proactive),
      now
    });
  }

  observeSkippedBatch(chatKey, { entries = [], selfId = '', now = this.now() } = {}) {
    if (!chatKey) return;
    const st = this.#decayedState(chatKey, now);
    this.vitality.recordSkippedBatch(chatKey, {
      entries,
      selfId,
      lastBotReplyAt: st.lastBotReplyAt,
      now
    });
  }

  previewProbability(chatKey, { baseProbability = 50, entries = [], selfId = '', interestKeywords = null, now = this.now() } = {}) {
    const base = clamp(Number(baseProbability), 0, 100);
    const cfg = this.#cfg();
    const st = this.#decayedState(chatKey, now);
    if (!cfg.enabled || base <= 0 || base >= 100) {
      return {
        enabled: cfg.enabled,
        baseProbability: base,
        probability: base,
        focus: Math.round(st.focus * 1000) / 1000,
        consecutiveReplies: st.consecutiveReplies,
        stateLabel: stateLabelOf(st.focus),
        interestHits: []
      };
    }
    const hits = matchInterestKeywords(entries, interestKeywords || this.#interestKeywords());
    let projectedFocus = st.focus;
    if (hits.length) projectedFocus += Math.min(0.24, 0.14 + (hits.length - 1) * 0.05);
    const sinceBot = st.lastBotReplyAt ? now - st.lastBotReplyAt : Infinity;
    if (sinceBot <= cfg.momentumWindowMs && entries.length > 0) projectedFocus += 0.18;
    else if (entries.length >= 3) projectedFocus += 0.08;
    else if (entries.length > 0) projectedFocus += 0.04;
    projectedFocus = clamp(projectedFocus, 0.08, 1);

    const norm = clamp((projectedFocus - 0.08) / 0.92, 0, 1);
    const mult = cfg.minFloorRatio + norm * (cfg.maxBoostRatio - cfg.minFloorRatio);
    let prob = base * mult;
    if (st.consecutiveReplies >= cfg.fatigueStartReplies) {
      const extra = st.consecutiveReplies - cfg.fatigueStartReplies + 1;
      prob -= extra * cfg.fatiguePenaltyPerReply;
    }
    traceWeight({ base, focus: projectedFocus, multiplier: mult, fatigue: base * mult - prob });
    prob = Math.round(clamp(prob, cfg.minProbabilityFloor, cfg.maxProbabilityCap) * 10) / 10;
    traceWeight({ flow: prob });
    let vitality = null;
    if (cfg.vitalityEnabled && String(chatKey || '').startsWith('group:')) {
      vitality = this.vitality.modulateGroupProbability(chatKey, {
        heartflowProb: prob,
        entries,
        selfId,
        lastBotReplyAt: st.lastBotReplyAt,
        consecutiveReplies: st.consecutiveReplies,
        minFloor: cfg.minProbabilityFloor,
        maxCap: cfg.maxProbabilityCap,
        quietHours: cfg.quietHours,
        now
      });
      prob = vitality.probability;
    }
    traceWeight({ probability: prob });
    return {
      enabled: true,
      baseProbability: base,
      probability: prob,
      focus: Math.round(projectedFocus * 1000) / 1000,
      consecutiveReplies: st.consecutiveReplies,
      stateLabel: stateLabelOf(projectedFocus),
      interestHits: hits,
      ...(vitality ? { vitality } : {})
    };
  }

  evaluateProbability(chatKey, { baseProbability = 50, entries = [], selfId = '', interestKeywords = null, now = this.now() } = {}) {
    const base = clamp(Number(baseProbability), 0, 100);
    const cfg = this.#cfg();
    if (!cfg.enabled || base <= 0 || base >= 100) {
      return {
        enabled: cfg.enabled,
        baseProbability: base,
        probability: base,
        focus: this.#decayedState(chatKey, now).focus,
        consecutiveReplies: 0,
        stateLabel: stateLabelOf(this.#decayedState(chatKey, now).focus),
        interestHits: []
      };
    }
    const st = this.observeIncoming(chatKey, { entries, interestKeywords, now });
    // Map focus [0.08, 1.0] -> multiplier [minFloorRatio, maxBoostRatio]
    const norm = clamp((st.focus - 0.08) / 0.92, 0, 1);
    const mult = cfg.minFloorRatio + norm * (cfg.maxBoostRatio - cfg.minFloorRatio);
    let prob = base * mult;
    if (st.consecutiveReplies >= cfg.fatigueStartReplies) {
      const extra = st.consecutiveReplies - cfg.fatigueStartReplies + 1;
      prob -= extra * cfg.fatiguePenaltyPerReply;
    }
    prob = Math.round(clamp(prob, cfg.minProbabilityFloor, cfg.maxProbabilityCap) * 10) / 10;
    let vitality = null;
    if (cfg.vitalityEnabled && String(chatKey || '').startsWith('group:')) {
      vitality = this.vitality.modulateGroupProbability(chatKey, {
        heartflowProb: prob,
        entries,
        selfId,
        lastBotReplyAt: st.lastBotReplyAt,
        consecutiveReplies: st.consecutiveReplies,
        minFloor: cfg.minProbabilityFloor,
        maxCap: cfg.maxProbabilityCap,
        quietHours: cfg.quietHours,
        now
      });
      prob = vitality.probability;
    }
    return {
      enabled: true,
      baseProbability: base,
      probability: prob,
      focus: Math.round(st.focus * 1000) / 1000,
      consecutiveReplies: st.consecutiveReplies,
      stateLabel: stateLabelOf(st.focus),
      interestHits: st.lastInterestHits || [],
      ...(vitality ? { vitality } : {})
    };
  }

  formatForPrompt(chatKey, { now = this.now() } = {}) {
    const cfg = this.#cfg();
    if (!cfg.enabled) return '';
    const st = chatKey ? this.#decayedState(chatKey, now) : null;
    const basePrompt = cfg.driftEnabled ? buildAttentionDriftPrompt(cfg, st) : '';
    if (!cfg.vitalityEnabled) return basePrompt;
    const vitalityLine = this.vitality.buildVitalityPromptLine(chatKey, {
      lastBotReplyAt: st?.lastBotReplyAt || 0,
      consecutiveReplies: st?.consecutiveReplies || 0,
      now
    });
    if (!basePrompt) return vitalityLine || '';
    return vitalityLine ? `${basePrompt}\n${vitalityLine}` : basePrompt;
  }

  status(now = this.now()) {
    const cfg = this.#cfg();
    const chats = {};
    for (const ck of this.chats.keys()) {
      const st = this.#decayedState(ck, now);
      chats[ck] = {
        focus: Math.round(st.focus * 1000) / 1000,
        stateLabel: stateLabelOf(st.focus),
        consecutiveReplies: st.consecutiveReplies,
        lastBotReplyAt: st.lastBotReplyAt,
        lastActivityAt: st.lastActivityAt
      };
    }
    return { config: cfg, trackedChats: this.chats.size, vitality: this.vitality.status(now), chats };
  }
}