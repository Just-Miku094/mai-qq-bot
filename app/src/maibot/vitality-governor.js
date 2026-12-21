import { traceWeight } from '../core/decision-trace.js';
// 5-hour rolling quota-aware vitality governor & zero-token group signal router.
// - Dampens closed peer-to-peer cross-talk (@someone_else) and lone cold stickers so tokens
//   are not wasted on messages the bot should not interrupt.
// - Boosts genuine open group chatter (questions, media/cards, multi-person banter) and
//   gently breaks long silence droughts when rolling 5-hour upstream quota headroom is abundant.
import fs from 'node:fs';
import path from 'node:path';

export const WINDOW_5H_MS = 5 * 3600 * 1000;
const RETENTION_24H_MS = 24 * 3600 * 1000;
const MAX_RUN_LEDGER = 600;
const MAX_DROUGHT_CHATS = 128;

const GENERAL_CALL_RE = /大家|群友们|有人吗|有人知道|谁懂|兄弟们|姐妹们|各位/;
const AT_OTHER_RE = /@(?!全体成员|所有人)\S+/;
const QUOTE_PREFIX_RE = /^\[引用#[^\]]+\]/;
const STICKER_OR_FACE_RE = /\[(?:动画表情|表情包[^\]]*|QQ表情[^\]]*)\]/g;
const OPEN_HOOK_RE = /[?？]|怎么|肿么|肿摸|啥|为什么|为啥|有没有|好不好|好看|好听|推荐|谁懂|哪里|多少|觉得|评价|没人理|没人看|没人夸|看看|离谱|卧槽|笑死|哈哈|牛逼|绝了/;
const RICH_MEDIA_RE = /\[(?:图片|视频|卡片|音乐|分享)[^\]]*\]|https?:\/\/|bilibili|b23\.tv/i;
const LOW_SIGNAL_CLOSER_RE = /^(?:好吧|好滴|好的|好嘞|好哒|行吧|行|嗯+|哦+|噢+|喔+|呃+|额+|啊这|也是|确实|收到|了解|原来如此|这样啊|好家伙|笑死|哈哈+|嘿嘿+|呜呜+|喵+|汪+|草+|噗+|啧+|略+)$/iu;
const REPEATED_UNIT_RE = /^(.{1,2})\1+$/u;
const HHMM_RE = /^(\d{2}):(\d{2})$/;

function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

function parseHhMm(str) {
  const m = HHMM_RE.exec(String(str || '').trim());
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (!Number.isInteger(hh) || !Number.isInteger(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
  return hh * 60 + mm;
}

export function resolveQuietHoursMult(quietHours, nowMs = Date.now()) {
  if (!quietHours || typeof quietHours !== 'object' || Array.isArray(quietHours) || quietHours.enabled === false) {
    return 1;
  }
  const startMin = parseHhMm(quietHours.start);
  const endMin = parseHhMm(quietHours.end);
  if (startMin === null || endMin === null || startMin === endMin) return 1;
  const tz = String(quietHours.tz || 'Asia/Shanghai').trim() || 'Asia/Shanghai';
  let curMin = null;
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23'
    }).formatToParts(new Date(Number(nowMs) || Date.now()));
    const hh = Number(parts.find((p) => p.type === 'hour')?.value);
    const mm = Number(parts.find((p) => p.type === 'minute')?.value);
    if (Number.isFinite(hh) && Number.isFinite(mm)) {
      curMin = (hh % 24) * 60 + mm;
    }
  } catch {
    return 1;
  }
  if (curMin === null) return 1;
  const inWindow = startMin < endMin
    ? (curMin >= startMin && curMin < endMin)
    : (curMin >= startMin || curMin < endMin);
  if (!inWindow) return 1;
  return clamp(Number(quietHours.mult ?? 0.25), 0.05, 1);
}

export function entryTargetsOtherHuman(entry, selfId) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.mentionsSelf || entry.mentions_self) return false;
  const selfStr = String(selfId || '').trim();
  const targetStr = String(entry.targetUserId || entry.target_user_id || '').trim();
  const text = String(entry.text || '').trim();
  if (selfStr && targetStr && targetStr === selfStr) return false;
  if (targetStr && (!selfStr || targetStr !== selfStr)) return true;
  if (AT_OTHER_RE.test(text)) return true;
  const replySenderId = String(entry.reply?.senderId || '').trim();
  if (QUOTE_PREFIX_RE.test(text) && replySenderId && (!selfStr || replySenderId !== selfStr)) {
    return true;
  }
  return false;
}

