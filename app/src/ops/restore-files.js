import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { loadBackupKey } from '../core/backup-key.js';

const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
export const FLOOR = 256 * 1024 * 1024;

export function reject(code) {
  throw Object.assign(new Error(code), { code });
}

export function identify(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

export function statOf(file) {
  return fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
}

export function reserve(dir, bytes, floor = FLOOR) {
  const { bavail, bsize } = fs.statfsSync(dir, { bigint: true });
  if (bavail * bsize < BigInt(bytes) + BigInt(floor)) reject('space');
}

// Keep one descriptor open across validation and the final handoff. Compare
// both names and the open object, including writes to the same inode.
export function pinFile(file, expected, maxBytes) {
  const initial = statOf(file);
  if (!initial?.isFile() || initial.nlink !== 1n) reject('changed');
  const stamp = identify(initial);
  if (expected != null && expected !== stamp) reject('changed');
  if (initial.size > BigInt(maxBytes)) reject('limit');
  const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  const check = () => {
    const named = statOf(file);
    if (!named?.isFile() || identify(named) !== stamp
      || identify(fs.fstatSync(fd, { bigint: true })) !== stamp) reject('changed');
  };
  try {
    check();
    return { fd, size: Number(initial.size), check, close: () => fs.closeSync(fd) };
  } catch (error) { fs.closeSync(fd); throw error; }
}

export function queuedKey(file, expected, create = false) {
  if (!file || !path.isAbsolute(file) || !expected || process.env.QQ_AGENT_BACKUP_KEY) reject('key');
  try {
    if (expected === 'missing' && create && !statOf(file)) {
      let stamp;
      const key = crypto.randomBytes(32);
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const fd = fs.openSync(file, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, key.toString('hex') + '\n');
        fs.fsyncSync(fd);
        stamp = identify(fs.fstatSync(fd, { bigint: true }));
      } finally { fs.closeSync(fd); }
      if (stamp !== identify(statOf(file))) reject('key');
      return { key, stamp };
    }
    const pinned = pinFile(file, expected, 4096);
    try {
      const stat = fs.fstatSync(pinned.fd);
      if ((stat.mode & 0o077) || stat.uid !== process.getuid?.()) reject('key');
      const raw = fs.readFileSync(pinned.fd);
      pinned.check();
      if (raw.length === 32) return { key: raw, stamp: expected };
      const hex = raw.toString('utf8').trim();
      if (/^[0-9a-f]{64}$/i.test(hex)) return { key: Buffer.from(hex, 'hex'), stamp: expected };
    } finally { pinned.close(); }
  } catch { reject('key'); }
  reject('key');
}

export async function privateCopy(source, dest, opts) {
  const { fd, size } = source;
  const encrypted = opts.file.endsWith('.enc');
  if (!/\.tar\.gz(?:\.enc)?$/.test(opts.file) || size < 2) reject('archive');
  const head = Buffer.alloc(20);
  fs.readSync(fd, head, 0, head.length, 0);
  let start = 0, end = size - 1;
  const stages = [];
  if (encrypted) {
    if (opts.noEncrypt || size <= 36 || head.subarray(0,8).toString() !== 'QQAGENT1') reject('archive');
    let key;
    try {
      key = opts.queued ? queuedKey(opts.keyFile, opts.keyIdentity).key : loadBackupKey({ keyFile: opts.keyFile });
    } catch { reject('key'); }
    const tag = Buffer.alloc(16);
    if (fs.readSync(fd, tag, 0, 16, size - 16) !== 16) reject('changed');
    const cipher = crypto.createDecipheriv('aes-256-gcm', key, head.subarray(8));
    cipher.setAuthTag(tag);
    stages.push(cipher);
    start = 20;
    end -= 16;
  } else if (head[0] !== 31 || head[1] !== 139) reject('archive');
  const dir = path.dirname(dest);
  reserve(dir, size, opts.limits?.minFreeBytes);
  let written = 0;
  stages.push(new Transform({
    transform(chunk, enc, done) {
      try {
        opts.check();
        if (written % (4 * 1024 * 1024) < chunk.length) reserve(dir, chunk.length, opts.limits?.minFreeBytes);
        written += chunk.length;
        done(null, chunk);
      } catch (error) { done(error); }
    }
  }));
  try {
    await pipeline(fs.createReadStream(null, { fd, start, end, autoClose: false }),
      ...stages, fs.createWriteStream(dest, { flags: 'wx', mode: 0o600 }), { signal: opts.signal });
  } catch (error) {
    opts.check();
    if (['ENOSPC', 'EDQUOT', 'space'].includes(error.code)) reject('space');
    reject(encrypted ? 'key' : 'archive');
  }
  if (written !== end - start + 1) reject('changed');
  source.check();
}

export function treeSeal(root, check, limits = {}) {
  const digest = crypto.createHash('sha256');
  let entries = 0, bytes = 0;
  function walk(file, depth) {
    check();
    if (++entries > (limits.maxEntries ?? 100000) + 1 || depth > (limits.maxDepth ?? 32)) reject('limit');
    const stat = statOf(file);
    if (!stat || !(stat.isDirectory() || (stat.isFile() && stat.nlink === 1n))) reject('changed');
    digest.update(JSON.stringify([path.relative(root, file), identify(stat), String(stat.mode)]));
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(file).sort()) {
        if (name.toLowerCase() === 'stack-credentials') reject('root');
        walk(path.join(file, name), depth + 1);
      }
    } else {
      bytes += Number(stat.size);
      if (bytes > (limits.maxTotalBytes ?? 16 * 1024 ** 3)) reject('limit');
    }
  }
  walk(root, 0);
  return { bytes, seal: digest.digest('hex') };
}

export function tempTree(parent, prefix) {
  const dir = fs.mkdtempSync(path.join(parent, prefix));
  const st = statOf(dir);
  const verify = () => {
    const current = statOf(dir);
    if (!current?.isDirectory() || current.dev !== st.dev || current.ino !== st.ino) reject('changed');
  };
  return { dir, verify, dispose() {
    verify();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } };
}
