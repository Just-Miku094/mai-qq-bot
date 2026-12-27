// Media scratch space belongs to a single process generation. Never enumerate the OS temp area.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';

const ROOT = '.media-workspace';
const OWNER = '.owner.json';
const FORMAT = 'media-input.v1';
const RETAIN_MS = 10 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const RUN = /^run-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const INPUT = /^qq-ffmpeg-[A-Za-z0-9]{6}$/;
const linux = process.platform === 'linux';
const uid = process.getuid?.() ?? -1;
const { O_RDONLY, O_NOFOLLOW = 0, O_DIRECTORY = 0, O_NONBLOCK = 0 } = fs.constants;
const missing = error => error.code === 'ENOENT';
const blank = dryRun => ({
  active: false, dryRun, scanned: 0, eligible: 0, removed: 0, live: 0, recent: 0, unknown: 0, errors: 0
});
let current;
let stats = blank(false);

function requireSafe(condition) {
  if (!condition) throw new Error('unsafe media workspace');
}

function same(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

function own(stat, directory) {
  return (directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1) &&
    (process.platform === 'win32' || (stat.uid === uid && (stat.mode & 0o7777) === (directory ? 0o700 : 0o600)));
}

// All removal on Linux uses pinned directory descriptors. A renamed parent cannot redirect a
// child unlink through a replacement symlink. No recursive removal is used in recovery.
function directory(name, action, expected) {
  const st = fs.lstatSync(name);
  requireSafe(own(st, true) && (!expected || same(expected, st)));
  if (!linux) return action(name, st);
  const fd = fs.openSync(name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const opened = fs.fstatSync(fd);
    requireSafe(same(st, opened) && own(opened, true));
    return action('/proc/self/fd/' + fd, opened);
  } finally { fs.closeSync(fd); }
}

function entries(dir, limit) {
  const stream = fs.opendirSync(dir);
  const names = [];
  try {
    let item;
    while ((item = stream.readSync())) {
      requireSafe(names.length < limit);
      names.push(item.name);
    }
  } finally { stream.closeSync(); }
  return names;
}

function base(dataDir) {
  requireSafe(typeof dataDir === 'string' && dataDir.length > 0);
  const dir = path.resolve(dataDir);
  requireSafe(dir !== path.parse(dir).root && fs.realpathSync.native(dir) === dir && fs.lstatSync(dir).isDirectory());
  return path.join(dir, ROOT);
}

function machine() {
  if (!linux) return null;
  try {
    const identity = fs.readFileSync('/etc/machine-id', 'utf8').trim();
    const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    const ns = fs.readlinkSync('/proc/self/ns/pid');
    if (!/^[a-f0-9]{32}$/.test(identity) || !UUID.test(boot) || !/^pid:\[\d+\]$/.test(ns)) return null;
    return { host: createHash('sha256').update(identity).digest('hex'), boot, ns };
  } catch { return null; }
}

function ticks(pid) {
  const raw = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
  const start = raw.slice(raw.lastIndexOf(')') + 2).split(' ')[19];
  requireSafe(/^\d+$/.test(start));
  return start;
}

function marker(dir, stat, name) {
  const file = path.join(dir, OWNER);
  const st = fs.lstatSync(file);
  requireSafe(own(st, false) && st.dev === stat.dev && st.size > 0 && st.size <= 1024);
  const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    requireSafe(same(st, fs.fstatSync(fd)));
    const buf = Buffer.alloc(1025);
    requireSafe(fs.readSync(fd, buf, 0, buf.length, 0) === st.size);
    const m = JSON.parse(buf.subarray(0, st.size).toString('utf8'));
    requireSafe(m?.type === FORMAT && m.uid === uid && m.run === name && same(m, stat)
      && Number.isSafeInteger(m.created) && m.created > 0 && Number.isSafeInteger(m.pid)
      && m.pid > 0 && m.pid < 2 ** 31 && typeof m.start === 'string'
      && typeof m.boot === 'string' && typeof m.ns === 'string'
      && Object.keys(m).length === 11);
    return { m, st };
  } finally { fs.closeSync(fd); }
}

