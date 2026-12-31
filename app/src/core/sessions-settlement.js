import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DATA_DIR } from './config.js';
import { todayKey } from './util.js';
import { acquireInstanceLock } from './instance-lock.js';
import { archiveId, assertArchiveDirectory, decodeSession, isTerminal, MAX_ARCHIVE_BYTES,
  SESSIONS_DIR, syncArchiveDirectory, sameInode } from './sessions-archive-io.js';
import { tryArchiveLock, liveTerminals } from './sessions-archive-lock.js';
import { check, privateDir, reapTemps, replace, retire, snapshot, syncDir, same, statOf } from './sessions-durable.js';
import { applyUsage, checkDelta, checkStart, days, frontier } from './sessions-ledger.js';

const queue = path.join(DATA_DIR, '.usage-pending');
const receipt = id => path.join(queue, id + '.json');
const terminal = id => path.join(SESSIONS_DIR, id + '.json');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const encode = data => Buffer.from(JSON.stringify(data));
const warn = () => console.warn('[sessions] 用量待核对');
const exists = file => !!fs.lstatSync(file, { throwIfNoEntry: false });
let busy = false;

// Never yield between reading the old ledger, merging and publishing it.
// The application already holds this reentrant data lock. Standalone tools
// acquire it as well, including during recovery.
function serialized(work) {
  check(!busy);
  busy = true;
  let lock;
  try {
    privateDir(DATA_DIR);
    lock = acquireInstanceLock(DATA_DIR);
    return work();
  } finally {
    busy = false;
    lock?.release();
  }
}

export function isSettlementPending(id) {
  try {
    if (!archiveId(id) || liveTerminals.has(id)) return true;
    if (!fs.lstatSync(queue, { throwIfNoEntry: false })) return false;
    privateDir(queue);
    return !!fs.lstatSync(receipt(id), { throwIfNoEntry: false });
  } catch { return true; }
}

function verify(id, record) {
  const { checksum, ...intent } = JSON.parse(record.raw);
  check(intent.version === 1 && checksum === hash(encode([id, intent])));
  check(Object.keys(intent).length === 6 && typeof intent.after === 'string'
    && /^[a-f0-9]{64}$/u.test(intent.after)
    && (intent.before === null || (typeof intent.before === 'string' && /^[a-f0-9]{64}$/u.test(intent.before))));
  checkDelta(intent.delta, intent.key);
  checkStart(intent.start, intent.delta.dayKey);
  return intent;
}

function reconcile(id) {
  assertArchiveDirectory();
  check(!exists(terminal(id) + '.gz'));
  const record = snapshot(receipt(id), 4096);
  const intent = verify(id, record);
  const saved = snapshot(terminal(id), MAX_ARCHIVE_BYTES);
  const digest = saved && hash(saved.raw);
  if (digest === intent.before && digest !== intent.after) {
    // No terminal rename. Only retire if the exact old active file remains.
    check(saved && ['waiting', 'running'].includes(decodeSession(saved.raw, id).status));
    retire(receipt(id), record);
    return;
  }
  check(saved && digest === intent.after);
  validateSession(decodeSession(saved.raw, id), intent.delta);
  syncArchiveDirectory();
  applyUsage(intent.delta, 'chat', intent.key, intent.start);
  retire(receipt(id), record);
}

function validateSession(session, delta) {
  check(Number.isSafeInteger(session.endedAt) && session.endedAt > 0);
  check(isTerminal(session.status) && todayKey(session.endedAt) === delta.dayKey);
  for (const field of ['promptTokens', 'completionTokens', 'totalTokens', 'cachedTokens']) {
    check((Number(session.usage?.[field]) || 0) === delta[field]);
  }
  check((Number(session.webSearchCount) || 0) === delta.webSearchCount);
  check(delta.totalTokens > 0 || session.sent?.length > 0);
}

// Recovery is exclusively receipt-driven. Neither an old terminal nor a
// startup repair of an abandoned running session constitutes a new charge.
export function recoverSettlements() {
  try {
    serialized(() => {
      for (const dir of [DATA_DIR, queue, days]) {
        try { reapTemps(dir); } catch { warn(); }
      }
      if (!fs.lstatSync(queue, { throwIfNoEntry: false })) return;
      privateDir(queue);
      for (const name of fs.readdirSync(queue).sort()) {
        if (!name.endsWith('.json')) continue;
        const id = name.slice(0, -5);
        if (liveTerminals.has(id)) continue;
        const release = tryArchiveLock(id);
        if (!release) continue;
        try { reconcile(id); } catch { warn(); } finally { release(); }
      }
    });
  } catch { warn(); }
}

