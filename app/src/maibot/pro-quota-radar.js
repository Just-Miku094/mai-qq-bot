// Google AI Pro 真实双油箱配额雷达 + 临重置冲刺调速 + ACP 磁盘卫生自净引擎（2026-12-10）。
// 安全红线：OAuth 令牌仅在内存内用于官方 Cloud Code PA 只读配额查询，绝不写入日志、状态文件或接口响应。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readAgyUsage } from './agy-quota.js';
import { ProWeeklyLedger, formatDurationZh, normalizeResetTime, parseResetMinutes as ledgerParseResetMinutes } from './pro-weekly-ledger.js';

const CLOUD_CODE_BASE = 'https://daily-cloudcode-pa.googleapis.com/v1internal';
const USER_AGENT_CHAIN = Object.freeze([
  process.env.AGY_QUOTA_USER_AGENT || 'antigravity/acp/1.3.0',
  'antigravity/hub/2.24.0'
]);
const QUOTA_ON_DEMAND_MIN_MS = 15 * 60_000;
const QUOTA_ON_DEMAND_MAX_MS = 25 * 60_000;
const TIER_TTL_MS = 6 * 3600_000;
const HYGIENE_INTERVAL_MS = 6 * 3600_000;
const SAFE_EPHEMERAL_DIRS = Object.freeze(['conversations', 'brain', 'annotations', 'log']);

function clamp01(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(1, n));
}

function readQuotaInfoFraction(qi) {
  if (!qi || typeof qi !== 'object') return null;
  if (qi.remainingFraction !== undefined && qi.remainingFraction !== null) {
    return clamp01(qi.remainingFraction);
  }
  return qi.resetTime ? 0 : null;
}

function extractTank(models, matcher, preferredKeys = [], now = Date.now()) {
  if (!models || typeof models !== 'object') return null;
  let picked = null;
  for (const key of preferredKeys) {
    const info = models[key];
    const frac = readQuotaInfoFraction(info?.quotaInfo);
    if (frac !== null) {
      picked = { key, qi: info.quotaInfo, frac };
      break;
    }
  }
  if (!picked) {
    for (const [key, info] of Object.entries(models)) {
      if (!matcher(key)) continue;
      const frac = readQuotaInfoFraction(info?.quotaInfo);
      if (frac !== null) {
        picked = { key, qi: info.quotaInfo, frac };
        break;
      }
    }
  }
  if (!picked) return null;
  const rem = picked.frac;
  const resetTime = normalizeResetTime(picked.qi.resetTime) || '';
  const minutesToReset = ledgerParseResetMinutes(resetTime, now);
  return {
    sampleModel: picked.key,
    remainingFraction: Number(rem.toFixed(4)),
    remainingPct: Math.round(rem * 1000) / 10,
    resetTime: resetTime || null,
    minutesToReset,
    resetCountdown: formatDurationZh(minutesToReset)
  };
}

/**
 * 结合 Gemini 主油箱余量、Claude 副油箱余量与距离 5h 重置剩余分钟数，计算自适应活力调速档位。
 */
export function computeQuotaPace(gemini, claude = null) {
  if (!gemini || !Number.isFinite(gemini.remainingFraction)) return null;
  const rem = gemini.remainingFraction;
  const claudeRem = claude && Number.isFinite(claude.remainingFraction) ? claude.remainingFraction : null;
  const mins = Number.isFinite(gemini.minutesToReset) ? gemini.minutesToReset : null;

  if (rem < 0.05) {
    if (claudeRem !== null && claudeRem >= 0.12) {
      return { mode: 'failover', label: '副油箱护航', quotaMult: 0.88 };
    }
    return { mode: 'conserving', label: '极低余量护航', quotaMult: 0.62 };
  }
  if (mins !== null && mins > 0 && ((rem >= 0.45 && mins <= 45) || (rem >= 0.70 && mins <= 90))) {
    return { mode: 'sprint', label: '临重置冲刺', quotaMult: 1.38 };
  }
  if (rem >= 0.50) {
    const mult = 1.22 + (rem - 0.50) * 0.28;
    return { mode: 'abundant', label: '余量充沛', quotaMult: Math.round(mult * 100) / 100 };
  }
  if (rem >= 0.22) {
    const mult = 0.94 + ((rem - 0.22) / 0.28) * 0.28;
    return { mode: 'balanced', label: '均衡巡航', quotaMult: Math.round(mult * 100) / 100 };
  }
  const mult = 0.64 + (rem / 0.22) * 0.28;
  return { mode: 'conserving', label: '省流护航', quotaMult: Math.round(mult * 100) / 100 };
}

