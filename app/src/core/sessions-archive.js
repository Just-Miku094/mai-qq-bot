import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { listSessionFiles, readSessionFile } from './session-files.js';

export const SESSIONS_DIR = path.join(DATA_DIR, 'sessions');

export function sessionFile(id) {
  return path.join(SESSIONS_DIR, `${id}.json`);
}

// 本模块固定指向自己的留档目录（session-files.js 本身不绑定目录，好让 ops 复用）。
export const sessionFiles = () => listSessionFiles(SESSIONS_DIR);

/**
 * 列举失败返回 null（与"目录为空"区分）。调用方在 null 时必须放弃本轮清理/压实：
 * 把 EACCES/EBUSY 当成"文件全被删了"会把内存索引和磁盘索引一起清空。
 */
export function trySessionFiles() {
  try {
    return sessionFiles();
  } catch (error) {
    console.error('[sessions] 列举留档失败:', error?.message ?? error);
    return null;
  }
}

/**
 * 删除后复核：只有"确定不存在"（ENOENT）才算删掉。
 * fs.existsSync 对 EACCES/EPERM/EBUSY 也返回 false，会把"删失败了"误判成"已删除"，
 * 于是文件还在磁盘上、索引/列表却把它摘掉。
 */
export function stillExists(file) {
  try {
    fs.statSync(file);
    return true;
  } catch (error) {
    return error?.code !== 'ENOENT';
  }
}

/** 一个 id 的两种形态里读得出内容的那份（明文坏掉时回退 .gz）。 */
export function readAnySession(entry) {
  const primary = entry.primary || entry.gz;
  if (!primary) return null;
  const data = readSessionFile(primary.file);
  if (data) return data;
  return entry.gz ? readSessionFile(entry.gz.file) : null;
}

export function groupBySession(files) {
  const byId = new Map();   // id -> { primary?, gz? }
  for (const f of files) {
    const cur = byId.get(f.id) || {};
    if (f.compressed) cur.gz = f;
    else cur.primary = f;
    byId.set(f.id, cur);
  }
  return byId;
}

/** 读盘（自动识别压缩归档）：先试 .json，再试 .json.gz。 */
export function readStored(id) {
  const plain = readSessionFile(sessionFile(id));
  if (plain) return plain;
  return readSessionFile(`${sessionFile(id)}.gz`);
}

/**
 * 清掉写盘崩溃留下的临时文件（`*.json.<pid>[.<gen>].tmp`）。
 * 一小时内的不动：可能属于另一个正在写的进程/实例。不清理的话这些文件
 * 永远不参与保留期与预算（不在留档枚举里），磁盘只增不减。
 */
export function cleanupTmp() {
  try {
    const cutoff = Date.now() - 60 * 60 * 1000;
    for (const name of fs.readdirSync(SESSIONS_DIR)) {
      if (!name.endsWith('.tmp')) continue;
      const file = path.join(SESSIONS_DIR, name);
      try {
        if (fs.statSync(file).mtimeMs < cutoff) fs.rmSync(file, { force: true });
      } catch { /* 被别的进程删了 */ }
    }
  } catch { /* 列举失败不阻断启动 */ }
}
