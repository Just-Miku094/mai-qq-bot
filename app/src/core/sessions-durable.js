import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DATA_DIR } from './config.js';

export function check(value) {
  if (!value) throw new Error('Invalid or changed settlement file');
}

const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0, O_DIRECTORY = 0 } = fs.constants;
const owner = st => !process.getuid || Number(st.uid) === process.getuid();
export function privateDir(dir, create = false) {
  if (create && !fs.lstatSync(dir, { throwIfNoEntry: false })) {
    fs.mkdirSync(dir, { mode: 0o700 });
    syncDir(path.dirname(dir));
  }
  const stat = fs.lstatSync(dir);
  check(stat.isDirectory() && owner(stat) && fs.realpathSync.native(dir) === path.resolve(dir));
  if (dir !== DATA_DIR) check(!(stat.mode & 0o077));
}

export function syncDir(dir) {
  const fd = fs.openSync(dir, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

export function statOf(file) {
  const st = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (st) check(st.isFile() && st.nlink === 1n && owner(st));
  return st;
}

export function same(a, b) {
  return a === b || (a && b && a.ino === b.ino && a.dev === b.dev &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.size === b.size);
}

export function snapshot(file, limit = 8388608) {
  const stat = statOf(file);
  if (!stat) return null;
  check(stat.size <= limit);
  const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    check(same(stat, fs.fstatSync(fd, { bigint: true })));
    const raw = Buffer.allocUnsafe(Number(stat.size));
    for (let pos = 0; pos < raw.length;) {
      const got = fs.readSync(fd, raw, pos, raw.length - pos, null);
      check(got > 0);
      pos += got;
    }
    check(BigInt(raw.length) === stat.size && same(stat, statOf(file)));
    return { raw, stat };
  } finally { fs.closeSync(fd); }
}

// The service holds the instance lock. Recheck identity even under that lock
// so an unexpected local replacement never gets silently overwritten.
export function replace(file, raw, previous, tmp, progress) {
  const dir = path.dirname(file);
  tmp ||= path.join(dir, '.usage-' + process.pid + '-' + randomUUID() + '.tmp');
  const fd = fs.openSync(tmp, 'wx', 0o600);
  let created;
  try {
    try {
      created = fs.fstatSync(fd, { bigint: true });
      fs.fchmodSync(fd, 0o600);
      fs.writeFileSync(fd, raw);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    const ready = snapshot(tmp, raw.length);
    check(ready?.stat.ino === created.ino && ready.stat.dev === created.dev && ready.raw.equals(raw));
    check(same(previous?.stat, statOf(file)));
    // Never infer whether rename took effect from its return/exception alone.
    // The in-memory owner can recognize this exact inode on a later attempt.
    if (progress) progress.candidate = ready.stat;
    try {
      fs.renameSync(tmp, file);
    } catch (error) {
      // A failed return may still have consumed the staging name. In that
      // case never recreate a subsequently missing destination.
      if (progress) {
        try {
          const left = statOf(tmp);
          progress.renamed = left?.ino !== ready.stat.ino || left.dev !== ready.stat.dev;
        } catch { progress.renamed = true; }
      }
      throw error;
    }
    if (progress) progress.renamed = true;
    created = null;
    syncDir(dir);
    const published = snapshot(file, raw.length);
    check(published?.stat.ino === ready.stat.ino && published.stat.dev === ready.stat.dev && published.raw.equals(raw));
    if (progress) progress.published = published.stat;
  } finally {
    if (created) {
      const st = statOf(tmp);
      if (st?.dev === created.dev && st.ino === created.ino) fs.unlinkSync(tmp);
    }
  }
}

export function retire(file, previous) {
  check(previous && same(previous.stat, statOf(file)));
  fs.unlinkSync(file);
  syncDir(path.dirname(file));
}

export function reapTemps(dir) {
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })) return;
  privateDir(dir);
  for (const name of fs.readdirSync(dir)) {
    const m = /^\.usage-([1-9]\d{0,8})-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.tmp$/u.exec(name);
    if (!m) continue;
    try { process.kill(Number(m[1]), 0); continue; }
    catch (e) { if (e.code !== 'ESRCH') continue; }
    const file = path.join(dir, name);
    const st = statOf(file);
    if (st && !(st.mode & 0o077n)) retire(file, { stat: st });
  }
}