function readAccessToken(homeDir) {
  try {
    const file = path.join(homeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const tok = parsed?.token?.access_token || parsed?.access_token || parsed?.accessToken;
    if (typeof tok !== 'string' || !tok.trim()) return null;
    const raw = parsed?.token?.expiry ?? parsed?.expiry ?? parsed?.token?.expiry_date ?? parsed?.expiry_date;
    const expiry = typeof raw === 'number' ? raw * (raw < 1e11 ? 1000 : 1) : Date.parse(raw);
    return { value: tok.trim(), expiry: Number.isFinite(expiry) ? expiry : 0 };
  } catch {
    return null;
  }
}

function quotaErrorCode(error) {
  if (error?.status === 401) return 'quota_auth_expired';
  if (error?.status === 403) return 'quota_forbidden';
  if (error?.status === 429) return 'quota_rate_limited';
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return 'quota_timeout';
  const safe = ['no_oauth_token', 'quota_auth_expired', 'quota_cli_unavailable', 'quota_renewal_failed', 'quota_timeout', 'no_quota_info'];
  return safe.includes(error?.message) ? error.message : 'quota_unavailable';
}

function dirSizeBytes(targetPath) {
  let total = 0;
  try {
    const st = fs.lstatSync(targetPath);
    if (st.isSymbolicLink()) return 0;
    if (st.isFile()) return st.size;
    if (!st.isDirectory()) return 0;
    for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
      const full = path.join(targetPath, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isFile()) {
        try { total += fs.statSync(full).size; } catch { /* ignore transient file */ }
      } else if (entry.isDirectory()) {
        total += dirSizeBytes(full);
      }
    }
  } catch { /* ignore unreadable path */ }
  return total;
}

const diskCacheByHome = new Map();
const DISK_CACHE_TTL_MS = 60_000;

export function inspectAgyDiskUsage({ homeDir = os.homedir(), force = false } = {}) {
  const key = String(homeDir || '');
  const now = Date.now();
  const cached = diskCacheByHome.get(key);
  if (!force && cached && now - cached.at < DISK_CACHE_TTL_MS) {
    return cached.value;
  }
  const cliRoot = path.join(homeDir, '.gemini', 'antigravity-cli');
  const breakdown = {};
  let totalBytes = 0;
  for (const name of SAFE_EPHEMERAL_DIRS) {
    const bytes = fs.existsSync(path.join(cliRoot, name)) ? dirSizeBytes(path.join(cliRoot, name)) : 0;
    breakdown[name] = { bytes, mib: Math.round((bytes / (1024 * 1024)) * 10) / 10 };
    totalBytes += bytes;
  }
  const summaryDbPath = path.join(cliRoot, 'conversation_summaries.db');
  const summaryDbBytes = (fs.existsSync(summaryDbPath) ? fs.statSync(summaryDbPath).size : 0)
    + (fs.existsSync(summaryDbPath + '-wal') ? fs.statSync(summaryDbPath + '-wal').size : 0);
  const value = {
    exists: fs.existsSync(cliRoot),
    ephemeralBytes: totalBytes,
    ephemeralMiB: Math.round((totalBytes / (1024 * 1024)) * 10) / 10,
    summaryDbBytes,
    summaryDbMiB: Math.round((summaryDbBytes / (1024 * 1024)) * 10) / 10,
    breakdown
  };
  diskCacheByHome.set(key, { at: now, value });
  return value;
}