// Do not retain the live session object. Price and encode only once, before
// returning to any caller that can mutate nested messages, usage or sent.
export function terminalJob(session, delta) {
  const { id } = session;
  check(archiveId(id) && isTerminal(session.status));
  const raw = encode(session);
  check(raw.length <= MAX_ARCHIVE_BYTES);
  const key = delta ? randomUUID() : null;
  if (delta) {
    checkDelta(delta, key);
    validateSession(session, delta);
  }
  return {
    id, raw, delta: delta && Object.freeze({ ...delta }), key,
    stage: 'proof', receipt: {}, terminal: {}, ledger: {}, complete: false
  };
}

function bind(job, prior) {
  const { id, key, delta, raw } = job;
  let before = null;
  if (prior) {
    const active = decodeSession(prior.raw, id);
    check(['running', 'waiting'].includes(active.status));
    const finished = decodeSession(raw, id);
    check(active.startedAt === finished.startedAt && active.chatKey === finished.chatKey);
    before = hash(prior.raw);
  }
  if (delta) {
    const start = frontier(delta.dayKey);
    checkStart(start, delta.dayKey);
    job.ledger.first = start.absent === true;
    const intent = { version: 1, key, delta, start, before, after: hash(raw) };
    job.proof = encode({ ...intent, checksum: hash(encode([id, intent])) });
    check(job.proof.length <= 4096);
    job.start = start;
  }
  job.origin = { stat: prior?.stat, before };
}

function published(progress, saved, expected) {
  if (!saved || !progress.candidate || !sameInode(progress.candidate, saved.stat)) return false;
  check((!progress.published || same(progress.published, saved.stat)) && saved.raw.equals(expected));
  progress.renamed = true;
  return true;
}

function checkReceipt(job, record) {
  check(published(job.receipt, record, job.proof));
  check(verify(job.id, record).key === job.key);
  syncDir(queue);
  job.receipt.published = record.stat;
}

function writeReceipt(job, record, done) {
  const file = receipt(job.id);
  if (!record) {
    check(!job.receipt.renamed && !done);
    privateDir(queue, true);
    syncDir(DATA_DIR);
    replace(file, job.proof, null, undefined, job.receipt);
    record = snapshot(file, 4096);
  }
  checkReceipt(job, record);
  return record;
}

function advance(job) {
  const { id, delta, raw } = job;
  const dest = terminal(id);
  const dir = assertArchiveDirectory();
  if (job.directory) check(sameInode(job.directory, dir));
  else job.directory = dir;
  check(!exists(dest + '.gz'));
  const prior = snapshot(dest, MAX_ARCHIVE_BYTES);
  if (!job.origin) bind(job, prior);
  const done = published(job.terminal, prior, raw);
  if (!done) {
    check(!job.terminal.renamed && same(job.origin.stat, prior?.stat));
    check((prior && hash(prior.raw)) === job.origin.before);
  }
  let record = null;
  if (exists(queue)) {
    privateDir(queue);
    record = snapshot(receipt(id), 4096);
  }
  if (!delta) check(!record);
  else if (!record && job.retiring) {
    // A post-unlink sync can fail. Verify the original debit again, never
    // re-create either the receipt or the missing ledger.
    check(done && job.ledger.applied);
    applyUsage(delta, 'chat', job.key, job.start, job.ledger);
    syncDir(queue);
    return;
  } else {
    if (!job.receipt.published) job.stage = 'receipt';
    record = writeReceipt(job, record, done);
  }

  if (!job.terminal.published) job.stage = 'terminal';
  if (!done) {
    check(!exists(dest + '.gz'));
    replace(dest, raw, prior, dest + '.' + process.pid + '.tmp', job.terminal);
  } else {
    syncArchiveDirectory();
    job.terminal.published = prior.stat;
  }
  if (!delta) return;
  job.stage = job.ledger.applied ? 'cleanup' : 'ledger';
  check(same(job.terminal.published, statOf(dest)) && same(record.stat, statOf(receipt(id))));
  applyUsage(delta, 'chat', job.key, job.start, job.ledger);
  job.stage = 'cleanup';
  job.retiring = true;
  retire(receipt(id), record);
}

const transient = new Set(['EACCES', 'ENOSPC', 'EDQUOT', 'EIO', 'EBUSY', 'EAGAIN', 'EINTR', 'EMFILE', 'ENFILE']);
export function attemptTerminal(job) {
  if (job.complete) return true;
  job.retryable = false;
  if (liveTerminals.has(job.id) && liveTerminals.get(job.id) !== job) return false;
  const release = tryArchiveLock(job.id);
  if (!release) return false;
  try {
    serialized(() => advance(job));
    job.complete = true;
    return true;
  } catch (error) {
    // A lock/read failure before pinning the preimage is not a proven absence.
    job.retryable = !!job.origin && transient.has(error?.code);
    return false;
  } finally { release(); }
}

export function commitExternal(delta, feature) {
  serialized(() => applyUsage(delta, feature));
}
