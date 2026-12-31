import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createGunzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { extension, header, invalid, memberIndex } from './backup-tar-header.js';

const MiB = 1024 ** 2;
const defaults = {
  maxEntries: 100000, maxFileBytes: 8192 * MiB, maxTotalBytes: 16384 * MiB,
  maxDepth: 32, minFreeBytes: 256 * MiB, timeoutMs: 30 * 60 * 1000
};
const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
const zero = Buffer.alloc(512);

function sameFile(stat, expected) {
  if (!stat.isFile() || stat.nlink !== 1n || ['dev', 'ino', 'size', 'ctimeNs', 'mtimeNs']
    .some(key => stat[key] !== expected[key])) invalid();
}

function diskBudget(dir, limits, count) {
  const stats = fs.statfsSync(dir, { bigint: true });
  if (stats.bavail * stats.bsize < BigInt(count) + BigInt(limits.minFreeBytes)) invalid('space');
}

// Reject pre-existing objects in the private destination. Only allow directory
// reuse when it is the very same directory that this pass created.
function verifyExtracted(ctx) {
  let remaining = ctx.created.size;
  function walk(dir) {
    for (const name of fs.readdirSync(dir)) {
      ctx.check();
      const file = path.join(dir, name);
      const expected = ctx.created.get(file);
      if (!expected) invalid();
      const stat = fs.lstatSync(file, { bigint: true });
      remaining--;
      if (expected.isDirectory()) {
        if (!stat.isDirectory() || stat.ino !== expected.ino || stat.dev !== expected.dev) invalid();
        walk(file);
      } else sameFile(stat, expected);
    }
  }
  walk(ctx.dir);
  if (remaining !== 0) invalid();
  ctx.verify();
}

function makeSink(ctx, member) {
  const { dir: root, limits, created } = ctx;
  if (member.skip) return null;
  ctx.verify();
  let dir = root;
  const parts = member.parts;
  for (let i = 0; i < parts.length - (member.directory ? 0 : 1); i++) {
    dir = path.join(dir, parts[i]);
    const expected = created.get(dir);
    if (!expected) fs.mkdirSync(dir, { mode: 0o700 });
    const stat = fs.lstatSync(dir, { bigint: true });
    if (!stat.isDirectory() || (expected && (expected.ino !== stat.ino || expected.dev !== stat.dev))) invalid();
    if (!expected) created.set(dir, stat);
  }
  if (member.directory) return null;
  diskBudget(root, limits, member.length);
  return fs.openSync(path.join(dir, parts.at(-1)), 'wx', 0o600);
}

// A bounded cursor over the inflated stream. Only headers and small metadata
// extensions are materialised. Even an all-zero tail has a finite budget.
function cursor(source, ctx) {
  const iterator = source[Symbol.asyncIterator]();
  let data = zero, offset = zero.length;
  return {
    async take(n, target, eof = false) {
      let used = 0;
      while (used < n) {
        if (offset === data.length) {
          ctx.check();
          const row = await iterator.next();
          if (row.done) {
            if (eof && !used) return false;
            invalid();
          }
          data = row.value;
          offset = 0;
        }
        const length = Math.min(n - used, data.length - offset);
        const part = data.subarray(offset, offset + length);
        if (Buffer.isBuffer(target)) part.copy(target, used);
        else if (typeof target === 'number') {
          if (used && used % MiB < length) diskBudget(ctx.dir, ctx.limits, n - used);
          let sent = 0;
          while (sent < part.length) {
            const bytes = fs.writeSync(target, part, sent, part.length - sent);
            if (bytes <= 0) invalid('space');
            sent += bytes;
          }
        } else if (target === 'padding' && !part.equals(zero.subarray(0, length))) invalid();
        used += length;
        offset += length;
      }
      return true;
    }
  };
}