function normalizedSessionStem(name) {
  return String(name || '').replace(/\.(pb|json|log|txt|jsonl)$/i, '').trim();
}

/**
 * 仅清理 ~/.gemini/antigravity-cli 下 4 个可再生临时目录（conversations/brain/annotations/log）中
 * 超过 maxAgeHours 且不在活跃会话池中的陈旧产物；绝对不碰 OAuth 令牌与核心配置数据库。
 */
export function pruneStaleAgyArtifacts({
  homeDir = os.homedir(),
  activeSessionIds = new Set(),
  maxAgeHours = 24,
  now = Date.now()
} = {}) {
  const cliRoot = path.join(homeDir, '.gemini', 'antigravity-cli');
  const protectedIds = activeSessionIds instanceof Set
    ? activeSessionIds
    : new Set(Array.isArray(activeSessionIds) ? activeSessionIds.map(String) : []);
  const cutoffMs = now - Math.max(1, Number(maxAgeHours) || 24) * 3600_000;

  let removedCount = 0;
  let freedBytes = 0;
  let skippedActive = 0;

  for (const sub of SAFE_EPHEMERAL_DIRS) {
    const dir = path.join(cliRoot, sub);
    if (!fs.existsSync(dir)) continue;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const stem = normalizedSessionStem(entry.name);
      if (protectedIds.has(entry.name) || (stem && protectedIds.has(stem))) {
        skippedActive += 1;
        continue;
      }
      const full = path.join(dir, entry.name);
      try {
        const st = fs.statSync(full);
        if (st.mtimeMs >= cutoffMs) continue;
        const size = entry.isDirectory() ? dirSizeBytes(full) : st.size;
        fs.rmSync(full, { recursive: true, force: true });
        removedCount += 1;
        freedBytes += size;
      } catch {
        /* 单个被占用文件跳过，不影响其余清理 */
      }
    }
  }

  const mcpDir = path.join(cliRoot, 'mcp');
  if (fs.existsSync(mcpDir)) {
    let mcpEntries = [];
    try { mcpEntries = fs.readdirSync(mcpDir, { withFileTypes: true }); } catch { mcpEntries = []; }
    for (const entry of mcpEntries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      if (!/^qq-agent-tools_[0-9a-f]{6,16}$/i.test(entry.name)) continue;
      const full = path.join(mcpDir, entry.name);
      try {
        const st = fs.statSync(full);
        if (st.mtimeMs >= cutoffMs) continue;
        const size = dirSizeBytes(full);
        fs.rmSync(full, { recursive: true, force: true });
        removedCount += 1;
        freedBytes += size;
      } catch {
        /* 单个被占用目录跳过，不影响其余清理 */
      }
    }
  }

  const dbCompacted = pruneConversationSummariesDb(cliRoot, protectedIds);
  if (dbCompacted.freedBytes > 0) freedBytes += dbCompacted.freedBytes;
  if (dbCompacted.deletedRows > 0) removedCount += dbCompacted.deletedRows;

  const after = inspectAgyDiskUsage({ homeDir, force: true });
  return {
    ok: true,
    removedCount,
    skippedActive,
    freedBytes,
    freedMiB: Math.round((freedBytes / (1024 * 1024)) * 10) / 10,
    remainingBytes: after.ephemeralBytes,
    remainingMiB: after.ephemeralMiB,
    summaryDbMiB: after.summaryDbMiB,
    summaryDbPrunedRows: dbCompacted.deletedRows
  };
}


