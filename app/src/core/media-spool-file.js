import fs from 'node:fs';
import path from 'node:path';
import { createMediaInputDir, mediaInputParent } from './media-workspace.js';

const MiB = 1024 * 1024;
const FLOOR = 512 * MiB;
const STEP = 64 * 1024;
const { O_CREAT, O_EXCL, O_WRONLY, O_NOFOLLOW = 0 } = fs.constants;
const stats = {
  active: 0, reservedBytes: 0, peakReservedBytes: 0, streamed: 0, streamedBytes: 0,
  writtenBytes: 0, lowSpace: 0, failed: 0
};

export const mediaSpoolStats = () => ({ ...stats });

function spaceError() {
  return Object.assign(new Error('媒体临时空间不足或不可确认'), { mediaReason: 'disk_space' });
}

function checkFile(stat, expected) {
  if (!stat.isFile() || stat.nlink !== 1 || (process.platform !== 'win32' &&
    (stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600)) ||
    (expected && (stat.dev !== expected.dev || stat.ino !== expected.ino))) {
    throw new Error('unsafe media workspace');
  }
}

export function createSpoolFile(declared, streamed, signal) {
  let reserved = 0, written = 0, nextCheck = 0, scratch, fd, identity, directory, file;
  let ready = false, failed = false;
  stats.active++;
  function fail(error) {
    const low = error?.mediaReason === 'disk_space' || ['ENOSPC', 'EDQUOT'].includes(error?.code);
    if (!failed) {
      failed = true;
      stats.failed++;
      if (low) stats.lowSpace++;
    }
    if (low) throw spaceError();
    throw error;
  }

  // statfs.bavail already excludes space reserved for the system. Account for
  // the other pending input too, even if its writes haven't reached disk yet.
  async function reserve(total) {
    if (total <= nextCheck) return;
    const parent = scratch?.dir ?? mediaInputParent();
    const estimate = declared ?? Math.ceil(total / MiB) * MiB;
    let free;
    try {
      const { bsize, bavail } = await fs.promises.statfs(parent, { bigint: true });
      if (bsize <= 0 || bavail < 0) throw spaceError();
      free = BigInt(bsize) * BigInt(bavail);
    } catch { throw spaceError(); }
    signal.throwIfAborted();
    // No await between reading the process-wide reservations and committing.
    const other = stats.reservedBytes - reserved;
    if (free < BigInt(FLOOR + other + estimate - written)) throw spaceError();
    stats.reservedBytes = other + estimate;
    stats.peakReservedBytes = Math.max(stats.peakReservedBytes, stats.reservedBytes);
    reserved = estimate;
    nextCheck = Math.min(estimate, written + MiB);
  }

  function checkDirectory() {
    const stat = fs.lstatSync(scratch.dir);
    if (!stat.isDirectory() || path.dirname(scratch.dir) !== mediaInputParent()
      || stat.dev !== directory.dev || stat.ino !== directory.ino
      || (process.platform !== 'win32' && (stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700))) {
      throw new Error('unsafe media workspace');
    }
  }

  async function open() {
    scratch = createMediaInputDir();
    directory = fs.lstatSync(scratch.dir);
    checkDirectory();
    file = path.join(scratch.dir, 'input');
    fd = await fs.promises.open(file, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
    identity = await fd.stat();
    checkFile(identity);
    if (identity.dev !== directory.dev) throw new Error('unsafe media workspace');
  }

  async function append(chunk) {
    try {
      for (let at = 0; at < chunk.length;) {
        signal.throwIfAborted();
        const size = Math.min(STEP, chunk.length - at);
        await reserve(written + size);
        if (!fd) await open();
        signal.throwIfAborted();
        const { bytesWritten } = await fd.write(chunk, at, size);
        if (!bytesWritten) throw new Error('媒体写入未完成');
        written += bytesWritten;
        stats.writtenBytes += bytesWritten;
        at += bytesWritten;
      }
      signal.throwIfAborted();
    } catch (e) { fail(e); }
  }

  function checkedPath() {
    checkDirectory();
    const stat = fs.lstatSync(file);
    checkFile(stat, identity);
    if (stat.size !== written) throw new Error('媒体文件长度不符');
    return file;
  }

  async function finish() {
    try {
      await fd.close();
      fd = null;
      signal.throwIfAborted();
      checkedPath();
      ready = true;
      if (streamed) {
        stats.streamed++;
        stats.streamedBytes += written;
      }
    } catch (e) { fail(e); }
  }

  async function dispose() {
    try {
      if (!ready && !failed) stats.failed++;
      try { await fd?.close(); }
      finally { await scratch?.dispose(); }
    } finally {
      stats.reservedBytes -= reserved;
      stats.active--;
    }
  }

  return { append, checkedPath, finish, dispose };
}
