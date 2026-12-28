import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { trySessionFiles, sessionFile } from './sessions-archive.js';
import { refreshIndexMeta } from './sessions-index.js';
import { tryArchiveLock } from './sessions-archive-lock.js';
import { isSettlementPending } from './sessions-settlement.js';
import {
  archiveStat, assertArchiveDirectory, assertUnchanged, decodeSession, isTerminal,
  MAX_ARCHIVE_BYTES, readArchive, sameInode, syncArchiveDirectory
} from './sessions-archive-io.js';

const gzipAsync = promisify(zlib.gzip);
const unsafe = () => { throw new Error('Session archive conflict'); };

function canArchive(registry, id) {
  return !registry.current.has(id) && !registry._writeStates.has(id) && !isSettlementPending(id);
}

function verifySource(entry, source) {
  assertUnchanged(entry.file, source.stat);
  const fresh = readArchive(entry.file);
  if (!fresh.raw.equals(source.raw)) unsafe();
  assertUnchanged(entry.file, source.stat);
}

function verifiedCopy(file, source, sync = false) {
  const checked = readArchive(file, true, source.raw.length, sync);
  if (!checked.raw.equals(source.raw)) unsafe();
  return checked.stat;
}

// Use an exclusive temporary inode and a no-replace link in the same directory.
// An unsupported hard link or directory sync simply leaves the original intact.
function publish(registry, entry, source, gz, target) {
  if (!gz.length || gz.length > MAX_ARCHIVE_BYTES) unsafe();
  const tmp = target + '.' + process.pid + '.' + randomBytes(12).toString('hex') + '.arc.tmp';
  assertArchiveDirectory();
  const fd = fs.openSync(tmp, 'wx', 0o600);
  let inode;
  try {
    try {
      inode = fs.fstatSync(fd, { bigint: true });
      fs.writeFileSync(fd, gz);
      fs.fchmodSync(fd, 0o600);
      fs.futimesSync(fd, Number(source.stat.atimeNs) / 1e9, Number(source.stat.mtimeNs) / 1e9);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    const staged = verifiedCopy(tmp, source);
    if (!sameInode(staged, inode) || Number(staged.size) !== gz.length) unsafe();
    verifySource(entry, source);
    if (!canArchive(registry, entry.id)) unsafe();
    assertUnchanged(tmp, staged);
    fs.linkSync(tmp, target);
    registry._statsCache = null;
  } finally {
    // linkSync changes the link count and ctime. Only remove our own inode.
    if (inode && sameInode(inode, fs.lstatSync(tmp, { bigint: true }))) fs.unlinkSync(tmp);
  }
  const published = verifiedCopy(target, source);
  if (!sameInode(inode, published)) unsafe();
  return published;
}

export async function compressEntry(registry, entry, cutoff, totals) {
  const release = tryArchiveLock(entry.id);
  if (!release) return;
  let reason = 'failed';
  try {
    const id = entry.id;
    if (entry.compressed || entry.file !== sessionFile(id)) return;
    assertArchiveDirectory();
    if (Number(archiveStat(entry.file).mtimeNs) / 1e6 >= cutoff || !canArchive(registry, id)) return;
    const source = readArchive(entry.file);
    const data = decodeSession(source.raw, id);
    const ended = Number(data.endedAt) || Number(data.startedAt);
    if (!isTerminal(data.status) || !(ended > 0 && ended < cutoff)
        || Number(source.stat.mtimeNs) / 1e6 >= cutoff) return;
    const target = entry.file + '.gz';
    let result;
    if (fs.lstatSync(target, { throwIfNoEntry: false })) {
      reason = 'conflicts';
      result = verifiedCopy(target, source, true);
    } else {
      const gz = await gzipAsync(source.raw, { level: 9 });
      verifySource(entry, source);
      if (!canArchive(registry, id)) return;
      result = publish(registry, entry, source, gz, target);
    }
    syncArchiveDirectory();
    verifySource(entry, source);
    if (!canArchive(registry, id)) return;
    assertUnchanged(target, result);
    assertUnchanged(entry.file, source.stat);
    fs.unlinkSync(entry.file);
    registry._statsCache = null;
    syncArchiveDirectory();
    refreshIndexMeta(registry, id);
    totals.compressed++;
    totals.bytesBefore += source.raw.length;
    totals.bytesAfter += Number(result.size);
  } catch {
    // Never collapse a bad existing copy into a successful compression.
    totals[reason] = (totals[reason] || 0) + 1;
  } finally { release(); }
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
    try { stat = fs.lstatSync(entry.file); if (!stat.isFile() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid())) continue; } catch { continue; }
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
