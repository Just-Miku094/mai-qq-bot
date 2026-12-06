// Time ranges removed by the owner must not reappear through OneBot catch-up.
// An open range also suspends ingestion while the owner is using the account.
// Explicit resume closes it; the closed historical range remains excluded.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const FILE_NAME = 'history-exclusions.json';

export function oneBotEventTimeMs(event, now = Date.now()) {
  const n = Number(event?.time);
  if (!Number.isFinite(n) || n <= 0) return now;
  return Math.round(n >= 100_000_000_000 ? n : n * 1000);
}

function stateError(cause) {
  const error = new Error('History exclusion state is unavailable; ingestion remains blocked', { cause });
  error.code = 'HISTORY_EXCLUSION_STATE_ERROR';
  return error;
}

function validate(state) {
  if (!state || state.version !== 1 || !Array.isArray(state.intervals)) throw stateError();
  for (const interval of state.intervals) {
    const start = interval?.afterExclusiveMs;
    const end = interval?.throughInclusiveMs;
    if (!Number.isSafeInteger(start) || start <= 0
      || !(end === null || (Number.isSafeInteger(end) && end >= start))) {
      throw stateError();
    }
  }
  return state;
}

export function readHistoryExclusions(dataDir) {
  let raw;
  try {
    raw = fs.readFileSync(path.join(dataDir, FILE_NAME), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw stateError(error);
  }
  try {
    return validate(JSON.parse(raw));
  } catch (error) {
    if (error?.code === 'HISTORY_EXCLUSION_STATE_ERROR') throw error;
    throw stateError(error);
  }
}

export function isExcludedHistoryTime(state, timeMs) {
  if (!state) return false;
  validate(state);
  if (!Number.isSafeInteger(timeMs) || timeMs <= 0) throw stateError();
  return state.intervals.some(({ afterExclusiveMs, throughInclusiveMs }) =>
    timeMs > afterExclusiveMs && (throughInclusiveMs === null || timeMs <= throughInclusiveMs));
}

export function historyExcludesOneBotEvent(dataDir, event, now = Date.now()) {
  return isExcludedHistoryTime(readHistoryExclusions(dataDir), oneBotEventTimeMs(event, now));
}

// Quoted messages, merged-forward nodes and Qzone comments are historical
// sources, not live events. With an exclusion in place, an absent timestamp
// cannot establish that their text is safe to import.
export function historyAllowsSourceTime(dataDir, rawTime) {
  const state = readHistoryExclusions(dataDir);
  if (!state || !state.intervals.length) return true;
  const n = Number(rawTime);
  if (!Number.isFinite(n) || n <= 0) return false;
  return !isExcludedHistoryTime(state, oneBotEventTimeMs({ time: n }));
}

export function closeOpenHistoryExclusions(dataDir, now = Date.now()) {
  const state = readHistoryExclusions(dataDir);
  if (!state || !state.intervals.some((interval) => interval.throughInclusiveMs === null)) return false;
  if (!Number.isSafeInteger(now) || now <= 0) throw stateError();
  const next = {
    ...state,
    intervals: state.intervals.map((interval) => interval.throughInclusiveMs === null
      ? { ...interval, throughInclusiveMs: Math.max(interval.afterExclusiveMs, now) }
      : interval)
  };
  const target = path.join(dataDir, FILE_NAME);
  const temp = `${target}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  let fd;
  try {
    fd = fs.openSync(temp, 'wx', 0o600);
    fs.writeFileSync(fd, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temp, target);
    // Persist the rename on Linux. Opening a directory is unsupported on some
    // platforms; the file contents have already been flushed in that case.
    let dirFd;
    try {
      dirFd = fs.openSync(dataDir, 'r');
      fs.fsyncSync(dirFd);
    } catch { /* filesystem does not support directory fsync */ }
    finally { if (dirFd !== undefined) fs.closeSync(dirFd); }
    return true;
  } catch (error) {
    throw stateError(error);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(temp); } catch (error) { if (error?.code !== 'ENOENT') throw stateError(error); }
  }
}