function status(m, local) {
  if (!local || m.host !== local.host || !UUID.test(m.boot) || !/^\d+$/.test(m.start)
      || !/^pid:\[\d+\]$/.test(m.ns)) return 'unknown';
  if (m.boot === local.boot && m.ns !== local.ns) return 'unknown';
  // A PID that exists but no longer has the same start ticks may have been reused.
  // Keep this case rather than making a destructive decision on ambiguous metadata.
  try {
    process.kill(m.pid, 0);
    return m.boot === local.boot && ticks(m.pid) === m.start ? 'live' : 'unknown';
  } catch (error) {
    if (error.code !== 'ESRCH') return 'unknown';
    try { fs.statSync('/proc/' + m.pid); }
    catch (probe) { if (missing(probe)) return 'dead'; }
    return 'unknown';
  }
}

// Validate the entire small, flat generation before touching even the first input.
function contents(dir, run) {
  const files = [];
  let newest = run.mtimeMs;
  for (const name of entries(dir, 33)) {
    if (name === OWNER) continue;
    requireSafe(INPUT.test(name));
    const item = path.join(dir, name);
    directory(item, (sub, st) => {
      requireSafe(st.dev === run.dev);
      const list = entries(sub, 1);
      requireSafe(!list.length || list[0] === 'input');
      const input = list.length ? fs.lstatSync(path.join(sub, 'input')) : null;
      requireSafe(!input || (own(input, false) && input.dev === st.dev));
      newest = Math.max(newest, st.mtimeMs, input?.mtimeMs ?? 0);
      files.push({ item, st, input });
    });
  }
  return { newest, files };
}

function unlink(file, expected) {
  const st = fs.lstatSync(file);
  requireSafe(same(st, expected) && own(st, false));
  fs.unlinkSync(file);
}

function removeInput({ item, st, input }) {
  directory(item, sub => {
    if (input) unlink(path.join(sub, 'input'), input);
  }, st);
  requireSafe(same(st, fs.lstatSync(item)));
  fs.rmdirSync(item);
}

function removeInstance(item, dir, run, owner, files) {
  for (const entry of files) removeInput(entry);
  const list = entries(dir, 1);
  requireSafe(list.length === 1 && list[0] === OWNER && same(run, fs.lstatSync(item)));
  unlink(path.join(dir, OWNER), owner);
  fs.rmdirSync(item);
}

function scan(root, dryRun, minAgeMs) {
  const result = blank(dryRun);
  result.active = current?.root === root && !!current.run;
  const local = machine();
  const now = Date.now();
  directory(root, (baseDir, baseStat) => {
    for (const name of entries(baseDir, 256)) {
      result.scanned++;
      if (!RUN.test(name)) { result.unknown++; continue; }
      const item = path.join(baseDir, name);
      try {
        directory(item, (dir, run) => {
          requireSafe(run.dev === baseStat.dev);
          const { m, st } = marker(dir, run, name);
          const state = status(m, local);
          if (state !== 'dead') { result[state]++; return; }
          const { files, newest } = contents(dir, run);
          const age = now - Math.max(Math.floor(newest), Math.floor(st.mtimeMs), m.created);
          if (age < 0) { result.unknown++; return; }
          if (age < minAgeMs) { result.recent++; return; }
          result.eligible++;
          if (dryRun) return;
          try {
            requireSafe(status(m, local) === 'dead' && same(baseStat, fs.lstatSync(root)));
            removeInstance(item, dir, run, st, files);
            result.removed++;
          } catch { result.errors++; }
        });
      } catch { result.unknown++; }
    }
  });
  return result;
}

export function scanMediaWorkspace(dataDir, { dryRun = true, minAgeMs = RETAIN_MS } = {}) {
  const preview = dryRun !== false;
  const result = blank(preview);
  try {
    requireSafe(Number.isSafeInteger(minAgeMs) && minAgeMs >= 0);
    const root = base(dataDir);
    if (!fs.lstatSync(root, { throwIfNoEntry: false })) return result;
    return scan(root, preview, minAgeMs);
  } catch { result.errors++; return result; }
}

