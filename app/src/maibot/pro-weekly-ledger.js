// Google AI Pro 双周期（5h 瞬时 × 7d 周视界）配额解析与持久化滚动燃耗账本（2026-12-10）。
// - 解析本机 agy usage 返回的短周期和周配额，统计仅代表实际采样。
// - 对 Google AI Pro 一方无周硬顶的 Gemini 4（5h × 33.6 轮滚动制）持久化记录 7 日真实燃耗罐数与每日曲线；
// - 绝不存储或暴露 OAuth 令牌、Project ID 等任何敏感字段。
import fs from 'node:fs';
import path from 'node:path';

const WEEK_MINUTES = 7 * 24 * 60;
const CST_OFFSET_MS = 8 * 3600_000;
const REFERENCE_WEEKLY_TANKS = 10;
const THEORETICAL_WEEKLY_TANKS = 33.6;
const MAX_STORED_DAYS = 10;

function clamp(v, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
}

function clamp01(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(1, n));
}

function round1(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 10) / 10;
}

export function normalizeResetTime(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') {
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? raw : null;
  }
  if (typeof raw === 'object' && Number.isFinite(Number(raw.seconds))) {
    const ms = Number(raw.seconds) * 1000 + Math.round((Number(raw.nanos) || 0) / 1e6);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  return null;
}

export function parseResetMinutes(resetTime, now) {
  const iso = normalizeResetTime(resetTime);
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return Math.max(0, Math.round((ms - now) / 60_000));
}

function readBucketFraction(bucket) {
  if (!bucket || typeof bucket !== 'object') return null;
  if (bucket.remainingFraction !== undefined && bucket.remainingFraction !== null) {
    return clamp01(bucket.remainingFraction);
  }
  // proto3 JSON 序列化会省略数值 0；若 bucket 存在且带 resetTime 或 bucketId，缺失 remainingFraction 表示已耗尽（0%）
  if (bucket.resetTime || bucket.bucketId) return 0;
  return null;
}

export function formatDurationZh(minutes) {
  if (minutes == null || !Number.isFinite(Number(minutes))) return '未知';
  const total = Math.max(0, Math.round(Number(minutes)));
  if (total < 60) return `${total}分钟`;
  if (total < 1440) {
    const h = Math.floor(total / 60);
    const m = total % 60;
    return m ? `${h}小时${m}分` : `${h}小时`;
  }
  const d = Math.floor(total / 1440);
  const h = Math.floor((total % 1440) / 60);
  return h ? `${d}天${h}小时` : `${d}天`;
}

export function cstDayKeyOf(ms = Date.now()) {
  const t = Number.isFinite(Number(ms)) ? Number(ms) : Date.now();
  return new Date(t + CST_OFFSET_MS).toISOString().slice(0, 10);
}

function enrichWeeklyBucket(bucket, now) {
  const rem = readBucketFraction(bucket);
  if (rem === null) return null;
  const remainingPct = round1(rem * 100);
  const usedPct = round1(100 - remainingPct);
  const resetTime = normalizeResetTime(bucket?.resetTime);
  const minutesToReset = parseResetMinutes(resetTime, now);
  const resetCountdown = formatDurationZh(minutesToReset);
  const weekElapsedPct = minutesToReset === null
    ? null
    : round1(clamp(((WEEK_MINUTES - minutesToReset) / WEEK_MINUTES) * 100, 0, 100));
  const paceRatio = weekElapsedPct === null
    ? 0
    : Number((usedPct / Math.max(4, weekElapsedPct)).toFixed(2));

  let paceMode = 'healthy';
  let paceLabel = '周余量充沛';
  if (minutesToReset !== null && minutesToReset <= 1440 && remainingPct >= 25) {
    paceMode = 'harvest';
    paceLabel = '临周重置收割期';
  } else if (remainingPct < 22) {
    paceMode = 'shield_reserve';
    paceLabel = '周护盾保留期';
  } else if (paceRatio > 1.85 && remainingPct < 65) {
    paceMode = 'fast';
    paceLabel = '周消耗偏快';
  }

  return {
    source: 'google_official',
    bucketId: String(bucket?.bucketId || ''),
    displayName: String(bucket?.displayName || 'Weekly Limit'),
    remainingFraction: Number(rem.toFixed(4)),
    remainingPct,
    usedPct,
    resetTime,
    minutesToReset,
    resetCountdown,
    weekElapsedPct,
    paceRatio,
    paceMode,
    paceLabel
  };
}

function enrich5hBucket(bucket, now) {
  const rem = readBucketFraction(bucket);
  if (rem === null) return null;
  const resetTime = normalizeResetTime(bucket?.resetTime);
  const minutesToReset = parseResetMinutes(resetTime, now);
  return {
    bucketId: String(bucket?.bucketId || ''),
    remainingFraction: Number(rem.toFixed(4)),
    remainingPct: round1(rem * 100),
    resetTime,
    minutesToReset,
    resetCountdown: formatDurationZh(minutesToReset)
  };
}

/**
 * 解析归一化后的额度摘要，支持旧账本及官方 CLI 的四个额度窗口。
 */