/** 清理 conversation_summaries.db 中早已删掉 .pb 文件的孤儿摘要与 FTS 索引并 VACUUM 回收磁盘。 */
export function pruneConversationSummariesDb(cliRoot, protectedIds = new Set(), { minSizeBytes = 24 * 1024 * 1024 } = {}) {
  const dbFile = path.join(cliRoot, 'conversation_summaries.db');
  if (!fs.existsSync(dbFile)) return { deletedRows: 0, freedBytes: 0 };
  const fileSize = (f) => { try { return fs.existsSync(f) ? fs.statSync(f).size : 0; } catch { return 0; } };
  const beforeBytes = fileSize(dbFile) + fileSize(dbFile + '-wal');
  if (beforeBytes < minSizeBytes) return { deletedRows: 0, freedBytes: 0 };

  const keep = new Set(protectedIds instanceof Set ? protectedIds : []);
  const convDir = path.join(cliRoot, 'conversations');
  if (fs.existsSync(convDir)) {
    try {
      for (const entry of fs.readdirSync(convDir)) {
        const stem = normalizedSessionStem(entry);
        if (stem) keep.add(stem);
      }
    } catch { /* noop */ }
  }

  let deletedRows = 0;
  let db = null;
  try {
    db = new DatabaseSync(dbFile);
    db.exec('PRAGMA busy_timeout = 1500;');
    db.exec('CREATE TEMP TABLE keep_ids (id TEXT PRIMARY KEY);');
    const ins = db.prepare('INSERT OR IGNORE INTO keep_ids (id) VALUES (?)');
    for (const id of keep) ins.run(String(id));

    const tables = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => String(r.name))
    );
    for (const t of ['conversation_summaries', 'conversations_fts', 'conversation_parents']) {
      if (!tables.has(t)) continue;
      const r = db.prepare(`DELETE FROM "${t}" WHERE conversation_id NOT IN (SELECT id FROM keep_ids)`).run();
      deletedRows += Number(r?.changes) || 0;
    }
    const freePages = Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count) || 0;
    if (deletedRows > 0 || freePages > 500) {
      if (tables.has('conversations_fts')) {
        try { db.exec("INSERT INTO conversations_fts(conversations_fts) VALUES('optimize')"); } catch { /* noop */ }
      }
      db.exec('VACUUM');
      try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* noop */ }
    }
  } catch {
    /* 并发被占用时静默跳过，等待下轮 6h 自净 */
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
  const afterBytes = fileSize(dbFile) + fileSize(dbFile + '-wal');
  return { deletedRows, freedBytes: Math.max(0, beforeBytes - afterBytes) };
}

export class ProQuotaRadar {
  constructor({ homeDir = os.homedir(), fetchImpl = fetch, now = () => Date.now(), log = console.log, ledgerPath = '', getUsageCommand = null, readUsage = readAgyUsage } = {}) {
    this.homeDir = homeDir;
    this.fetch = fetchImpl;
    this.now = now;
    this.log = log;
    this.nextAllowedRefreshAt = 0;
    this.retryAt = 0;
    this.getUsageCommand = getUsageCommand;
    this.readUsage = readUsage;
    this.cached = null;
    this.tierCache = { at: 0, tierId: '', tierName: '', project: '' };
    this.weeklyLedger = new ProWeeklyLedger({ filePath: ledgerPath });
    this.inFlight = null;
    this.quotaTimer = null;
    this.hygieneTimer = null;
    this.startupHygieneTimer = null;
    this.lastHygiene = null;
  }

