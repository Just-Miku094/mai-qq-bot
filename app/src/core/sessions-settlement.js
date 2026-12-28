import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DATA_DIR } from './config.js';
import { todayKey } from './util.js';
import { acquireInstanceLock } from './instance-lock.js';
import { archiveId, assertArchiveDirectory, decodeSession, isTerminal, MAX_ARCHIVE_BYTES,
  SESSIONS_DIR, syncArchiveDirectory } from './sessions-archive-io.js';
import { tryArchiveLock } from './sessions-archive-lock.js';
import { check, privateDir, reapTemps, replace, retire, snapshot, syncDir } from './sessions-durable.js';
import { applyUsage, checkDelta, days, frontier } from './sessions-ledger.js';

const queue = path.join(DATA_DIR, '.usage-pending');
const receipt = id => path.join(queue, id + '.json');
const terminal = id => path.join(SESSIONS_DIR, id + '.json');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const encode = data => Buffer.from(JSON.stringify(data));
const warn = () => console.warn('[sessions] 用量待核对，保留凭据与归档');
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
    if (!archiveId(id)) return true;
    if (!fs.lstatSync(queue, { throwIfNoEntry: false })) return false;
    privateDir(queue);
    return !!fs.lstatSync(receipt(id), { throwIfNoEntry: false });
  } catch { return true; }
}

function verify(id, record) {
  const { checksum, ...intent } = JSON.parse(record.raw);
  check(intent.version === 1 && checksum === hash(encode([id, intent])));
  checkDelta(intent.delta, intent.key);
  return intent;
}

function reconcile(id) {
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
  const session = decodeSession(saved.raw, id);
  check(isTerminal(session.status) && todayKey(session.endedAt) === intent.delta.dayKey);
  for (const field of ['promptTokens', 'completionTokens', 'totalTokens', 'cachedTokens']) {
    check((Number(session.usage?.[field]) || 0) === intent.delta[field]);
  }
  check((Number(session.webSearchCount) || 0) === intent.delta.webSearchCount);
  check(intent.delta.totalTokens > 0 || session.sent?.length > 0);
  syncArchiveDirectory();
  applyUsage(intent.delta, 'chat', intent.key, intent.start);
  retire(receipt(id), record);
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
        const release = tryArchiveLock(id);
        if (!release) continue;
        try { reconcile(id); } catch { warn(); } finally { release(); }
      }
    });
  } catch { warn(); }
}

export function commitTerminal(session, delta) {
  const { id } = session;
  const release = tryArchiveLock(id);
  check(release);
  try {
    return serialized(() => {
      assertArchiveDirectory();
      check(!isSettlementPending(id));
      const dest = terminal(id);
      const prior = snapshot(dest, MAX_ARCHIVE_BYTES);
      if (prior) check(['running', 'waiting'].includes(decodeSession(prior.raw, id).status));
      const raw = encode(session);
      const tmp = dest + '.' + process.pid + '.tmp';
      if (!delta) { replace(dest, raw, prior, tmp); return true; }
      check(isTerminal(session.status));
      const key = randomUUID();
      checkDelta(delta, key);
      privateDir(queue, true);
      syncDir(DATA_DIR);
      const intent = { version: 1, key, delta, start: frontier(delta.dayKey), before: prior && hash(prior.raw), after: hash(raw) };
      const file = receipt(id);
      replace(file, encode({ ...intent, checksum: hash(encode([id, intent])) }), null);
      const record = snapshot(file, 4096);
      check(verify(id, record).key === key);
      replace(dest, raw, prior, tmp);
      try {
        applyUsage(delta, 'chat', key, intent.start);
        retire(file, record);
      } catch { warn(); }
      return true;
    });
  } finally { release(); }
}

export function commitExternal(delta, feature) {
  serialized(() => applyUsage(delta, feature));
}