export function parseOfficialQuotaSummary(summary, now = Date.now()) {
  const result = {
    claudeWeekly: null,
    claude5h: null,
    geminiWeekly: null,
    gemini5h: null,
    bankedResetsCount: Array.isArray(summary?.bankedResets) ? summary.bankedResets.length : 0
  };
  if (!summary || typeof summary !== 'object') return result;

  const entries = [];
  for (const grp of Array.isArray(summary.groups) ? summary.groups : []) {
    const groupHint = `${grp?.displayName || ''} ${grp?.description || ''}`;
    for (const b of Array.isArray(grp?.buckets) ? grp.buckets : []) {
      entries.push({ bucket: b, groupHint });
    }
  }
  for (const b of Array.isArray(summary.buckets) ? summary.buckets : []) {
    entries.push({ bucket: b, groupHint: '' });
  }

  for (const { bucket, groupHint } of entries) {
    if (!bucket || typeof bucket !== 'object') continue;
    const id = String(bucket.bucketId || '').trim().toLowerCase();
    const win = String(bucket.window || '').trim().toLowerCase();
    const hint = `${id} ${bucket.displayName || ''} ${groupHint}`;
    const is3p = id.startsWith('3p-') || /claude|gpt|3p/i.test(hint);
    const is1p = id.startsWith('1p-') || /gemini|1p/i.test(hint);

    if (id === '3p-weekly' || (win === 'weekly' && is3p)) {
      result.claudeWeekly = enrichWeeklyBucket(bucket, now);
    } else if (id === '3p-5h' || (win === '5h' && is3p)) {
      result.claude5h = enrich5hBucket(bucket, now);
    } else if (id === 'gemini-weekly' || id === '1p-weekly' || (win === 'weekly' && is1p)) {
      result.geminiWeekly = enrichWeeklyBucket(bucket, now);
    } else if (id === 'gemini-5h' || id === '1p-5h' || (win === '5h' && is1p)) {
      result.gemini5h = enrich5hBucket(bucket, now);
    }
  }
  return result;
}

// 仅保存四项额度的数字和时间。忽略命令原文、账户、描述和未知字段。
function snapshotOf(summary, fetchedAt) {
  if (!Number.isFinite(fetchedAt) || fetchedAt <= 0) return null;
  const parsed = parseOfficialQuotaSummary(summary, fetchedAt);
  const buckets = [];
  for (const [bucketId, entry] of [
    ['gemini-5h', parsed.gemini5h], ['3p-5h', parsed.claude5h],
    ['gemini-weekly', parsed.geminiWeekly], ['3p-weekly', parsed.claudeWeekly]
  ]) {
    if (!entry) continue;
    const reset = Date.parse(entry.resetTime);
    buckets.push({ bucketId, remainingFraction: entry.remainingFraction,
      resetTime: Number.isFinite(reset) ? new Date(reset).toISOString() : null });
  }
  return buckets.length ? { fetchedAt, buckets } : null;
}

function emptyState() {
  return { version: 1, last: { gemini: null, claude: null }, days: {} };
}

export class ProWeeklyLedger {
  constructor({ filePath = '' } = {}) {
    this.explicitFilePath = filePath;
    this.state = null;
  }

