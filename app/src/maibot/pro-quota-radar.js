// 控制台手动额度查询与本地磁盘维护。登录和用量查询全部由本机官方 CLI 完成。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readAgyUsage } from './agy-quota.js';
import { ProWeeklyLedger, formatDurationZh } from './pro-weekly-ledger.js';

const MANUAL_COOLDOWN_MS = 60_000;
const HYGIENE_INTERVAL_MS = 6 * 3600_000;
const SAFE_EPHEMERAL_DIRS = Object.freeze(['conversations', 'brain', 'annotations', 'log']);


/**
 * 结合 Gemini 主油箱余量、Claude 副油箱余量与距离 5h 重置剩余分钟数，计算自适应活力调速档位。
 */
export function computeQuotaPace(gemini, claude = null, geminiWeekly = null) {
  if (!gemini || !Number.isFinite(gemini.remainingFraction)) return null;
  const rem = gemini.remainingFraction;
  const claudeRem = claude && Number.isFinite(claude.remainingFraction) ? claude.remainingFraction : null;
  const mins = Number.isFinite(gemini.minutesToReset) ? gemini.minutesToReset : null;

  let base;
  if (rem < 0.05) {
    if (claudeRem !== null && claudeRem >= 0.12) {
      return { mode: 'failover', label: '副油箱护航', quotaMult: 0.88 };
    }
    return { mode: 'conserving', label: '极低余量护航', quotaMult: 0.62 };
  }
  if (mins !== null && mins > 0 && ((rem >= 0.45 && mins <= 45) || (rem >= 0.70 && mins <= 90))) {
    base = { mode: 'sprint', label: '临重置冲刺', quotaMult: 1.38 };
  } else if (rem >= 0.50) {
    const mult = 1.22 + (rem - 0.50) * 0.28;
    base = { mode: 'abundant', label: '余量充沛', quotaMult: Math.round(mult * 100) / 100 };
  } else if (rem >= 0.22) {
    const mult = 0.94 + ((rem - 0.22) / 0.28) * 0.28;
    base = { mode: 'balanced', label: '均衡巡航', quotaMult: Math.round(mult * 100) / 100 };
  } else {
    const mult = 0.64 + (rem / 0.22) * 0.28;
    base = { mode: 'conserving', label: '省流护航', quotaMult: Math.round(mult * 100) / 100 };
  }

  if (
    geminiWeekly
    && geminiWeekly.source === 'google_official'
    && Number.isFinite(geminiWeekly.remainingFraction)
    && base.mode !== 'conserving'
    && (geminiWeekly.remainingFraction < 0.25 || (Number(geminiWeekly.paceRatio) > 1.65 && geminiWeekly.remainingFraction < 0.45))
  ) {
    return { mode: 'conserving', label: '周池护航节流', quotaMult: 0.78 };
  }
  return base;
}