  #refreshTankCountdown(tank, now) {
    if (!tank || !tank.resetTime) return { tank, expired: false };
    const ms = Date.parse(tank.resetTime);
    if (!Number.isFinite(ms)) return { tank, expired: false };
    const expired = ms <= now;
    const minutesToReset = Math.max(0, Math.round((ms - now) / 60_000));
    return {
      tank: {
        ...tank,
        minutesToReset,
        resetCountdown: expired ? '已到重置窗口' : formatDurationZh(minutesToReset)
      },
      expired
    };
  }

  #refreshWeeklyCountdown(wk, now) {
    if (!wk || wk.source !== 'google_official' || !wk.resetTime) return wk;
    const ms = Date.parse(wk.resetTime);
    if (!Number.isFinite(ms)) return wk;
    const minutesToReset = Math.max(0, Math.round((ms - now) / 60_000));
    const weekElapsedPct = Math.round(Math.max(0, Math.min(100, ((7 * 1440 - minutesToReset) / (7 * 1440)) * 100)) * 10) / 10;
    return {
      ...wk,
      minutesToReset,
      resetCountdown: ms <= now ? '已到重置窗口' : formatDurationZh(minutesToReset),
      weekElapsedPct
    };
  }

  getCached() {
    if (!this.cached) return null;
    const now = this.now();
    const gRes = this.#refreshTankCountdown(this.cached.gemini, now);
    const cRes = this.#refreshTankCountdown(this.cached.claude, now);
    const weekly = this.cached.weekly
      ? {
          ...this.cached.weekly,
          gemini: this.#refreshWeeklyCountdown(this.cached.weekly.gemini, now),
          claude: this.#refreshWeeklyCountdown(this.cached.weekly.claude, now)
        }
      : null;
    const weekExpired = [weekly?.gemini, weekly?.claude].some(bucket =>
      bucket?.source === 'google_official' && Date.parse(bucket.resetTime) <= now);
    const expired = gRes.expired || cRes.expired || weekExpired || now - this.cached.fetchedAt >= 30 * 60_000;
    return {
      ...this.cached,
      gemini: gRes.tank,
      claude: cRes.tank,
      weekly,
      ...(expired ? { stale: true } : {})
    };
  }

  async #postCloudCode(endpoint, body, accessToken, userAgent = USER_AGENT_CHAIN[0]) {
    const res = await this.fetch(`${CLOUD_CODE_BASE}:${endpoint}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        'User-Agent': userAgent
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) throw Object.assign(new Error('quota_http_error'), { status: res.status });
    return await res.json();
  }

  async #loadCloudQuota(accessToken, force, now) {
    if (force || !this.tierCache.tierName || now - this.tierCache.at >= TIER_TTL_MS) {
      try {
        const lc = await this.#postCloudCode('loadCodeAssist', { metadata: { ideType: 'ANTIGRAVITY' } }, accessToken);
        const tier = lc?.paidTier || lc?.currentTier || {};
        this.tierCache = {
          at: now,
          tierId: String(tier.id || ''),
          tierName: String(tier.name || tier.id || ''),
          project: typeof lc?.cloudaicompanionProject === 'string' ? lc.cloudaicompanionProject : ''
        };
      } catch (error) {
        if (error?.status === 401) throw error;
        /* tier 识别失败不影响模型池余量查询 */
      }
    }

    const projectBody = this.tierCache.project ? { project: this.tierCache.project } : {};
    const [modelResult, summaryResult] = await Promise.allSettled([
      this.#postCloudCode('fetchAvailableModels', projectBody, accessToken),
      this.#postCloudCode('retrieveUserQuotaSummary', projectBody, accessToken)
    ]);
    const data = modelResult.value;
    let officialSummary = summaryResult.value;
    if (modelResult.reason?.status === 401 || summaryResult.reason?.status === 401) {
      throw modelResult.reason?.status === 401 ? modelResult.reason : summaryResult.reason;
    }
    if (!data && !officialSummary) throw modelResult.reason || summaryResult.reason;
    const hasGeminiBucket = (sum) => {
      const grps = Array.isArray(sum?.groups) ? sum.groups : [];
      for (const g of grps) {
        for (const b of Array.isArray(g?.buckets) ? g.buckets : []) {
          const id = String(b?.bucketId || '').toLowerCase();
          if (id === 'gemini-weekly' || id === '1p-weekly' || id === 'gemini-5h' || id === '1p-5h') return true;
        }
      }
      return false;
    };
    if (officialSummary && !hasGeminiBucket(officialSummary) && USER_AGENT_CHAIN[1] && USER_AGENT_CHAIN[1] !== USER_AGENT_CHAIN[0]) {
      const retrySummary = await this.#postCloudCode('retrieveUserQuotaSummary', projectBody, accessToken, USER_AGENT_CHAIN[1]).catch(() => null);
      if (retrySummary && hasGeminiBucket(retrySummary)) {
        officialSummary = retrySummary;
      }
    }
    return { models: data?.models || {}, officialSummary };
  }

  async #loadQuota(force, now) {
    const token = readAccessToken(this.homeDir);
    if (!token) throw new Error('no_oauth_token');
    const expired = token.expiry > 0 && token.expiry <= now;
    if (!expired) {
      try {
        return await this.#loadCloudQuota(token.value, force, now);
      } catch (error) {
        if (error?.status !== 401) throw error;
      }
    }

    // 长时间无人聊天时 agy 不会续期。仅在过期或实际 401 时委托 CLI 做一次只读查询。
    // 若聊天进程在查询期间已经更新凭据，则直接复用，避免并发刷新同一账户。
    const newerToken = () => {
      const latest = readAccessToken(this.homeDir);
      return latest && latest.value !== token.value && (!latest.expiry || latest.expiry > this.now()) ? latest.value : '';
    };
    const updated = newerToken();
    if (updated) return this.#loadCloudQuota(updated, force, now);
    const command = this.getUsageCommand?.();
    if (!command) throw new Error('quota_auth_expired');
    try {
      const officialSummary = await this.readUsage(command, this.homeDir);
      if (!officialSummary?.buckets?.length) throw new Error('no_quota_info');
      return { models: {}, officialSummary };
    } catch (error) {
      // 某些旧版 CLI 只完成了登录刷新，尚不支持 JSON 用量输出。
      const renewed = newerToken();
      if (renewed) return this.#loadCloudQuota(renewed, force, now);
      throw error;
    }
  }

  async fetchQuotaSnapshot({ force = false } = {}) {
    if (this.inFlight) return this.inFlight;
    const now = this.now();
    const cachedSnap = this.getCached();
    if (now < this.retryAt && (!force || cachedSnap?.lastError === 'quota_rate_limited')) return cachedSnap;
    if (!force && cachedSnap?.available && !cachedSnap.stale && now < this.nextAllowedRefreshAt) return cachedSnap;

    this.inFlight = this.#refresh(force, now);
    try {
      return await this.inFlight;
    } finally {
      this.inFlight = null;
    }
  }

  async #refresh(force, startedAt) {
    try {
      const { models, officialSummary } = await this.#loadQuota(force, startedAt);
      const now = this.now();
      let gemini = extractTank(
        models,
        (k) => k.startsWith('gemini-') && !k.includes('tab_'),
        ['gemini-4-hydrogen-medium', 'gemini-4-hydrogen-high', 'gemini-4-neon-medium', 'gemini-4-carbon-medium', 'gemini-4-hydrogen-sonar', 'gemini-3.8-flash-tiered', 'gemini-3-flash', 'gemini-2.5-flash'],
        now
      );
      let claude = extractTank(
        models,
        (k) => k.startsWith('claude-'),
        ['claude-sonnet-5-5-medium', 'claude-sonnet-5-5-low', 'claude-opus-5-5-medium'],
        now
      );
      const { refinedGemini5h, refinedClaude5h, weekly } = this.weeklyLedger.recordAndSummarize({
        gemini5h: gemini,
        claude5h: claude,
        officialSummary,
        now
      });
      if (refinedGemini5h) {
        gemini = {
          sampleModel: gemini?.sampleModel || 'gemini-4-hydrogen',
          remainingFraction: refinedGemini5h.remainingFraction,
          remainingPct: refinedGemini5h.remainingPct,
          resetTime: refinedGemini5h.resetTime || gemini?.resetTime || null,
          minutesToReset: refinedGemini5h.minutesToReset ?? gemini?.minutesToReset ?? null,
          resetCountdown: refinedGemini5h.resetCountdown || gemini?.resetCountdown || '未知'
        };
      }
      if (refinedClaude5h) {
        claude = {
          sampleModel: claude?.sampleModel || 'claude-sonnet-5-5',
          remainingFraction: refinedClaude5h.remainingFraction,
          remainingPct: refinedClaude5h.remainingPct,
          resetTime: refinedClaude5h.resetTime || claude?.resetTime || null,
          minutesToReset: refinedClaude5h.minutesToReset ?? claude?.minutesToReset ?? null,
          resetCountdown: refinedClaude5h.resetCountdown || claude?.resetCountdown || '未知'
        };
      }
      if (!gemini && !claude && weekly.gemini?.source !== 'google_official' && !weekly.claude) {
        throw new Error('no_quota_info');
      }
      const pace = computeQuotaPace(gemini, claude);
      this.cached = {
        available: true,
        reason: 'ok',
        attemptedAt: now,
        fetchedAt: now,
        tierId: this.tierCache.tierId,
        tierName: this.tierCache.tierName || 'Antigravity',
        modelCount: Object.keys(models).length,
        gemini,
        claude,
        weekly,
        pace
      };
      this.retryAt = 0;
      this.nextAllowedRefreshAt = now + Math.round(
        QUOTA_ON_DEMAND_MIN_MS + Math.random() * (QUOTA_ON_DEMAND_MAX_MS - QUOTA_ON_DEMAND_MIN_MS)
      );
    } catch (error) {
      const lastError = quotaErrorCode(error);
      const attemptedAt = this.now();
      this.retryAt = attemptedAt + (lastError === 'quota_rate_limited' ? 5 * 60_000 : 60_000);
      this.nextAllowedRefreshAt = this.retryAt;
      // /api/status 也必须读到失败原因。保留最后一次成功的时间和数值，禁止把旧数据标作刚刚同步。
      this.cached = {
        ...(this.cached?.available ? this.cached : {
          available: false, fetchedAt: 0, tierId: this.tierCache.tierId, tierName: this.tierCache.tierName,
          gemini: null, claude: null, weekly: null, pace: null
        }),
        stale: true, reason: lastError, lastError, attemptedAt, retryAt: this.retryAt
      };
    }
    return this.getCached();
  }

  /** 聊天触发惰性刷新（成功后冷却 15~25 分钟），没有定时网络轮询。 */
  maybeRefreshOnActivity() {
    const now = this.now();
    if (this.inFlight) return;
    if (this.nextAllowedRefreshAt && now < this.nextAllowedRefreshAt) return;
    this.nextAllowedRefreshAt = now + Math.round(
      QUOTA_ON_DEMAND_MIN_MS + Math.random() * (QUOTA_ON_DEMAND_MAX_MS - QUOTA_ON_DEMAND_MIN_MS)
    );
    void this.fetchQuotaSnapshot({ force: true }).catch(() => {});
  }

  startBackgroundLoop({ getActiveSessionIds = null } = {}) {
    this.stopBackgroundLoop();
    // 防自动化风控：不再启动 24/7 固定周期配额心跳，仅保留纯本地磁盘垃圾自净（零网络请求）

    const runHygiene = () => {
      try {
        const activeIds = typeof getActiveSessionIds === 'function' ? getActiveSessionIds() : new Set();
        const res = pruneStaleAgyArtifacts({ homeDir: this.homeDir, activeSessionIds: activeIds, maxAgeHours: 24, now: this.now() });
        this.lastHygiene = { ...res, at: this.now() };
        if (res.removedCount > 0) {
          this.log(`[pro-turbo] 自动清理 ${res.removedCount} 项过期 ACP 产物，释放 ${res.freedMiB} MiB（剩余 ${res.remainingMiB} MiB）`);
        }
      } catch { /* 非关键清理绝不干扰主进程 */ }
    };

    this.startupHygieneTimer = setTimeout(runHygiene, 30_000);
    this.startupHygieneTimer.unref?.();
    this.hygieneTimer = setInterval(runHygiene, HYGIENE_INTERVAL_MS);
    this.hygieneTimer.unref?.();
  }

  stopBackgroundLoop() {
    clearInterval(this.quotaTimer);
    clearInterval(this.hygieneTimer);
    clearTimeout(this.startupHygieneTimer);
    this.quotaTimer = null;
    this.hygieneTimer = null;
    this.startupHygieneTimer = null;
  }
}

export const defaultProQuotaRadar = new ProQuotaRadar();
