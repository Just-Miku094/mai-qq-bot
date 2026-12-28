// Synchronous guards are used again immediately before every destructive step.
// The live service owns an instance lock. Per-ID exclusion also spans registries.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { DATA_DIR } from './config.js';

export const SESSIONS_DIR = path.resolve(DATA_DIR, 'sessions');
export const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const FLAGS = fs.constants;
const NOFOLLOW = FLAGS.O_NOFOLLOW || 0;
const NONBLOCK = FLAGS.O_NONBLOCK || 0;
const owned = stat => !process.getuid || Number(stat.uid) === process.getuid();
const fail = () => { throw new Error('Unsafe or changed session archive'); };
export const archiveId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,150}$/u.test(id);

export function assertArchiveDirectory() {
  const stat = fs.lstatSync(SESSIONS_DIR);
  if (!stat.isDirectory() || !owned(stat) || fs.realpathSync.native(SESSIONS_DIR) !== SESSIONS_DIR) fail();
  return stat;
}

function inside(file) {
  return path.dirname(file) === SESSIONS_DIR && path.resolve(file) === file;
}

export function sameInode(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

function unchanged(a, b) {
  return sameInode(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

export function archiveStat(file) {
  if (!inside(file)) fail();
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || !owned(stat)) fail();
  return stat;
}

export function assertUnchanged(file, stat) {
  assertArchiveDirectory();
  if (!unchanged(archiveStat(file), stat)) fail();
}

export function syncArchiveDirectory() {
  const original = assertArchiveDirectory();
  const fd = fs.openSync(SESSIONS_DIR, FLAGS.O_RDONLY | NOFOLLOW | (FLAGS.O_DIRECTORY || 0));
  try {
    if (!sameInode(original, fs.fstatSync(fd))) fail();
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}

// Limit input even if an archive grows after fstat. Decompression has its own
// cap, tightened to the exact source length when verifying a candidate.
export function readArchive(file, compressed = false, expected = MAX_ARCHIVE_BYTES, sync = false) {
  assertArchiveDirectory();
  const stat = archiveStat(file);
  if (stat.size > MAX_ARCHIVE_BYTES || expected <= 0 || expected > MAX_ARCHIVE_BYTES) fail();
  const fd = fs.openSync(file, FLAGS.O_RDONLY | NOFOLLOW | NONBLOCK);
  try {
    if (!unchanged(stat, fs.fstatSync(fd, { bigint: true }))) fail();
    const bytes = Buffer.allocUnsafe(Number(stat.size));
    for (let n = 0; n < bytes.length;) {
      const got = fs.readSync(fd, bytes, n, bytes.length - n, null);
      if (!got) fail();
      n += got;
    }
    if (sync) fs.fsyncSync(fd);
    if (!unchanged(stat, fs.fstatSync(fd, { bigint: true }))) fail();
    assertUnchanged(file, stat);
    const raw = compressed ? zlib.gunzipSync(bytes, { maxOutputLength: expected }) : bytes;
    return { raw, stat };
  } finally { fs.closeSync(fd); }
}

export function decodeSession(raw, id) {
  const data = JSON.parse(raw.toString('utf8'));
  if (!archiveId(id) || data?.id !== id) fail();
  return data;
}

export function isTerminal(status) {
  return ['done', 'error', 'aborted', 'noreply'].includes(status);
}
