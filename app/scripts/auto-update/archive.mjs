import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';

const MiB = 1024 * 1024;
const MAX_COMPRESSED = 64 * MiB;
const MAX_EXPANDED = 256 * MiB;
const MAX_FILE = 32 * MiB;
const MAX_ENTRIES = 50000;
const MAX_PAX = 65536;
const BLOCK = 512;
const REQUIRED = ['package.json', 'package-lock.json', 'deploy.sh', 'src/server.js', 'scripts/auto-update.mjs'];

function invalid(code = 'INVALID') {
  throw Object.assign(new Error('Source validation failed: ' + code), {
    code: 'SOURCE_' + code, retryable: false
  });
}

function reject(error, signal) {
  signal?.throwIfAborted();
  if (error?.retryable === false && /^SOURCE_[A-Z_]+$/.test(error.code)) throw error;
  if (error?.code === 'ENOSPC' || error?.code === 'EDQUOT') invalid('SPACE');
  if (error?.code === 'EACCES' || error?.code === 'EPERM') invalid('PERMISSION');
  invalid();
}

export function assertSourceSpace(workDir, bytes = 0) {
  try {
    if (!Number.isSafeInteger(bytes) || bytes < 0) invalid('SPACE');
    const { bavail, bsize } = fs.statfsSync(workDir, { bigint: true });
    if (bavail * bsize < BigInt(1024 * MiB + bytes)) invalid('SPACE');
  } catch (error) {
    reject(error);
  }
}

function verifyRoot(dir) {
  if (path.resolve(dir) !== fs.realpathSync(dir) || !fs.lstatSync(dir).isDirectory()) invalid('ROOT');
}

function component(part) {
  if (!part || part === '.' || part === '..' || /[\x00-\x1f\x7f:\\]/u.test(part)
      || Buffer.byteLength(part) > 255 || part.toLowerCase() === '.git') invalid('PATH');
}

function checkRelative(parts) {
  if (!parts.length || parts.length > 32 || Buffer.byteLength(parts.join('/')) > 1024) invalid('PATH');
  if (['node_modules', '.npmrc', '.auto-update-test-data', '.auto-update-test-tmp'].includes(parts[0])) invalid('RESERVED');
}

function checkFile(info) {
  if (!info.isFile() || info.nlink !== 1) invalid('TYPE');
  if (info.size > MAX_FILE) invalid('FILE_SIZE');
}

// Applied to both lanes. Do not follow checkout symlinks or inspect their targets.
export async function validateCheckout(workDir, { signal } = {}) {
  const needed = new Set(REQUIRED);
  let entries = 0;
  let bytes = 0;
  async function walk(dir, parent) {
    signal?.throwIfAborted();
    const handle = fs.opendirSync(dir, { encoding: 'buffer' });
    try {
      for (let item; (item = handle.readSync());) {
        if (++entries > MAX_ENTRIES) invalid('ENTRY_LIMIT');
        if (entries % 128 === 0) await new Promise(resolve => setImmediate(resolve));
        signal?.throwIfAborted();
        const name = decode(item.name);
        component(name);
        const parts = [...parent, name];
        checkRelative(parts);
        const file = path.join(dir, name);
        const info = fs.lstatSync(file);
        if (info.isDirectory()) {
          await walk(file, parts);
        } else {
          checkFile(info);
          needed.delete(parts.join('/'));
          bytes += info.size;
          if (bytes > MAX_EXPANDED) invalid('EXPANDED_SIZE');
        }
      }
    } finally {
      handle.closeSync();
    }
  }
  try {
    signal?.throwIfAborted();
    verifyRoot(workDir);
    await walk(workDir, []);
    signal?.throwIfAborted();
    if (needed.size) invalid('INCOMPLETE');
    const pkgFile = path.join(workDir, 'package.json');
    if (fs.lstatSync(pkgFile).size > MiB) invalid('MANIFEST');
    const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
    if (!['qq-agent', 'qq-agent-plus'].includes(pkg?.name)) invalid('PROJECT');
    assertSourceSpace(workDir);
    return { entries, bytes };
  } catch (error) {
    reject(error, signal);
  }
}