export function isLoneStickerOrNoise(entry) {
  if (!entry || typeof entry !== 'object') return true;
  if (entry.mentionsSelf || entry.mentions_self) return false;
  const media = Array.isArray(entry.media) ? entry.media : [];
  if (media.some((m) => m && !m.isSticker)) return false;
  const raw = String(entry.text || '').trim();
  if (RICH_MEDIA_RE.test(raw)) return false;
  const stripped = raw.replace(STICKER_OR_FACE_RE, '').replace(/[\s\p{P}\p{S}]/gu, '').trim();
  if (/[?？]/.test(raw) && stripped.length >= 2) return false;
  if (stripped.length <= 1) return true;
  if (LOW_SIGNAL_CLOSER_RE.test(stripped)) return true;
  if (stripped.length <= 6 && REPEATED_UNIT_RE.test(stripped)) return true;
  return false;
}

/**
 * Zero-token pre-roll classifier for unread group batches.
 * Distinguishes closed @someone_else cross-talk & lone stickers from open hookable group banter.
 */
export function analyzeGroupSignal(entries = [], { selfId = '' } = {}) {
  const list = Array.isArray(entries) ? entries.filter((e) => e && typeof e === 'object') : [];
  if (list.length === 0) {
    return { signalKind: 'empty', signalMult: 1, openHookBonus: 0 };
  }

  const texts = list.map((e) => String(e.text || '').trim());
  const hasGeneralCall = texts.some((t) => GENERAL_CALL_RE.test(t.replace(/@\S+/g, '')));

  if (!hasGeneralCall && list.every((e) => entryTargetsOtherHuman(e, selfId))) {
    return { signalKind: 'cross_talk_others', signalMult: 0.24, openHookBonus: 0 };
  }

  if (list.every((e) => isLoneStickerOrNoise(e))) {
    return { signalKind: 'lone_sticker_or_face', signalMult: 0.30, openHookBonus: 0 };
  }

  const openEntries = list.filter((e) => !entryTargetsOtherHuman(e, selfId));
  let openHookBonus = 0;
  if (openEntries.some((e) => OPEN_HOOK_RE.test(String(e.text || '')))) {
    openHookBonus += 11;
  }
  if (openEntries.some((e) => {
    const media = Array.isArray(e.media) ? e.media : [];
    return media.some((m) => m && !m.isSticker) || RICH_MEDIA_RE.test(String(e.text || ''));
  })) {
    openHookBonus += 10;
  }
  const openSenders = new Set(
    openEntries
      .map((e) => String(e.senderId || e.sender_id || e.senderName || e.sender_name || '').trim())
      .filter(Boolean)
  );
  if (openSenders.size >= 2) {
    openHookBonus += 6;
  }
  openHookBonus = Math.min(22, openHookBonus);

  return {
    signalKind: openHookBonus > 0 ? 'open_hook' : 'open_plain',
    signalMult: 1,
    openHookBonus
  };
}

export class VitalityGovernor {
  constructor({ dataDir = '', now = () => Date.now(), upstreamQuotaProvider = null } = {}) {
    this.dataDir = String(dataDir || '').trim();
    this.stateFile = this.dataDir ? path.join(this.dataDir, 'maibot-vitality.json') : '';
    this.now = now;
    this.upstreamQuotaProvider = typeof upstreamQuotaProvider === 'function' ? upstreamQuotaProvider : null;
    this.runs = [];
    this.droughtByChat = new Map();
    this.saveTimer = null;
    this.#load();
  }

  setUpstreamQuotaProvider(fn) {
    this.upstreamQuotaProvider = typeof fn === 'function' ? fn : null;
  }