export function mediaWorkspaceStats() { return { ...stats }; }

export function startMediaWorkspace(dataDir, { minAgeMs = RETAIN_MS } = {}) {
  if (current) {
    requireSafe(current.dataDir === path.resolve(dataDir));
    current.users++;
    return mediaWorkspaceStats();
  }
  const state = current = { users: 1, dataDir: path.resolve(dataDir) };
  stats = scanMediaWorkspace(dataDir, { dryRun: false, minAgeMs });
  try {
    const root = state.root = base(dataDir);
    if (!fs.lstatSync(root, { throwIfNoEntry: false })) fs.mkdirSync(root, { mode: 0o700 });
    const name = 'run-' + randomUUID();
    directory(root, (baseDir, baseStat) => {
      const item = path.join(baseDir, name);
      fs.mkdirSync(item, { mode: 0o700 });
      directory(item, (dir, run) => {
        const local = machine();
        const owner = {
          type: FORMAT, uid, run: name, dev: run.dev, ino: run.ino, pid: process.pid, created: Date.now(),
          start: local ? ticks(process.pid) : '', host: local?.host ?? '', boot: local?.boot ?? '', ns: local?.ns ?? ''
        };
        fs.writeFileSync(path.join(dir, OWNER), JSON.stringify(owner), { flag: 'wx', mode: 0o600, flush: true });
        Object.assign(state, { run, baseStat, name });
      });
    });
    stats.active = true;
    if (stats.recent) {
      state.timer = setTimeout(() => {
        if (state === current) stats = scanMediaWorkspace(state.dataDir, { dryRun: false, minAgeMs });
      }, minAgeMs + 10);
      state.timer.unref?.();
    }
  } catch { stats.errors++; }
  return mediaWorkspaceStats();
}

function ownDirectory(state, action) {
  const root = base(state.dataDir);
  requireSafe(state.run && state.root === root);
  return directory(root, baseDir => {
    const item = path.join(baseDir, state.name);
    return directory(item, (dir, run) => {
      const { m, st } = marker(dir, run, state.name);
      requireSafe(m.pid === process.pid);
      return action(dir, item, run, st);
    }, state.run);
  }, state.baseStat);
}

export function stopMediaWorkspace() {
  const state = current;
  if (!state || --state.users > 0) return;
  clearTimeout(state.timer);
  try {
    if (state.run) ownDirectory(state, (dir, item, run, owner) => removeInstance(item, dir, run, owner, []));
  } catch { stats.errors++; }
  current = undefined;
  stats.active = false;
}

// Read-only statfs target. Reject a displaced generation before reserving space.
export function mediaInputParent() {
  const state = current;
  if (!state) return os.tmpdir();
  return ownDirectory(state, () => path.join(state.root, state.name));
}

export function createMediaInputDir() {
  const state = current;
  // Standalone codec tools have no service lifecycle. Their own random directories are
  // removed at completion only, never discovered by scanning a shared temp directory.
  if (!state) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-ffmpeg-'));
    return { dir, dispose: () => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 }) };
  }
  return ownDirectory(state, baseDir => {
    const scratch = fs.mkdtempSync(path.join(baseDir, 'qq-ffmpeg-'));
    const name = path.basename(scratch);
    const st = fs.lstatSync(scratch);
    const dir = path.join(state.root, state.name, name);
    requireSafe(INPUT.test(name) && same(fs.lstatSync(dir), st) && own(st, true));
    return {
      dir,
      dispose: () => ownDirectory(state, root => {
        const item = path.join(root, name);
        directory(item, sub => {
          const input = fs.lstatSync(path.join(sub, 'input'), { throwIfNoEntry: false });
          removeInput({ item, st, input });
        }, st);
      })
    };
  });
}
