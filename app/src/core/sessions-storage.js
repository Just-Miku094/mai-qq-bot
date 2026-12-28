import fs from 'node:fs';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { readSessionFile } from './session-files.js';
import { trySessionFiles } from './sessions-archive.js';
import { refreshIndexMeta } from './sessions-index.js';

const gzipAsync = promisify(zlib.gzip);

// Reuse an existing gzip in place, otherwise hand the caller a single compression job.
// Keep counter updates in their original order, even when the last stat fails.
export function prepareCompression(registry, entry, cutoff, totals) {
  const stat = fs.statSync(entry.file);
  if (stat.mtimeMs >= cutoff) return;
  const data = readSessionFile(entry.file);
  if (!data?.id) return;
  if (data.status === 'running' || data.status === 'waiting') return;
  const ended = Number(data.endedAt) || Number(data.startedAt) || 0;
  if (ended >= cutoff) return;
  // 目录里已经有同名 .gz（上次 rename 后崩溃、没删掉明文）：直接删明文即可
  const target = `${entry.file}.gz`;
  if (fs.existsSync(target)) {
    fs.rmSync(entry.file, { force: true });
    refreshIndexMeta(registry, entry.id);
    totals.compressed += 1;
    totals.bytesBefore += stat.size;
    totals.bytesAfter += fs.statSync(target).size;
    return;
  }
  return { stat, target, job: gzipAsync(fs.readFileSync(entry.file), { level: 9 }) };
}

export function commitCompression(registry, entry, { stat, target }, gz, totals) {
  const tmp = `${target}.${process.pid}.tmp`;
  try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
  fs.writeFileSync(tmp, gz, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, target);
  // 保留原文件时间：不留的话保留期（按 mtime 预筛）与用量扫描（按 mtime 跳过窗口外）
  // 都会把"刚压过的旧归档"当成最近写过，90 天保留期实际被拉长，用量重算每次多读一批。
  try { fs.utimesSync(target, stat.atime, stat.mtime); } catch { /* ignore */ }
  // 与 discard() 抢跑：读文件之后它可能已被删掉。这时刚写出的 .gz 必须一起删，
  // 否则一个"从未真正开始"的会话会在下次启动时以压缩归档的形态重新出现。
  if (!fs.existsSync(entry.file)) {
    try { fs.rmSync(target, { force: true }); } catch { /* ignore */ }
    return;
  }
  fs.rmSync(entry.file, { force: true });
  refreshIndexMeta(registry, entry.id);
  totals.compressed += 1;
  totals.bytesBefore += stat.size;
  totals.bytesAfter += gz.length;
}

/**
 * 留档占用（控制台展示）。缓存 30 秒：/api/status 每 15 秒轮询一次，
 * 而 1300 个文件全量 stat 约 10ms，没必要每次请求都算。
 */
export function storageStats(registry, fresh) {
  if (!fresh && registry._statsCache && Date.now() - registry._statsCache.at < 30000) {
    return { ...registry._statsCache.value };
  }
  let fileCount = 0;
  let compressedFiles = 0;
  let bytes = 0;
  let compressedBytes = 0;
  let oldestAt = 0;
  const files = trySessionFiles();
  if (!files) return registry._statsCache ? { ...registry._statsCache.value } : {
    files: 0, compressedFiles: 0, bytes: 0, compressedBytes: 0, oldestAt: null,
    keepFiles: registry.keepFiles, compressAfterDays: registry.compressAfterDays, maxTotalBytes: registry.maxTotalBytes
  };
  for (const entry of files) {
    let stat;
    try { stat = fs.statSync(entry.file); } catch { continue; }
    fileCount += 1;
    bytes += stat.size;
    if (entry.compressed) { compressedFiles += 1; compressedBytes += stat.size; }
    if (!oldestAt || stat.mtimeMs < oldestAt) oldestAt = stat.mtimeMs;
  }
  const value = {
    files: fileCount,
    compressedFiles,
    bytes,
    compressedBytes,
    oldestAt: oldestAt || null,
    keepFiles: registry.keepFiles,
    compressAfterDays: registry.compressAfterDays,
    maxTotalBytes: registry.maxTotalBytes
  };
  registry._statsCache = { at: Date.now(), value };
  return { ...value };
}
