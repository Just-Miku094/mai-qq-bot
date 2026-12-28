import fs from 'node:fs';
import { readSessionFile } from './session-files.js';
import { sessionFiles, trySessionFiles, stillExists, groupBySession, readAnySession } from './sessions-archive.js';

/**
 * keepFiles 驱逐（finish 后调用）。按 id 升序 = 最旧在前；同一 id 的明文与 .gz 一起删。
 * 状态优先取内存索引（避免为了判"是不是 running"再解析一遍文件），索引里没有才读盘。
 */
export function enforceKeepFiles(registry) {
  if (!(registry.keepFiles > 0)) return;
  try {
    const files = sessionFiles();
    const ids = [...new Set(files.map((f) => f.id))].sort();
    if (ids.length <= registry.keepFiles) return;
    const statusById = new Map(registry.index.map((e) => [String(e.id), e.status]));
    const dropped = new Set();
    for (const id of ids.slice(0, ids.length - registry.keepFiles)) {
      let status = statusById.get(id);
      if (!status) {
        const entry = files.find((f) => f.id === id);
        status = entry ? readSessionFile(entry.file)?.status : '';
      }
      if (status === 'running' || status === 'waiting') continue;
      let killed = false;
      let leftover = false;
      for (const f of files) {
        if (f.id !== id) continue;
        try { fs.unlinkSync(f.file); killed = true; } catch { /* 下面复核 */ }
        if (stillExists(f.file)) leftover = true;
      }
      // 两种形态只删掉一份（或一份都没删掉）时不能从索引摘：文件还在，列表会"点开又有"
      if (killed && !leftover) dropped.add(id);
    }
    if (dropped.size) {
      registry.index = registry.index.filter((e) => !dropped.has(String(e.id)));
      for (const id of dropped) registry._indexRecords?.delete(String(id));
      registry._statsCache = null;
    }
  } catch { /* ignore */ }
}

/**
 * 会话留档保留期（2026-10-10 审查）：默认 90 天（与运行台账 pruneRuns 同口径）。
 * 之前只有 keepFiles>0 才会清、默认 0 = 永不清理 —— 连跑数月就是无界增长（磁盘 +
 * 启动时全量读进内存的 index）。构造时清一次，常驻期间由每日保留期调度
 * （retentionPruneTargets）复用同一方法。正在跑/等待中的会话不删。
 * @returns {{ removed: number, kept: number }}
 */
export function pruneSessions(registry, retentionDays) {
  const days = Math.max(1, Number(retentionDays) || 90);
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  let removed = 0;
  const files = trySessionFiles();
  if (!files) return { removed, kept: 0 };
  if (!files.length) return { removed, kept: 0 };
  // 同一 id 的明文与 .gz 都留着：明文读不出时回退 .gz，别把能读的数据当成坏文件
  const byId = groupBySession(files);
  const deletedIds = new Set();
  for (const [id, entry] of byId) {
    // 文件名就是会话 id（sessionFile 的口径）；先按 mtime 预筛：最近写过的文件不可能
    // "结束于保留期之前"，不必解析 —— 把每日调度的同步读取量压到只剩旧文件（P3-1）。
    // （启动回收重写过的新 mtime 文件，会在 mtime 老化后的下一轮被清。）
    try {
      const primary = entry.primary || entry.gz;
      if (fs.statSync(primary.file).mtimeMs >= cutoff) continue;
      const data = readAnySession(entry);
      // 读不出内容的旧文件不在这里删：一次瞬时 EACCES/EBUSY 就会变成误删。
      // 它们会由总量预算兜底（预算统计目录下所有文件，超限时按最旧删）。
      if (!data?.id) continue;
      // 正在跑/等待中的不能删（硬崩溃残留会由启动回收改成 aborted，下次就按时间判了）；
      // 其余按"结束时间（缺了用开始时间）"判旧。
      const active = data.status === 'running' || data.status === 'waiting';
      const ended = Number(data.endedAt) || Number(data.startedAt) || 0;
      if (!active && ended && ended < cutoff) {
        let allGone = true;
        for (const f of files) {
          if (f.id !== id) continue;
          try { fs.rmSync(f.file, { force: true }); } catch { /* 下面复核 */ }
          if (stillExists(f.file)) allGone = false;
        }
        // 删不掉的文件仍算保留：不能从索引/列表里摘掉（否则详情能打开、列表却看不见）
        if (!allGone) continue;
        removed += 1;
        deletedIds.add(id);
      }
    } catch { /* 坏文件不动（预算超限时才处理） */ }
  }
  // 总量预算（0 = 不限制）：按"最旧先删"压到上限以内，运行中/等待中永不删。
  const budget = enforceBudget(registry);
  if (removed > 0 || budget.removed > 0) {
    // 只摘掉真正删掉的 id —— 解析失败/stat 失败的文件还在磁盘上，不能从列表里消失
    for (const id of budget.deletedIds) deletedIds.add(id);
    registry.index = registry.index.filter((e) => !deletedIds.has(String(e.id)));
    for (const id of deletedIds) registry._indexRecords?.delete(String(id));
    registry._statsCache = null;
  }
  return { removed: removed + budget.removed, kept: Math.max(0, byId.size - deletedIds.size) };
}

/**
 * 留档目录总量预算。返回 { removed, deletedIds }。
 * 统计**目录下所有留档文件**（含解析失败、明文 + .gz 两份、压缩归档）：
 * 只统计"能认出来的"会让损坏文件永久占用磁盘，预算是假的。
 * 只在 pruneSessions 里调用（启动一次 + 每日一次），全量 stat 的代价可以接受。
 */
function enforceBudget(registry) {
  if (!(registry.maxTotalBytes > 0)) return { removed: 0, deletedIds: new Set() };
  const files = trySessionFiles();
  if (!files) return { removed: 0, deletedIds: new Set() };
  const perId = new Map();
  for (const f of files) {
    let size = 0;
    try { size = fs.statSync(f.file).size; } catch { continue; }
    const cur = perId.get(f.id) || { bytes: 0, files: [], primary: null, gz: null };
    cur.bytes += size;
    cur.files.push(f.file);
    if (f.compressed) cur.gz = f; else cur.primary = f;
    perId.set(f.id, cur);
  }
  let total = 0;
  for (const v of perId.values()) total += v.bytes;
  const deletedIds = new Set();
  if (total <= registry.maxTotalBytes) return { removed: 0, deletedIds };
  const statusById = new Map(registry.index.map((e) => [String(e.id), e.status]));
  for (const id of [...perId.keys()].sort()) {   // id 前缀是 base36 时间戳，升序 = 最旧在前
    if (total <= registry.maxTotalBytes) break;
    let status = statusById.get(id);
    if (!status) {
      const data = readAnySession({ primary: perId.get(id).primary, gz: perId.get(id).gz });
      status = data?.status || '';
    }
    if (status === 'running' || status === 'waiting') continue;
    const entry = perId.get(id);
    let allGone = true;
    for (const file of entry.files) {
      try { fs.rmSync(file, { force: true }); } catch { /* 下面复核 */ }
      if (stillExists(file)) allGone = false;
    }
    // 有一个删不掉（Windows 上 AV/索引器持句柄很常见）：不扣字节、也不从索引摘掉，
    // 否则文件还在磁盘上、列表却看不见，且这一轮会少删一份。
    if (!allGone) continue;
    total -= entry.bytes;
    deletedIds.add(id);
  }
  return { removed: deletedIds.size, deletedIds };
}