  #resolveFilePath() {
    if (this.explicitFilePath === null) return null;
    if (this.explicitFilePath) return this.explicitFilePath;
    const dataDir = process.env.QQ_AGENT_DATA_DIR || path.resolve('data');
    return path.join(dataDir, 'pro-quota-ledger.json');
  }

  #load() {
    if (this.state) return this.state;
    const fp = this.#resolveFilePath();
    if (!fp) {
      this.state = emptyState();
      return this.state;
    }
    try {
      if (fs.existsSync(fp)) {
        const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          this.state = {
            version: 1,
            snapshot: snapshotOf(parsed.snapshot, parsed.snapshot?.fetchedAt),
            last: {
              gemini: parsed?.last?.gemini || null,
              claude: parsed?.last?.claude || null
            },
            days: parsed?.days && typeof parsed.days === 'object' ? { ...parsed.days } : {}
          };
          return this.state;
        }
      }
    } catch { /* 损坏账本静默重建 */ }
    this.state = emptyState();
    return this.state;
  }

  #save() {
    const fp = this.#resolveFilePath();
    if (!fp || !this.state) return;
    try {
      fs.mkdirSync(path.dirname(fp), { recursive: true });
      const tmp = `${fp}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, fp);
      try { fs.chmodSync(fp, 0o600); } catch { /* noop */ }
    } catch { /* 非关键持久化失败不影响主流程 */ }
  }

  #accumulate(kind, tank, now) {
    if (!tank || !Number.isFinite(tank.remainingFraction)) return;
    const st = this.#load();
    const prev = st.last[kind];
    const dayKey = cstDayKeyOf(now);
    const resetKey = String(tank.resetTime || '');
    let deltaPct = 0;

    if (!prev || prev.resetTime !== resetKey) {
      if (tank.remainingFraction < 0.9995) {
        deltaPct = (1 - tank.remainingFraction) * 100;
      }
    } else if (tank.remainingFraction < prev.remainingFraction) {
      deltaPct = (prev.remainingFraction - tank.remainingFraction) * 100;
    }

    deltaPct = clamp(deltaPct, 0, 100);
    if (!st.days[dayKey] || typeof st.days[dayKey] !== 'object') {
      st.days[dayKey] = { geminiBurnPct: 0, claudeBurnPct: 0 };
    }
    const field = kind === 'gemini' ? 'geminiBurnPct' : 'claudeBurnPct';
    st.days[dayKey][field] = round1((Number(st.days[dayKey][field]) || 0) + deltaPct);
    st.last[kind] = {
      remainingFraction: Number(tank.remainingFraction.toFixed(4)),
      resetTime: resetKey,
      at: now
    };
  }

  #pruneDays(now) {
    const st = this.#load();
    const keys = Object.keys(st.days).sort();
    while (keys.length > MAX_STORED_DAYS) {
      const oldest = keys.shift();
      delete st.days[oldest];
    }
    // 同时清理早于 10 天前的日期键
    const cutoffKey = cstDayKeyOf(now - MAX_STORED_DAYS * 24 * 3600_000);
    for (const k of Object.keys(st.days)) {
      if (k < cutoffKey) delete st.days[k];
    }
  }

  lastSnapshot() {
    const st = this.#load();
    if (st.snapshot) return st.snapshot;
    // 旧文件只有两项短周期记录。按原始时间展示，不能由此推算周额度。
    const buckets = [];
    const at = Math.max(Number(st.last?.gemini?.at) || 0, Number(st.last?.claude?.at) || 0);
    for (const [bucketId, item] of [['gemini-5h', st.last?.gemini], ['3p-5h', st.last?.claude]]) {
      if (item?.at !== at || !Number.isFinite(item?.remainingFraction)) continue;
      buckets.push({ bucketId, remainingFraction: item.remainingFraction, resetTime: item.resetTime });
    }
    const snapshot = snapshotOf({ buckets }, at);
    return snapshot ? { ...snapshot, legacy: true } : null;
  }

  recordAndSummarize({ gemini5h = null, claude5h = null, officialSummary = null, now = Date.now(), readOnly = false } = {}) {
    const parsed = parseOfficialQuotaSummary(officialSummary, now);
    const effectiveGemini5h = parsed.gemini5h || gemini5h;
    const effectiveClaude5h = parsed.claude5h || claude5h;

    if (!readOnly) {
      this.#accumulate('gemini', effectiveGemini5h, now);
      this.#accumulate('claude', effectiveClaude5h, now);
      this.#pruneDays(now);
      this.#load().snapshot = snapshotOf(officialSummary, now);
      this.#save();
    }

    const st = this.#load();
    const dailySeries = [];
    for (let offset = 6; offset >= 0; offset -= 1) {
      const day = cstDayKeyOf(now - offset * 24 * 3600_000);
      const row = st.days[day] || {};
      dailySeries.push({
        day,
        geminiBurnPct: round1(Number(row.geminiBurnPct) || 0),
        claudeBurnPct: round1(Number(row.claudeBurnPct) || 0)
      });
    }

    const geminiBurn7dPct = round1(dailySeries.reduce((s, d) => s + d.geminiBurnPct, 0));
    const geminiBurn7dTanks = Number((geminiBurn7dPct / 100).toFixed(2));
    const claudeBurn7dPct = round1(dailySeries.reduce((s, d) => s + d.claudeBurnPct, 0));

    let geminiWeekly;
    if (parsed.geminiWeekly) {
      geminiWeekly = {
        ...parsed.geminiWeekly,
        source: 'google_official',
        policyLabel: '官方周限额',
        burned7dPct: geminiBurn7dPct,
        burned7dTanks: geminiBurn7dTanks
      };
    } else {
      const weeklyLockActive = Number.isFinite(effectiveGemini5h?.minutesToReset) && effectiveGemini5h.minutesToReset > 330;
      geminiWeekly = {
        source: 'rolling_ledger',
        policyLabel: weeklyLockActive ? '周冷却恢复中' : '未返回官方周桶 · 仅本地 7d 燃耗观测',
        weeklyLockActive,
        burned7dPct: geminiBurn7dPct,
        burned7dTanks: geminiBurn7dTanks,
        theoreticalWeeklyTanks: THEORETICAL_WEEKLY_TANKS,
        referenceWeeklyTanks: REFERENCE_WEEKLY_TANKS,
        remainingFraction: null,
        remainingPct: null,
        usedPct: null,
        resetCountdown: Number.isFinite(effectiveGemini5h?.minutesToReset)
          ? `${formatDurationZh(effectiveGemini5h.minutesToReset)}（5h刷新）`
          : '待同步'
      };
    }

    return {
      refinedGemini5h: parsed.gemini5h,
      refinedClaude5h: parsed.claude5h,
      weekly: {
        gemini: geminiWeekly,
        claude: parsed.claudeWeekly,
        claudeBurn7dPct,
        bankedResetsCount: parsed.bankedResetsCount,
        dailySeries
      }
    };
  }
}