async function readMembers(source, ctx, write) {
  const stream = cursor(source, ctx);
  const index = memberIndex(ctx.limits);
  const block = Buffer.alloc(512);
  let tailBlocks = 0, extra = null, metadata = 0;
  while (await stream.take(512, block, true)) {
    if (block.equals(zero)) {
      if (++tailBlocks > 2048) invalid('limit');
      continue;
    }
    if (tailBlocks) invalid();
    const item = header(block);
    let size = item.size;
    if (item.extended) {
      if (extra) invalid();
      metadata += size;
      if (size > 65536 || metadata > 32 * MiB) invalid('limit');
      const body = Buffer.alloc(size);
      await stream.take(size, body);
      extra = extension(item.extended, body);
    } else {
      const member = index.add(item, extra);
      extra = null;
      size = member.length;
      const fd = write ? makeSink(ctx, member) : null;
      try {
        await stream.take(size, fd);
        if (fd !== null) {
          const stat = fs.fstatSync(fd, { bigint: true });
          if (stat.size !== BigInt(size)) invalid();
          ctx.created.set(path.join(ctx.dir, ...member.parts), stat);
        }
      } finally { if (fd !== null) fs.closeSync(fd); }
    }
    await stream.take((512 - size % 512) % 512, 'padding');
  }
  if (tailBlocks < 2 || extra || !index.summary().entries) invalid();
  return index.summary();
}

async function readArchive(ctx, write) {
  const hash = crypto.createHash('sha256');
  const gunzip = createGunzip({ chunkSize: 64 * 1024 });
  let result, consumed = 0;
  // Read with explicit offsets, retaining ownership of the same fd across passes.
  async function* compressed() {
    while (consumed < ctx.size) {
      ctx.check();
      const buf = Buffer.allocUnsafe(Math.min(64 * 1024, ctx.size - consumed));
      const count = fs.readSync(ctx.fd, buf, 0, buf.length, consumed);
      if (!count) invalid();
      consumed += count;
      const part = buf.subarray(0, count);
      hash.update(part);
      yield part;
    }
  }
  await pipeline(compressed, gunzip, async source => {
    result = await readMembers(source, ctx, write);
  }, { signal: ctx.signal });
  if (consumed !== ctx.size || gunzip.bytesWritten !== ctx.size) invalid();
  ctx.verify();
  return { ...result, hash: hash.digest('hex') };
}

export async function extractBackupTar(archive, destination, options = {}) {
  const limits = { ...defaults };
  for (const key of Object.keys(defaults)) {
    const value = options.limits?.[key] ?? defaults[key];
    if (!Number.isSafeInteger(value) || value < 0) invalid('limit');
    limits[key] = value;
  }
  const deadline = performance.now() + limits.timeoutMs;
  const check = () => {
    options.check?.();
    if (options.signal?.aborted) invalid('cancelled');
    if (performance.now() >= deadline) invalid('timeout');
  };
  let fd;
  try {
    check();
    const file = fs.lstatSync(archive, { bigint: true });
    sameFile(file, file);
    if (!file.size || file.size > BigInt(17408 * MiB)) invalid('limit');
    fd = fs.openSync(archive, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const dir = path.resolve(destination);
    const root = fs.lstatSync(dir, { bigint: true });
    if (!root.isDirectory() || fs.readdirSync(dir).length) invalid();
    const verify = () => {
      check();
      sameFile(fs.fstatSync(fd, { bigint: true }), file);
      sameFile(fs.lstatSync(archive, { bigint: true }), file);
      const now = fs.lstatSync(dir, { bigint: true });
      if (!now.isDirectory() || root.dev !== now.dev || root.ino !== now.ino) invalid();
    };
    const ctx = { fd, size: Number(file.size), dir, verify, check, limits, signal: options.signal, created: new Map() };
    verify();
    const plan = await readArchive(ctx, false);
    if (fs.readdirSync(dir).length) invalid();
    diskBudget(dir, limits, plan.bytes);
    const actual = await readArchive(ctx, true);
    if (plan.hash !== actual.hash || plan.bytes !== actual.bytes || plan.entries !== actual.entries) invalid();
    verifyExtracted(ctx);
    diskBudget(dir, limits, 0);
    return { entries: actual.entries, bytes: actual.bytes };
  } catch (error) {
    check();
    if (['ENOSPC', 'EDQUOT'].includes(error?.code)) invalid('space');
    if (['space', 'limit', 'timeout', 'cancelled'].includes(error?.code)) invalid(error.code);
    invalid();
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
