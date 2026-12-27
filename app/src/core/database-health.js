// 发布、CLI、控制台共用固定名单。未启用的可选库不创建，也不计作通过。
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { openDatabase } from './sqlite.js';

const FILES = [
  ['messages', 'messages.sqlite'],
  ['incident', 'incident-pilot.sqlite'],
  ['identity', 'identity-pilot.sqlite'],
  ['relationship', 'relationship-pilot.sqlite'],
  ['search', 'memory', 'search.sqlite'],
  ['living', 'living-memory', 'living-memory.sqlite'],
  ['fish', 'fish-voice.sqlite']
];
const CACHE = 'database-health.json';
const MAX_BYTES = 4096;
const STALE_MS = 15 * 60 * 1000;
const STATES = new Set(['ok', 'missing', 'empty', 'busy', 'invalid', 'unavailable']);
const skipped = (state) => state === 'missing' || state === 'empty' || state === 'unknown';

function inspect(dataDir, parts, full) {
  let db;
  try {
    let file = dataDir;
    for (const part of parts) {
      file = path.join(file, part);
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) return 'unavailable';
      if (part !== parts.at(-1)) {
        if (!stat.isDirectory()) return 'unavailable';
      } else {
        if (!stat.isFile()) return 'unavailable';
        if (stat.size === 0) return 'empty';
      }
    }
    db = openDatabase(file, { readOnly: true });
    db.exec('PRAGMA busy_timeout=100; PRAGMA query_only=ON;');
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' LIMIT 1").get()) return 'invalid';
    const query = full ? 'PRAGMA integrity_check(1)' : 'PRAGMA quick_check(1)';
    const row = db.prepare(query).get();
    return row && Object.values(row)[0] === 'ok' ? 'ok' : 'invalid';
  } catch (error) {
    if (error?.code === 'ENOENT') return 'missing';
    const code = (error?.cause?.errcode ?? error?.errcode) & 255;
    if (code === 5 || code === 6) return 'busy';
    if (code === 11 || code === 26) return 'invalid';
    return 'unavailable';
  } finally {
    try { db?.close(); } catch { /* 不保留工具或数据库的原始错误 */ }
  }
}

function summarize(items, ageMs) {
  return {
    ageMs, stale: ageMs === null || ageMs > STALE_MS,
    checked: items.filter(row => !skipped(row.state)).length,
    ok: items.filter(row => row.state === 'ok').length, items
  };
}

export function databaseCheckPassed({ key, state }) {
  return state === 'ok' || (key !== 'messages' && (state === 'empty' || state === 'missing'));
}

// 仅在独立进程或后台线程运行。Web 请求只允许读取最近一次的匿名摘要。
export function scanDatabaseHealth(dataDir, { persist = false, full = false } = {}) {
  const items = FILES.map(([key, ...parts]) => {
    const start = performance.now();
    const state = inspect(dataDir, parts, full);
    return { key, state, ms: Math.round(performance.now() - start) };
  });
  const result = summarize(items, 0);
  if (persist && !writeDatabaseHealth(dataDir, result)) throw new Error('无法保存数据库巡检摘要');
  return result;
}

// 先校验每一项再投影。即使缓存内容意外被替换，也不信任原始计数或额外字段。
function project(items) {
  if (!Array.isArray(items) || items.length !== FILES.length) throw new Error('无效摘要');
  return FILES.map(([key], i) => {
    const row = items[i];
    if (row?.key !== key || !STATES.has(row.state)
      || !Number.isSafeInteger(row.ms) || row.ms < 0 || row.ms > 3600000) throw new Error('无效项');
    return { key, state: row.state, ms: row.ms };
  });
}

export function writeDatabaseHealth(dataDir, summary) {
  let tmp;
  let created = false;
  try {
    const data = JSON.stringify({ items: project(summary?.items) });
    const file = path.join(dataDir, CACHE);
    const dest = fs.lstatSync(file, { throwIfNoEntry: false });
    if (dest && !dest.isFile()) return false;
    tmp = file + '.' + randomUUID() + '.tmp';
    const fd = fs.openSync(tmp, 'wx', 0o600);
    created = true;
    try { fs.writeFileSync(fd, data); }
    finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
    return true;
  } catch {
    if (created) try { fs.unlinkSync(tmp); } catch { /* 尽力清理 */ }
    return false;
  }
}

export function readDatabaseHealth(dataDir) {
  let fd;
  try {
    const file = path.join(dataDir, CACHE);
    const meta = fs.lstatSync(file);
    if (!meta.isFile() || meta.nlink !== 1 || meta.size > MAX_BYTES) throw new Error('无效摘要');
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_BYTES || stat.ino !== meta.ino || stat.dev !== meta.dev)
      throw new Error('无效摘要');
    const ageMs = Date.now() - Math.trunc(stat.mtimeMs);
    if (!Number.isSafeInteger(ageMs) || ageMs < 0) throw new Error('无效时间');
    const bytes = Buffer.alloc(MAX_BYTES + 1);
    const n = fs.readSync(fd, bytes, 0, bytes.length, 0);
    if (n !== stat.size) throw new Error('读取未完成');
    return summarize(project(JSON.parse(bytes.toString('utf8', 0, n)).items), ageMs);
  } catch {
    return summarize(FILES.map(([key]) => ({ key, state: 'unknown', ms: 0 })), null);
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* 仅读快照 */ }
  }
}
