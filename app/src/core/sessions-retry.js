// Process-local ownership is shared by sibling registries. Only the owning
// registry registers a drain promise. Never store an extra copy of a session.
import { attemptTerminal } from './sessions-settlement.js';
import { liveTerminals } from './sessions-archive-lock.js';
import { appendIndex, fileMeta } from './sessions-index.js';
import { summary } from './sessions-summary.js';

export const retryLimits = Object.freeze({ tasks: 32, bytes: 16 * 1024 ** 2, ageMs: 5000, attempts: 2 });
const delays = [250, 1000];
const jobs = new Map();
const stops = new WeakMap();
const counters = {
  failedSessions: 0, retryAttempts: 0, restoredSessions: 0, handedOff: 0, memoryOnly: 0,
  uncertain: 0, chargedPendingCleanup: 0, capacity: 0, exhausted: 0, shutdownUnfinished: 0,
  expired: 0, peakTasks: 0, peakBytes: 0
};
const phases = { proof: 0, receipt: 0, terminal: 0, ledger: 0, cleanup: 0 };
let bytes = 0;
let lastWarning = -Infinity;
const bump = (c, k) => { c[k] = Math.min(Number.MAX_SAFE_INTEGER, c[k] + 1); };

// Fixed counter names only. Session failures and per-attempt failures have
// separate denominators. The existing pendingSettlements counts disk entries.
export function settlementStats() {
  return { ...counters, active: jobs.size, bytes, failedAttempts: { ...phases } };
}

function failure(job, first) {
  if (first) bump(counters, 'failedSessions');
  bump(phases, job?.stage ?? 'proof');
  const now = performance.now();
  if (now - lastWarning >= 30000) {
    lastWarning = now;
    try { console.warn('[sessions] 结束记录待核对，详见运行诊断'); } catch { /* diagnostic only */ }
  }
}

function unresolved(job, reason) {
  if (reason) bump(counters, reason);
  if (!job || !job.retryable) bump(counters, 'uncertain');
  else if (job.ledger.applied) bump(counters, 'chargedPendingCleanup');
  else if (job.terminal.published && job.receipt.published) bump(counters, 'handedOff');
  else if (!job.terminal.renamed) bump(counters, 'memoryOnly');
  else bump(counters, 'uncertain');
}

function refresh(registry, job) {
  // Rebuild only from the verified immutable bytes. A cache failure cannot
  // send control back into the ledger commit.
  try {
    const row = summary(JSON.parse(job.raw));
    const i = registry.index.findIndex(r => r.id === job.id);
    if (i >= 0) registry.index[i] = row;
    else registry.index.unshift(row);
    registry._statsCache = null;
    appendIndex(registry, row, fileMeta(job.id));
  } catch { /* reread on next boot */ }
}

export function beginSettlementDrain(registry, until) {
  const prior = stops.get(registry) ?? Infinity;
  stops.set(registry, Math.min(prior, until));
}

export function endSettlementDrain(registry) {
  stops.set(registry, -Infinity);
  for (const task of jobs.values()) {
    if (task.registry === registry) task.cancel();
  }
}

// Registration, release, and every individual attempt are synchronous.
// No instance or archive lock is held by a timer between attempts.
export function deferTerminal(registry, writes, job) {
  failure(job, true);
  if (!job?.retryable || !registry || liveTerminals.has(job.id)) return unresolved(job);
  const cost = job.raw.byteLength + (job.proof?.byteLength ?? 0);
  if (performance.now() >= (stops.get(registry) ?? Infinity)) return unresolved(job, 'shutdownUnfinished');
  if (jobs.size >= retryLimits.tasks || bytes + cost > retryLimits.bytes) return unresolved(job, 'capacity');

  const started = performance.now();
  const { promise, resolve } = Promise.withResolvers();
  let timer, index = 0;
  const task = { registry, cancel: () => finish(false, 'shutdownUnfinished') };
  liveTerminals.set(job.id, job);
  jobs.set(job.id, task);
  writes.add(promise);
  bytes += cost;
  counters.peakTasks = Math.max(counters.peakTasks, jobs.size);
  counters.peakBytes = Math.max(counters.peakBytes, bytes);

  function finish(ok, reason) {
    if (jobs.get(job.id) !== task) return;
    clearTimeout(timer);
    jobs.delete(job.id);
    liveTerminals.delete(job.id);
    bytes -= cost;
    if (ok) bump(counters, 'restoredSessions');
    else unresolved(job, reason);
    writes.delete(promise);
    resolve();
  }
  function run() {
    if (jobs.get(job.id) !== task) return;
    const now = performance.now();
    if (now >= (stops.get(registry) ?? Infinity)) return finish(false, 'shutdownUnfinished');
    if (now - started >= retryLimits.ageMs) return finish(false, 'expired');
    bump(counters, 'retryAttempts');
    const saved = !!job.terminal.published;
    const ok = attemptTerminal(job);
    if (!saved && job.terminal.published) refresh(registry, job);
    if (ok) return finish(true);
    failure(job, false);
    if (!job.retryable) return finish(false);
    schedule();
  }
  function schedule() {
    if (index >= retryLimits.attempts) return finish(false, 'exhausted');
    const delay = delays[index++];
    const now = performance.now();
    if (now + delay >= (stops.get(registry) ?? Infinity)) return finish(false, 'shutdownUnfinished');
    if (now + delay - started >= retryLimits.ageMs) return finish(false, 'expired');
    try { timer = setTimeout(run, delay); }
    catch { finish(false, 'exhausted'); }
  }
  schedule();
}
