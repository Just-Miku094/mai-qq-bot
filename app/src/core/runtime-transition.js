// Synchronous checkpoints across history, config and the caller's SQLite
// transaction. A checkpoint is a lower bound, never authority to replay work.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DATA_DIR } from './paths.js';
import { holdHistoryWindow, readHistoryExclusions, snapshotHistoryExclusions } from './history-exclusions.js';

const target = path.join(DATA_DIR, '.runtime-transition.json');
const actions = new Set(['resume', 'resume-skip', 'activate', 'activate-skip']);
const stages = new Set(['prepared', 'history', 'config', 'committed']);
let recovery = null;
let active = null;
const identity = Symbol('marker identity');

function bind(record, stat) {
  Object.defineProperty(record, identity, { value: stat.dev + ':' + stat.ino });
  return record;
}

function fault() {
  const error = new Error('Runtime transition requires verification');
  error.code = 'RUNTIME_TRANSITION';
  return error;
}

function resumes(action) {
  return action === 'resume' || action === 'resume-skip';
}

function readMarker() {
  let fd;
  try {
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (!stat) return null;
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024) throw fault();
    fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const open = fs.fstatSync(fd);
    if (open.dev !== stat.dev || open.ino !== stat.ino || open.size !== stat.size) throw fault();
    const raw = fs.readFileSync(fd, 'utf8');
    const { version, id, action, stage, start, freshInstall } = JSON.parse(raw);
    const record = { version, id, action, stage, start };
    if (freshInstall === true) record.freshInstall = true;
    if (version !== 1 || typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)
      || !actions.has(action) || !stages.has(stage)
      || (!resumes(action) && stage === 'history')
      || !(start === null || (Number.isSafeInteger(start) && start > 0))
      || raw !== JSON.stringify(record) + '\n') throw fault();
    const final = fs.lstatSync(target);
    if (final.dev !== stat.dev || final.ino !== stat.ino) throw fault();
    return bind(record, open);
  } catch {
    throw fault();
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { throw fault(); }
    }
  }
}

function verify(record) {
  const current = readMarker();
  if (current?.[identity] !== record?.[identity] || JSON.stringify(current) !== JSON.stringify(record)) throw fault();
}

function flushDirectory() {
  if (process.platform === 'win32') return;
  const dir = fs.openSync(DATA_DIR, 'r');
  try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
}

function block(record) {
  recovery = record;
  holdHistoryWindow(DATA_DIR, record?.start ?? null);
}

function persist(previous, next) {
  const temp = target + '.' + randomUUID() + '.tmp';
  let created = false;
  try {
    const fd = fs.openSync(temp, 'wx', 0o600);
    created = true;
    try {
      fs.writeFileSync(fd, JSON.stringify(next) + '\n', 'utf8');
      fs.fsyncSync(fd);
      bind(next, fs.fstatSync(fd));
    } finally { fs.closeSync(fd); }
    verify(previous);
    fs.renameSync(temp, target);
    created = false;
    flushDirectory();
    verify(next);
  } catch {
    // A failed rename/fsync can be reported *after* the new file became
    // visible. Never infer that the prior checkpoint is still in place.
    try {
      const actual = readMarker();
      if (actual && actual[identity] === next[identity]) block(next);
      else if (actual || previous) block(previous ?? next);
    } catch { block(previous ?? next); }
    throw fault();
  } finally {
    if (created) {
      try { fs.unlinkSync(temp); } catch { /* never unlink a different path */ }
    }
  }
}

// The instance-lock lookup can read configuration before startup recovery.
// Only allow an absent file if its absence was confirmed before the first write.
export function pendingRuntimeConfig() {
  const record = recovery || readMarker();
  return record ? { allowAbsent: record.freshInstall === true
    && (record.stage === 'prepared' || record.stage === 'history') } : null;
}

export function getRuntimeRecovery() {
  return recovery ? { action: recovery.action, stage: recovery.stage } : null;
}

export function recoverRuntimeTransition() {
  if (active) throw fault();
  const record = readMarker();
  if (recovery) verify(recovery);
  block(record);
  if (record) readHistoryExclusions(DATA_DIR);
  return getRuntimeRecovery();
}

function openStart(state) {
  let start = null;
  for (const item of state?.intervals || []) {
    if (item.throughInclusiveMs === null && (start === null || item.afterExclusiveMs < start)) {
      start = item.afterExclusiveMs;
    }
  }
  return start;
}

export function beginRuntimeTransition(action, freshInstall = false) {
  if (active || !actions.has(action) || (recovery && action !== 'resume')) throw fault();
  verify(recovery);
  let history = snapshotHistoryExclusions(DATA_DIR);
  const start = openStart(history.state);
  let checkpoint = { version: 1, id: randomUUID(), action, stage: 'prepared', start };
  if (freshInstall === true) checkpoint.freshInstall = true;
  persist(recovery, checkpoint);
  const owner = checkpoint.id;
  active = owner;

  function check(stage) {
    if (active !== owner || checkpoint.stage !== stage || !history.current()) throw fault();
    verify(checkpoint);
  }

  function advance(stage) {
    const next = { ...checkpoint, stage };
    persist(checkpoint, next);
    checkpoint = next;
  }

  return {
    closeHistory() {
      if (!resumes(action)) throw fault();
      check('prepared');
      const changed = history.close(() => verify(checkpoint));
      if (changed) history = snapshotHistoryExclusions(DATA_DIR);
      advance('history');
      return changed;
    },
    installed() {
      check(resumes(action) ? 'history' : 'prepared');
      advance('config');
    },
    finish(verifyInstalled) {
      check('config');
      advance('committed');
      // A replacement during the last marker flush cannot be treated as a
      // completed release of the pause, even if the queue already committed.
      verifyInstalled?.();
      check('committed');
      try { fs.unlinkSync(target); } catch { throw fault(); }
      // An interrupted removal can at worst bring back a committed marker
      // on cold start. It cannot replay the already committed transaction.
      try { flushDirectory(); } catch { /* all three commits were confirmed */ }
      active = null;
      block(null);
    },
    fail() {
      if (active !== owner) return;
      active = null;
      // persist() may have confirmed a later checkpoint after an ambiguous
      // rename. Keep its identity rather than trusting a different file.
      if (recovery?.id !== owner) block(checkpoint);
    }
  };
}