function decode(buf) {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf);
}

function field(buf) {
  const end = buf.indexOf(0);
  if (end < 0) return decode(buf);
  if (buf.subarray(end).some(byte => byte !== 0)) invalid('HEADER');
  return decode(buf.subarray(0, end));
}

function octal(buf) {
  const s = decode(buf).replace(/[\0 ]+$/, '').trimStart();
  if (!/^[0-7]+$/.test(s)) invalid('HEADER');
  return parseInt(s, 8);
}

function header(block) {
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : block[i];
  if (octal(block.subarray(148, 156)) !== sum || !block.subarray(257, 262).equals(Buffer.from('ustar'))) invalid('HEADER');
  const prefix = block[262] === 0 ? field(block.subarray(345, 500)) : '';
  const name = field(block.subarray(0, 100));
  const type = String.fromCharCode(block[156] || 48);
  if (!['g', 'x', '0', '5'].includes(type) || !name || field(block.subarray(157, 257))) invalid('TYPE');
  const size = octal(block.subarray(124, 136));
  if (type === '5' && size) invalid('HEADER');
  if (size > MAX_FILE) invalid('FILE_SIZE');
  return { size, type, mode: octal(block.subarray(100, 108)), name: prefix ? prefix + '/' + name : name };
}

// Accept git archive's commit annotation and long paths. Size overrides,
// alternate link targets and sparse file extensions are never interpreted.
function readPax(data, global, revision) {
  let pos = 0;
  let fullPath = '';
  while (pos < data.length) {
    const space = data.indexOf(32, pos);
    if (space < 0 || space - pos > 6) invalid('PAX');
    const length = decode(data.subarray(pos, space));
    if (!/^[1-9][0-9]*$/.test(length)) invalid('PAX');
    const end = pos + Number(length);
    if (end <= space + 3 || end > data.length || data[end - 1] !== 10) invalid('PAX');
    const pair = decode(data.subarray(space + 1, end - 1));
    if (!global && !fullPath && pair.startsWith('path=')) {
      fullPath = pair.slice(5);
      if (!fullPath) invalid('PAX');
    } else if (global && pair === 'comment=' + revision) {
      // Optional git commit annotation must match the pinned revision.
    } else if (!/^(?:mtime|atime|ctime)=-?\d+(?:\.\d+)?$/.test(pair)) invalid('PAX');
    pos = end;
  }
  return fullPath;
}