  #load() {
    if (!this.stateFile || !fs.existsSync(this.stateFile)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      const cutoff = this.now() - RETENTION_24H_MS;
      if (Array.isArray(parsed?.runs)) {
        this.runs = parsed.runs
          .filter((r) => r && Number(r.ts) >= cutoff)
          .slice(-MAX_RUN_LEDGER)
          .map((r) => ({
            ts: Number(r.ts) || 0,
            prompt: Math.max(0, Number(r.prompt) || 0),
            cached: Math.max(0, Number(r.cached) || 0),
            out: Math.max(0, Number(r.out) || 0),
            replied: Boolean(r.replied)
          }));
      }
      const dMap = parsed?.droughtByChat && typeof parsed.droughtByChat === 'object' ? parsed.droughtByChat : {};
      for (const [ck, st] of Object.entries(dMap)) {
        if (!st || typeof st !== 'object') continue;
        this.droughtByChat.set(ck, {
          unansweredBatches: clamp(Math.round(Number(st.unansweredBatches) || 0), 0, 20),
          lastReplyAt: Number(st.lastReplyAt) || 0,
          updatedAt: Number(st.updatedAt) || 0
        });
      }
    } catch { /* ignore corrupt vitality state */ }
  }

  #scheduleSave() {
    if (!this.stateFile) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      try {
        const droughtObj = {};
        for (const [k, v] of this.droughtByChat.entries()) droughtObj[k] = v;
        fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
        const tmp = `${this.stateFile}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify({
          version: 1,
          runs: this.runs.slice(-MAX_RUN_LEDGER),
          droughtByChat: droughtObj
        }, null, 2), { mode: 0o600 });
        fs.renameSync(tmp, this.stateFile);
      } catch { /* non-fatal persistence */ }
    }, 500);
    this.saveTimer.unref?.();
  }

  #pruneRuns(nowMs) {
    const cutoff = nowMs - RETENTION_24H_MS;
    if (this.runs.length && this.runs[0].ts < cutoff) {
      this.runs = this.runs.filter((r) => r.ts >= cutoff);
    }
    if (this.runs.length > MAX_RUN_LEDGER) {
      this.runs = this.runs.slice(-MAX_RUN_LEDGER);
    }
  }

  #pruneDrought() {
    if (this.droughtByChat.size <= MAX_DROUGHT_CHATS) return;
    const sorted = [...this.droughtByChat.entries()].sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0));
    this.droughtByChat = new Map(sorted.slice(0, MAX_DROUGHT_CHATS));
  }

  resetChatDrought(chatKey, now = this.now()) {
    if (!chatKey) return;
    this.droughtByChat.set(chatKey, { unansweredBatches: 0, lastReplyAt: now, updatedAt: now });
    this.#pruneDrought();
    this.#scheduleSave();
  }

  recordRun(chatKey, {
    promptTokens = 0,
    cachedTokens = 0,
    completionTokens = 0,
    replied = false,
    proactive = false,
    now = this.now()
  } = {}) {
    this.runs.push({
      ts: now,
      prompt: Math.max(0, Number(promptTokens) || 0),
      cached: Math.max(0, Number(cachedTokens) || 0),
      out: Math.max(0, Number(completionTokens) || 0),
      replied: Boolean(replied)
    });
    this.#pruneRuns(now);

    if (chatKey) {
      if (replied) {
        this.droughtByChat.set(chatKey, { unansweredBatches: 0, lastReplyAt: now, updatedAt: now });
      } else if (!proactive && String(chatKey).startsWith('group:')) {
        const cur = this.droughtByChat.get(chatKey) || { unansweredBatches: 0, lastReplyAt: 0, updatedAt: now };
        this.droughtByChat.set(chatKey, {
          ...cur,
          unansweredBatches: Math.min(20, (cur.unansweredBatches || 0) + 1),
          updatedAt: now
        });
      }
      this.#pruneDrought();
    }
    this.#scheduleSave();
  }

  recordSkippedBatch(chatKey, { entries = [], selfId = '', lastBotReplyAt = 0, now = this.now() } = {}) {
    if (!String(chatKey || '').startsWith('group:')) return;
    const sig = analyzeGroupSignal(entries, { selfId });
    if (sig.signalKind === 'cross_talk_others' || sig.signalKind === 'lone_sticker_or_face' || sig.signalKind === 'empty') {
      return;
    }
    const sinceReply = lastBotReplyAt ? Math.max(0, now - lastBotReplyAt) : Infinity;
    if (sinceReply < 12 * 60_000) return;
    const cur = this.droughtByChat.get(chatKey) || { unansweredBatches: 0, lastReplyAt: lastBotReplyAt || 0, updatedAt: now };
    this.droughtByChat.set(chatKey, {
      ...cur,
      unansweredBatches: Math.min(20, (cur.unansweredBatches || 0) + 1),
      updatedAt: now
    });
    this.#pruneDrought();
    this.#scheduleSave();
  }

  quotaSnapshot(now = this.now()) {
    const cutoff5h = now - WINDOW_5H_MS;
    let runs5h = 0;
    let replied5h = 0;
    let freshTokens5h = 0;
    let cachedTokens5h = 0;
    let outTokens5h = 0;
    for (let i = this.runs.length - 1; i >= 0; i -= 1) {
      const r = this.runs[i];
      if (r.ts < cutoff5h) continue;
      runs5h += 1;
      if (r.replied) replied5h += 1;
      freshTokens5h += Math.max(0, r.prompt - r.cached);
      cachedTokens5h += r.cached;
      outTokens5h += r.out;
    }
    const effectiveTokens5h = Math.round(freshTokens5h + cachedTokens5h * 0.12 + outTokens5h * 3);
    const upstream = (() => { try { return this.upstreamQuotaProvider?.(now) || null; } catch { return null; } })();
    if (
      upstream && upstream.available && upstream.fetchedAt
      && (now - Number(upstream.fetchedAt)) <= 90 * 60_000
      && upstream.gemini && Number.isFinite(upstream.gemini.remainingFraction)
      && upstream.pace
    ) {
      const paceMode = String(upstream.pace.mode || 'balanced');
      const mode = (paceMode === 'sprint' || paceMode === 'abundant')
        ? 'abundant'
        : (paceMode === 'conserving' ? 'conserving' : 'balanced');
      return {
        mode,
        paceMode,
        paceLabel: String(upstream.pace.label || ''),
        source: 'upstream-pro-quota',
        quotaMult: Math.round(Number(upstream.pace.quotaMult || 1) * 100) / 100,
        loadRatio: Math.round((1 - upstream.gemini.remainingFraction) * 1000) / 1000,
        upstreamGeminiPct: upstream.gemini.remainingPct,
        upstreamClaudePct: upstream.claude?.remainingPct ?? null,
        upstreamResetAt: upstream.gemini.resetTime || null,
        upstreamMinutesToReset: upstream.gemini.minutesToReset ?? null,
        runs5h,
        replied5h,
        freshTokens5h,
        cachedTokens5h,
        outTokens5h,
        effectiveTokens5h
      };
    }

    const loadRatio = Math.max(runs5h / 55, effectiveTokens5h / 2_000_000);

    let mode = 'abundant';
    let quotaMult = 1.36;
    if (loadRatio <= 0.55) {
      mode = 'abundant';
      quotaMult = 1.36 - (loadRatio / 0.55) * 0.14; // 1.36 -> 1.22
    } else if (loadRatio <= 1.15) {
      mode = 'balanced';
      quotaMult = 1.22 - ((loadRatio - 0.55) / 0.60) * 0.30; // 1.22 -> 0.92
    } else {
      mode = 'conserving';
      quotaMult = clamp(0.92 - ((loadRatio - 1.15) / 0.85) * 0.30, 0.62, 0.92);
    }

    return {
      mode,
      source: 'local-estimate',
      quotaMult: Math.round(quotaMult * 100) / 100,
      loadRatio: Math.round(loadRatio * 1000) / 1000,
      runs5h,
      replied5h,
      freshTokens5h,
      cachedTokens5h,
      outTokens5h,
      effectiveTokens5h
    };
  }

  modulateGroupProbability(chatKey, {
    heartflowProb = 0,
    entries = [],
    selfId = '',
    lastBotReplyAt = 0,
    consecutiveReplies = 0,
    minFloor = 5,
    maxCap = 88,
    quietHours = null,
    now = this.now(),
    forceQuotaEval = false
  } = {}) {
    const sig = analyzeGroupSignal(entries, { selfId });
    const useLiveQuota = Boolean(this.dataDir) || forceQuotaEval || this.runs.length > 0;
    const q = useLiveQuota
      ? this.quotaSnapshot(now)
      : { mode: 'balanced', quotaMult: 1, runs5h: 0, effectiveTokens5h: 0, loadRatio: 0 };

    const droughtSt = this.droughtByChat.get(chatKey);
    const unanswered = droughtSt?.unansweredBatches || 0;
    const effectiveLastReply = Math.max(Number(lastBotReplyAt) || 0, Number(droughtSt?.lastReplyAt) || 0);
    const sinceReplyMs = effectiveLastReply ? Math.max(0, now - effectiveLastReply) : Infinity;

    let prob;
    let droughtBonus = 0;
    if (sig.signalKind === 'cross_talk_others' || sig.signalKind === 'lone_sticker_or_face') {
      prob = heartflowProb * sig.signalMult;
    } else if (consecutiveReplies >= 2) {
      prob = heartflowProb * Math.min(0.9, q.quotaMult);
    } else if (consecutiveReplies === 1) {
      prob = heartflowProb * Math.min(0.95, q.quotaMult) + sig.openHookBonus * 0.35;
    } else {
      droughtBonus = (unanswered >= 2 && sinceReplyMs >= 15 * 60_000 && consecutiveReplies === 0)
        ? Math.min(24, (unanswered - 1) * 4.5)
        : 0;
      if (droughtBonus > 0) {
        prob = heartflowProb * q.quotaMult + (sig.openHookBonus + droughtBonus) * Math.min(1.15, q.quotaMult);
      } else {
        prob = heartflowProb * Math.min(1.12, q.quotaMult) + sig.openHookBonus * 0.65;
      }
    }

    const quietMult = resolveQuietHoursMult(quietHours, now);
    traceWeight({ signal: sig.signalMult, hook: sig.openHookBonus, drought: droughtBonus, quiet: quietMult, quota: q.quotaMult });
    const effectiveFloor = quietMult < 1
      ? Math.min(minFloor, Math.max(1.5, Math.round(minFloor * quietMult * 10) / 10))
      : minFloor;
    if (quietMult < 1) {
      prob *= quietMult;
    }
    prob = Math.round(clamp(prob, effectiveFloor, maxCap) * 10) / 10;
    return {
      probability: prob,
      signalKind: sig.signalKind,
      openHookBonus: sig.openHookBonus,
      droughtBonus: Math.round(droughtBonus * 10) / 10,
      unansweredBatches: unanswered,
      quietMult,
      quotaMode: q.mode,
      quotaMult: q.quotaMult,
      runs5h: q.runs5h,
      effectiveTokens5h: q.effectiveTokens5h
    };
  }

  buildVitalityPromptLine(chatKey, {
    lastBotReplyAt = 0,
    consecutiveReplies = 0,
    now = this.now(),
    forceQuotaEval = false
  } = {}) {
    if (!String(chatKey || '').startsWith('group:')) return '';
    const useLiveQuota = Boolean(this.dataDir) || forceQuotaEval || this.runs.length > 0;
    const q = useLiveQuota
      ? this.quotaSnapshot(now)
      : { mode: 'balanced', quotaMult: 1, runs5h: 0, effectiveTokens5h: 0 };
    const droughtSt = this.droughtByChat.get(chatKey);
    const unanswered = droughtSt?.unansweredBatches || 0;
    const effectiveLastReply = Math.max(Number(lastBotReplyAt) || 0, Number(droughtSt?.lastReplyAt) || 0);
    const sinceReplyMs = effectiveLastReply ? Math.max(0, now - effectiveLastReply) : Infinity;

    if (q.mode === 'conserving') {
      return '- 当前活力与余量节奏：近 5 小时对话较密集（收敛巡航）—— 优先回应找你的话或最有意思的亮点，普通路过闲聊可从容旁听。';
    }
    if (unanswered >= 3 && sinceReplyMs >= 20 * 60_000) {
      return '- 当前活力与余量节奏：群里已聊了好一阵子你还没冒头，且当前额度很充裕 —— 只要眼前这批消息不是别人一对一私事问答，对上电波时不妨顺着眼前槽点或气氛轻巧搭半句短话/表情包自然露个面，没自然切口就继续旁观。';
    }
    if (consecutiveReplies >= 2) {
      return '- 当前活力与余量节奏：你刚在群里连着接过话了 —— 除非对方正追着问你或抛来特别对味的新切口，若话题已落音或只是随口应声/省略号/纯表情，直接安静收手（finish）留白就好，不抢最后一句话垫底。';
    }
    return '';
  }

  status(now = this.now()) {
    const q = this.quotaSnapshot(now);
    const drought = {};
    for (const [ck, st] of this.droughtByChat.entries()) {
      if (st.unansweredBatches > 0) {
        drought[ck] = { unansweredBatches: st.unansweredBatches, lastReplyAt: st.lastReplyAt };
      }
    }
    return { ...q, drought };
  }
}
