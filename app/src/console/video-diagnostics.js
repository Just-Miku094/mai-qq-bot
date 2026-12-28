// Keep process counters and the persistent quota independent. Never serialize
// source objects, keys supplied by callers, or errors encountered while reading.
import { boundsMs } from '../core/latency-histogram.js';
import { videoStats } from '../video/metrics.js';
import { readVideoQuota } from '../video/tickets.js';

const aborted = ['recalled', 'sourceInvalid', 'cancelled', 'draining', 'deadline'];
const groups = {
  outcomes: ['ok', 'busy', 'denied', 'policyChanged', 'duplicate', 'cooldown', 'budget',
    'ticketUnavailable', 'tooLong', 'tooLarge', 'downloadTimeout', 'downloadFailed',
    'recognitionTimeout', 'unsupported', 'upstream', 'accounting', 'recognitionFailed', ...aborted, 'failed'],
  tickets: ['ok', 'duplicate', 'cooldown', 'budget', 'unavailable'],
  download: ['ok', 'tooLong', 'tooLarge', 'timeout', 'failed', 'interrupted'],
  recognition: ['ok', 'timeout', 'unsupported', 'upstream', 'accounting', 'failed', 'interrupted'],
  interruptions: ['entry', 'ticket', 'download', 'recognition']
};

function requireValid(test) {
  if (!test) throw new Error('Invalid video counters');
}

function count(row, key) {
  requireValid(Object.hasOwn(row, key));
  const n = row[key];
  requireValid(Number.isSafeInteger(n) && n >= 0);
  return n;
}

function counters(row, keys) {
  return Object.fromEntries(keys.map(key => [key, count(row, key)]));
}

function sum(row) {
  return Object.values(row).reduce((n, value) => n + value, 0);
}

function timing(row) {
  const n = count(row, 'count');
  const raw = row.buckets;
  requireValid(Array.isArray(raw) && raw.length === boundsMs.length + 1);
  const buckets = Array.from({ length: boundsMs.length + 1 }, (_, i) => count(raw, i));
  requireValid(sum(buckets) === n);
  let rank = Math.ceil(n * 0.95);
  let i = 0;
  while (i < boundsMs.length && rank > buckets[i]) rank -= buckets[i++];
  const overflow = i === boundsMs.length;
  const p95Ms = n && !overflow ? boundsMs[i] : null;
  requireValid(overflow === row.overflow && p95Ms === row.p95Ms);
  return { count: n, buckets, p95Ms, overflow };
}

function projectProcess(source) {
  const view = counters(source, ['entered', 'active', 'ended', 'usageUnknown']);
  for (const [group, fields] of Object.entries(groups)) view[group] = counters(source[group], fields);
  requireValid(view.entered === view.active + view.ended && view.ended === sum(view.outcomes));
  requireValid(view.usageUnknown <= view.entered && sum(view.interruptions) === sum(counters(view.outcomes, aborted)));
  const latencies = source.latency;
  view.latency = {};
  for (const stage of ['total', 'ticket', 'download', 'recognition']) {
    const item = timing(latencies[stage]);
    const expected = stage === 'total' ? view.ended : sum(view[stage === 'ticket' ? 'tickets' : stage]);
    requireValid(item.count <= view.entered && item.count === expected);
    view.latency[stage] = item;
  }
  return view;
}

function projectQuota(source) {
  if (source?.state === 'missing') return { state: 'missing' };
  requireValid(source?.state === 'ready');
  const used = count(source, 'used');
  const remaining = count(source, 'remaining');
  requireValid(used + remaining === 12);
  return { state: 'ready', used, remaining };
}

export function readVideoDiagnostics(dataDir, sources) {
  const view = { quota: { state: 'unknown' }, process: null };
  try {
    const read = sources ? sources.quota : readVideoQuota;
    view.quota = projectQuota(read({ dataDir }));
  } catch { /* Unknown is not a full allowance. */ }
  try {
    const read = sources ? sources.process : videoStats;
    view.process = projectProcess(read());
  } catch { /* A damaged counter never blocks diagnostics or quota. */ }
  return view;
}