// Input is an exclusively owned empty checkout below a private run directory.
// Never use archive metadata to create links, set ownership or restore special bits.
async function unpack(stream, dir, prefix, revision, signal) {
  let expandedBytes = 0;
  let entries = 0;
  let zeros = 0;
  let fd;
  let pendingPath = null;
  const explicit = new Set();
  const folders = new Set(['']);
  const block = Buffer.alloc(BLOCK);
  let used = 0;
  let active = null;
  let padding = 0;
  let pax = null;
  let checkAt = 0;

  function create(item) {
    const raw = pendingPath || item.name;
    pendingPath = null;
    const directory = item.type === '5';
    const parts = (directory ? raw.replace(/\/$/, '') : raw).split('/');
    if (parts.shift() !== prefix) invalid('PREFIX');
    if (!parts.length && !directory) invalid('PATH');
    parts.forEach(component);
    if (parts.length) checkRelative(parts);
    const relative = parts.join('/');
    if (explicit.has(relative)) invalid('DUPLICATE');
    explicit.add(relative);
    // An explicit directory may appear after a child implicitly created it.
    let parent = '';
    for (const part of directory ? parts : parts.slice(0, -1)) {
      parent = parent ? parent + '/' + part : part;
      if (!folders.has(parent)) {
        if (folders.size > MAX_ENTRIES) invalid('ENTRY_LIMIT');
        fs.mkdirSync(path.join(dir, parent), { mode: 0o700 });
        folders.add(parent);
      }
    }
    if (directory) return;
    assertSourceSpace(dir, item.size);
    fd = fs.openSync(path.join(dir, relative), 'wx', item.mode & 0o111 ? 0o700 : 0o600);
  }

  function finish() {
    if (fd !== undefined) {
      const old = fd;
      fd = undefined;
      fs.closeSync(old);
    }
    if (pax) {
      const fullPath = readPax(pax, active.type === 'g', revision);
      if (active.type === 'x') pendingPath = fullPath;
      pax = null;
    }
    active = null;
  }

  try {
    for await (const chunk of stream) {
      signal?.throwIfAborted();
      expandedBytes += chunk.length;
      if (expandedBytes > MAX_EXPANDED) invalid('EXPANDED_SIZE');
      if (expandedBytes >= checkAt) {
        assertSourceSpace(dir, chunk.length);
        checkAt = expandedBytes + 4 * MiB;
      }
      let at = 0;
      while (at < chunk.length) {
        if (active) {
          const size = Math.min(active.size - used, chunk.length - at);
          if (pax) chunk.copy(pax, used, at, at + size);
          else if (fs.writeSync(fd, chunk, at, size) !== size) invalid('WRITE');
          at += size;
          used += size;
          if (used === active.size) {
            used = 0;
            finish();
          }
        } else if (padding) {
          const size = Math.min(chunk.length - at, padding);
          if (chunk.subarray(at, at + size).some(byte => byte !== 0)) invalid('PADDING');
          padding -= size;
          at += size;
        } else {
          const size = Math.min(BLOCK - used, chunk.length - at);
          chunk.copy(block, used, at, at + size);
          used += size;
          at += size;
          if (used !== BLOCK) continue;
          used = 0;
          if (block.every(b => b === 0)) {
            zeros++;
            continue;
          }
          if (zeros) invalid('TRAILING');
          active = header(block);
          if (++entries > MAX_ENTRIES) invalid('ENTRY_LIMIT');
          if (active.type === 'g' || active.type === 'x') {
            if (!active.size || active.size > MAX_PAX || pendingPath !== null) invalid('PAX');
            pax = Buffer.alloc(active.size);
          } else {
            create(active);
          }
          padding = (BLOCK - active.size % BLOCK) % BLOCK;
          if (!active.size) finish();
        }
      }
    }
    if (!explicit.size || active || padding || used || pendingPath !== null || zeros < 2) invalid('TRUNCATED');
    assertSourceSpace(dir);
    return { entries, expandedBytes };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export async function extractSourceArchive(response, workDir, { signal, repository, revision }) {
  const hash = createHash('sha256');
  let bytes = 0;
  let input;
  try {
    signal?.throwIfAborted();
    verifyRoot(workDir);
    const match = /^https:\/\/github\.com\/[a-zA-Z0-9_.-]+\/([a-zA-Z0-9_.-]+)\.git$/.exec(repository);
    if (!match || !/^[0-9a-f]{40}$/.test(revision) || !response.ok || !response.body) invalid('SOURCE');
    const length = response.headers.get('content-length');
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_COMPRESSED)) invalid('LENGTH');
    if (fs.readdirSync(workDir).length) invalid('WORKSPACE');
    assertSourceSpace(workDir, MAX_EXPANDED);
    input = Readable.fromWeb(response.body, { signal });
    return await pipeline(input, async function* bounded(stream) {
      for await (const chunk of stream) {
        signal?.throwIfAborted();
        bytes += chunk.length;
        if (bytes > MAX_COMPRESSED || (length !== null && bytes > Number(length))) invalid('LENGTH');
        hash.update(chunk);
        yield chunk;
      }
      if (length !== null && bytes !== Number(length)) invalid('LENGTH');
    }, createGunzip(), async stream => {
      const result = await unpack(stream, workDir, match[1] + '-' + revision, revision, signal);
      signal?.throwIfAborted();
      return { ...result, bytes, sha256: hash.digest('hex') };
    }, { signal });
  } catch (error) {
    if (!input && response?.body && !response.body.locked) response.body.cancel().catch(() => {});
    reject(error, signal);
  }
}