function quotaErrorCode(error) {
  const safe = ['quota_cli_unavailable', 'quota_login_required', 'quota_rate_limited', 'quota_timeout', 'no_quota_info'];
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
  constructor({ homeDir = os.homedir(), now = () => Date.now(), log = console.log, ledgerPath = '', getUsageCommand = null, readUsage = readAgyUsage } = {}) {
    this.homeDir = homeDir;
    this.now = now;
    this.log = log;
    this.retryAt = 0;
    this.getUsageCommand = getUsageCommand;
    this.readUsage = readUsage;
    this.cached = null;
    this.loaded = false;
    this.weeklyLedger = new ProWeeklyLedger({ filePath: ledgerPath });
    this.inFlight = null;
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
    if (!this.loaded) {
      this.loaded = true;
      const saved = this.weeklyLedger.lastSnapshot();
      if (saved && saved.fetchedAt <= this.now()) {
        this.cached = this.#snapshot(saved, saved.fetchedAt, true);
        this.retryAt = saved.fetchedAt + MANUAL_COOLDOWN_MS;
      }
    }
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

  // 正常聊天与状态轮询只能读已经获取的额度，过期快照只供界面展示。
  getUsable() {
    const q = this.getCached();
    return q?.available && !q.stale ? q : null;
  }

  // 路由专用零网络只读提示：30 分钟内直接返回精确快照；超时后若官方周池仍未跨重置窗且快照在 72 小时内，
  // 依据官方周池与已自然重置的 5h 窗口推演保守路由参考，确保 Claude 副油箱与周池护航全天候生效。
  getRoutingHint() {
    const usable = this.getUsable();
    if (usable) return usable;
    const cached = this.getCached();
    if (!cached || !cached.available) return null;
    const now = this.now();
    if (now - Number(cached.fetchedAt || 0) > 72 * 3600_000) return null;
    const isLiveWeekly = (wk) => Boolean(
      wk && wk.source === 'google_official' && Number.isFinite(wk.remainingFraction)
      && (!wk.resetTime || Date.parse(wk.resetTime) > now)
    );
    const wkGemini = isLiveWeekly(cached.weekly?.gemini) ? cached.weekly.gemini : null;
    const wkClaude = isLiveWeekly(cached.weekly?.claude) ? cached.weekly.claude : null;
    if (!wkGemini && !wkClaude) return null;
    const refreshTank = (tank, wk) => {
      if (!tank) {
        return wk
          ? { remainingFraction: wk.remainingFraction, remainingPct: wk.remainingPct, resetTime: '', minutesToReset: null }
          : null;
      }
      const resetMs = tank.resetTime ? Date.parse(tank.resetTime) : NaN;
      if (Number.isFinite(resetMs) && resetMs <= now) {
        const cap = wk ? Math.min(1, wk.remainingFraction) : 1;
        return { ...tank, remainingFraction: cap, remainingPct: Math.round(cap * 1000) / 10, minutesToReset: null };
      }
      return tank;
    };
    const hintGemini = refreshTank(cached.gemini, wkGemini);
    const hintClaude = refreshTank(cached.claude, wkClaude);
    return {
      ...cached,
      gemini: hintGemini,
      claude: hintClaude,
      weekly: {
        ...(cached.weekly || {}),
        gemini: wkGemini || null,
        claude: wkClaude || null
      },
      pace: computeQuotaPace(hintGemini, hintClaude, wkGemini),
      stale: false,
      source: 'weekly-routing-hint'
    };
  }

  #snapshot(officialSummary, fetchedAt, readOnly) {
    const { refinedGemini5h: gemini, refinedClaude5h: claude, weekly } = this.weeklyLedger.recordAndSummarize({
      officialSummary, now: fetchedAt, readOnly
    });
    if (!gemini && !claude && weekly.gemini?.source !== 'google_official' && !weekly.claude) {
      throw new Error('no_quota_info');
    }
    return {
      available: true, reason: 'ok', fetchedAt, attemptedAt: fetchedAt,
      tierName: 'Antigravity', gemini, claude, weekly,
      pace: computeQuotaPace(gemini, claude, weekly?.gemini || null),
      source: readOnly ? 'local_cache' : 'agy_usage',
      ...(officialSummary.legacy ? { stale: true } : {})
    };
  }

  // 只有控制台的显式手动刷新允许走到此处。并发合并，冷却内返回缓存，不排队重试。
  async refreshManually() {
    if (this.inFlight) return this.inFlight;
    const cached = this.getCached();
    if (this.now() < this.retryAt) return { ...cached, throttled: true, retryAt: this.retryAt };
    this.inFlight = this.#queryOnce();
    try {
      return await this.inFlight;
    } finally {
      this.inFlight = null;
    }
  }

  async #queryOnce() {
    try {
      const command = this.getUsageCommand?.();
      if (!command) throw new Error('quota_cli_unavailable');
      const summary = await this.readUsage(command, this.homeDir);
      if (!summary?.buckets?.length) throw new Error('no_quota_info');
      const now = this.now();
      this.cached = this.#snapshot(summary, now, false);
      this.retryAt = now + MANUAL_COOLDOWN_MS;
    } catch (error) {
      const lastError = quotaErrorCode(error);
      const attemptedAt = this.now();
      this.retryAt = attemptedAt + (lastError === 'quota_rate_limited' ? 5 * 60_000 : MANUAL_COOLDOWN_MS);
      this.cached = {
        ...(this.cached?.available ? this.cached : {
          available: false, fetchedAt: 0, tierName: 'Antigravity',
          gemini: null, claude: null, weekly: null, pace: null
        }),
        stale: true, reason: lastError, lastError, attemptedAt, retryAt: this.retryAt
      };
    }
    return this.getCached();
  }

  startBackgroundLoop({ getActiveSessionIds = null } = {}) {
    this.stopBackgroundLoop();
    // 仅定期清理本地磁盘，不查询额度。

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
    clearInterval(this.hygieneTimer);
    clearTimeout(this.startupHygieneTimer);
    this.hygieneTimer = null;
    this.startupHygieneTimer = null;
  }
}

export const defaultProQuotaRadar = new ProQuotaRadar();
