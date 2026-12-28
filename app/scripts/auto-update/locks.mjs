import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const GRACE = 5 * 60 * 1000;
const BUSY = 'Another update process is running';
const STARTING = 'Another update process is starting';
const TAKING_OVER = 'Another update process is taking over the lock';
const generation = /^[a-f0-9]{32}$/u;
const validPid = (pid) => Number.isSafeInteger(pid) && pid > 0 && pid < 2147483648;

function refuse(message = BUSY) {
  throw Object.assign(new Error(message), { code: 'UPDATE_BUSY' });
}

function assertLocalDirectory(dir) {
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || fs.realpathSync(dir) !== path.resolve(dir)
    || (process.getuid && st.uid !== process.getuid())) refuse();
  return st;
}

function regular(st) {
  if (!st.isFile() || st.nlink !== 1 || (process.getuid && st.uid !== process.getuid())) refuse();
  return st;
}

function syncDirectory(dir) {
  const fd = fs.openSync(dir, fs.constants.O_DIRECTORY | fs.constants.O_RDONLY);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function statOrAbsent(file) {
  try { return fs.lstatSync(file); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function same(a, b) {
  return a && b && a.dev === b.dev && a.ino === b.ino;
}

// Never mistake a failed stat/read for an expired file. Keep the opened inode
// pinned while inspecting and comparing the name, including under takeover.
function snapshot(file) {
  const st = statOrAbsent(file);
  if (!st) return null;
  if (regular(st).size > 4096) refuse();
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const meta = regular(fs.fstatSync(fd));
    if (!same(meta, st)) refuse();
    const text = fs.readFileSync(fd, 'utf8');
    if (!same(meta, fs.lstatSync(file)) || Buffer.byteLength(text) !== meta.size) refuse();
    const owner = text ? JSON.parse(text) : null;
    return { file, meta, text, owner };
  } finally { fs.closeSync(fd); }
}

function unchanged(record) {
  const check = snapshot(record.file);
  return !!check && same(check.meta, record.meta) && check.text === record.text
    && check.meta.ctimeMs === record.meta.ctimeMs && check.meta.mtimeMs === record.meta.mtimeMs;
}

function removeExact(record) {
  if (!unchanged(record)) refuse();
  fs.unlinkSync(record.file);
}

function exclusive(file, owner) {
  const fd = fs.openSync(file, 'wx', 0o600);
  try {
    const meta = regular(fs.fstatSync(fd));
    try {
      const text = JSON.stringify(owner);
      fs.writeFileSync(fd, text);
      fs.fsyncSync(fd);
      const saved = snapshot(file);
      if (!saved || saved.text !== text || !same(meta, saved.meta)) refuse();
      syncDirectory(path.dirname(file));
      return saved;
    } catch (err) {
      if (same(meta, fs.fstatSync(fd)) && same(meta, statOrAbsent(file))) fs.unlinkSync(file);
      throw err;
    }
  } finally { fs.closeSync(fd); }
}

function present(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}

function identity() {
  // A reused live PID always blocks. Linux start/boot IDs only bind our own
  // ancillary files; a clock change never establishes that an owner has died.
  if (process.platform !== 'linux') return '';
  const stat = fs.readFileSync('/proc/self/stat', 'utf8');
  const ticks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
  return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() + ':' + ticks;
}

export function takeoverAllowed(record, now, alive, mutex = false) {
  if (!record) return false;
  const { owner, meta, text } = record;
  if (!Number.isFinite(meta.mtimeMs) || !Number.isFinite(now) || now < Math.floor(meta.mtimeMs)) return false;
  if (text === '') return now - meta.mtimeMs >= GRACE;
  if (!owner || typeof owner !== 'object' || Array.isArray(owner)) return false;
  if (!validPid(owner.pid) || alive) return false;
  if (owner.runId !== undefined && (!generation.test(owner.runId)
    || typeof owner.start !== 'string')) return false;
  return !mutex || now - meta.mtimeMs >= GRACE;
}

function available(record, mutex = false) {
  const pid = record?.owner?.pid;
  return takeoverAllowed(record, Date.now(), validPid(pid) && present(pid), mutex);
}

function bound(owner, marker) {
  return generation.test(owner?.runId) && marker?.runId === owner.runId
    && marker.pid === owner.pid && marker.start === owner.start && marker.startedAt === owner.startedAt;
}

// BEGIN IMMEDIATE is an OS-backed, non-blocking guard on a dedicated database.
// It covers initial creation, stale takeover and the whole cleanup/release.
// A killed process cannot strand this guard. The legacy PID file remains the
// public interop signal. No application DB is opened or locked here.
function enter(dataDir) {
  const file = path.join(dataDir, '.auto-update.guard.sqlite');
  const old = statOrAbsent(file);
  if (old) regular(old);
  else {
    const fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    try { regular(fs.fstatSync(fd)); } finally { fs.closeSync(fd); }
  }
  for (const suffix of ['-journal', '-wal', '-shm']) {
    const st = statOrAbsent(file + suffix);
    if (st) regular(st);
  }
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function createLocks(ctx) {
  const { dataDir, paths } = ctx;
  const runId = randomUUID().replaceAll('-', '');
  const mutex = paths.lock + '.takeover';
  const childFile = paths.lock + '.child';
  const handoff = path.join(dataDir, '.auto-update-handoff.json');
  const owner = { runId, pid: process.pid, startedAt: Date.now(), start: identity() };
  const workspace = (id) => path.join(paths.workRoot, 'run-' + id);
  let guard;
  let claim;
  let child;
  let workspaceMeta;
  let abandonedRunId = '';

  function releaseGuard() {
    if (!guard) return;
    try { guard.close(); } finally { guard = null; }
  }

  function assertClaim() {
    if (!guard || !claim || !unchanged(claim)) refuse();
  }

  function checkChild(parent) {
    const previous = snapshot(childFile);
    if (previous) {
      if (!bound(parent, previous.owner) || !validPid(previous.owner.pgid)
        || present(-previous.owner.pgid)) refuse();
    }
    return previous;
  }

  function cleanup(parent, meta) {
    if (!generation.test(parent?.runId) || statOrAbsent(handoff)
      || statOrAbsent(path.join(dataDir, '.deploy-in-progress'))) return;
    const dir = workspace(parent.runId);
    if (!statOrAbsent(dir)) return;
    assertLocalDirectory(paths.workRoot);
    const directory = assertLocalDirectory(dir);
    if (meta && !same(meta, directory)) refuse();
    const mark = snapshot(path.join(dir, '.owner'));
    if (!bound(parent, mark?.owner) || mark.owner.dev !== directory.dev || mark.owner.ino !== directory.ino) return;
    if (!unchanged(mark) || !same(directory, assertLocalDirectory(dir))) refuse();
    fs.rmSync(dir, { recursive: true, force: false });
    syncDirectory(paths.workRoot);
  }

  function replace(stale) {
    const oldMutex = snapshot(mutex);
    if (oldMutex) {
      if (!available(oldMutex, true)) refuse(TAKING_OVER);
      removeExact(oldMutex);
    }
    const ticket = exclusive(mutex, owner);
    try {
      if (!unchanged(ticket) || !unchanged(stale) || !available(stale)) refuse(TAKING_OVER);
      const orphan = checkChild(stale.owner);
      if (orphan) removeExact(orphan);
      cleanup(stale.owner);
      if (!unchanged(ticket) || !available(stale)) refuse(TAKING_OVER);
      removeExact(stale);
      return exclusive(paths.lock, owner);
    } finally {
      if (unchanged(ticket)) removeExact(ticket);
    }
  }

  function acquireLock() {
    if (guard) refuse();
    try {
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      assertLocalDirectory(dataDir);
      guard = enter(dataDir);
      const previous = snapshot(paths.lock);
      if (previous) {
        if (!available(previous)) refuse(previous.owner?.pid ? BUSY : STARTING);
        claim = replace(previous);
        if (generation.test(previous.owner?.runId)) abandonedRunId = previous.owner.runId;
      } else {
        const oldMutex = snapshot(mutex);
        if (oldMutex) {
          if (!available(oldMutex, true)) refuse(TAKING_OVER);
          removeExact(oldMutex);
        }
        if (statOrAbsent(childFile)) refuse();
        claim = exclusive(paths.lock, owner);
      }
      assertClaim();
    } catch (error) {
      releaseGuard();
      if (error.code === 'UPDATE_BUSY') throw error;
      refuse();
    }
  }

  // Only a resolved and removed deployment receipt authorizes this call.
  // Never infer ownership from a directory name or wall-clock age alone.
  function cleanupRecovered(id) {
    try {
      assertClaim();
      if (typeof id !== 'string' || !generation.test(id) || id === runId
        || statOrAbsent(handoff) || statOrAbsent(path.join(dataDir, '.deploy-in-progress'))
        || statOrAbsent(path.join(dataDir, '.deploy.lock')) || statOrAbsent(childFile)) return false;
      const dir = workspace(id);
      if (!statOrAbsent(dir)) return true;
      assertLocalDirectory(paths.workRoot);
      const meta = assertLocalDirectory(dir);
      const marker = snapshot(path.join(dir, '.owner'));
      const parent = marker?.owner;
      if (!parent || parent.runId !== id || !validPid(parent.pid) || present(parent.pid)
        || typeof parent.start !== 'string' || !Number.isFinite(parent.startedAt)) return false;
      cleanup(parent, meta);
      return !statOrAbsent(dir);
    } catch {
      // A stale directory is preferable to deleting unproven evidence.
      return false;
    }
  }

  function createWorkspace() {
    assertClaim();
    ctx.signal?.throwIfAborted();
    fs.mkdirSync(paths.workRoot, { recursive: true, mode: 0o700 });
    assertLocalDirectory(paths.workRoot);
    const dir = workspace(runId);
    fs.mkdirSync(dir, { mode: 0o700 });
    workspaceMeta = assertLocalDirectory(dir);
    const { dev, ino } = workspaceMeta;
    exclusive(path.join(dir, '.owner'), { ...owner, dev, ino });
    syncDirectory(paths.workRoot);
    const checkout = path.join(dir, 'checkout');
    fs.mkdirSync(checkout, { mode: 0o700 });
    return checkout;
  }

  function markChild(pid) {
    assertClaim();
    if (!validPid(pid) || pid === 1 || child) refuse();
    child = exclusive(childFile, { ...owner, pgid: pid });
  }

  function clearChild() {
    assertClaim();
    if (!child) return;
    if (present(-child.owner.pgid)) refuse();
    removeExact(child);
    child = null;
    syncDirectory(dataDir);
  }

  function releaseLock({ retain = false } = {}) {
    if (!guard) return;
    try {
      assertClaim();
      clearChild();
      if (statOrAbsent(childFile)) refuse();
      if (!retain && workspaceMeta) cleanup(owner, workspaceMeta);
      removeExact(claim);
      claim = null;
      syncDirectory(dataDir);
    } catch {
      // Never delete an uncertain owner's file or release over a live child.
      // The next runner must inspect the dead PID, child group and handoff.
      return false;
    } finally {
      releaseGuard();
    }
    return true;
  }
  return {
    runId, acquireLock, releaseLock, createWorkspace, cleanupRecovered, markChild, clearChild,
    get abandonedRunId() { return abandonedRunId; }
  };
}
