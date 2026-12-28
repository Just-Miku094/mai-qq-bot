import { constants } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { archiveId } from '../core/sessions-archive-io.js';
import { boundsMs } from '../core/latency-histogram.js';
import { voicePreviewStats } from './routes/voice-preview.js';
import { fishRequestStats } from '../llm/fish-request.js';
import { voiceFlightStats } from '../tools/voice-flight.js';
import { llmRequestStats } from '../llm/llm-resilience.js';

const sources = { preview: voicePreviewStats, fish: fishRequestStats, voice: voiceFlightStats, llm: llmRequestStats };
const fields = {
  preview: ['active', 'ok', 'disconnected', 'shutdown', 'timeout', 'limited', 'failed'],
  fish: ['count', 'active', 'peak', 'dispatched', 'success', 'releaseErrors'],
  failures: ['cancelled', 'timeout', 'window', 'busy', 'backoff', 'database', 'upstream429',
    'http', 'oversized', 'empty', 'transport', 'invalid'],
  voice: ['started', 'joined', 'blocked', 'active', 'peakActive', 'dispatched', 'cancelled', 'recalled',
    'synthesisFailed', 'sent', 'sendFailed', 'textFallback', 'fallbackFailed', 'handedBack', 'followIncomplete'],
  llm: ['started', 'ok', 'failed', 'cancelled', 'deadline', 'attemptsExhausted', 'auth', 'limited', 'depleted',
    'temporary', 'deferred', 'blockedReplay', 'attempts', 'retry', 'replacement', 'fallback', 'parameter', 'resume', 'moderation']
};

function count(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid diagnostic count');
  return value;
}

function project(source, keys) {
  const result = {};
  for (const key of keys) {
    if (!Object.hasOwn(source, key)) throw new Error('Missing diagnostic count');
    result[key] = count(source[key]);
  }
  return result;
}

function fishProjection(source, result) {
  const { latency, boundsMs: incoming } = source;
  if (!Array.isArray(incoming) || incoming.length !== boundsMs.length ||
      boundsMs.some((n, i) => incoming[i] !== n) || !Array.isArray(latency?.buckets) ||
      latency.buckets.length !== boundsMs.length + 1) return null;
  const buckets = Array.from({ length: boundsMs.length + 1 }, (_, i) => count(latency.buckets[i]));
  if (buckets.reduce((a, b) => a + b) !== result.count) return null;
  let rank = Math.ceil(result.count * 0.95);
  let i = 0;
  while (rank > buckets[i]) rank -= buckets[i++];
  const overflow = i === boundsMs.length;
  const p95Ms = !result.count || overflow ? null : boundsMs[i];
  if (latency.p95Ms !== p95Ms || latency.overflow !== overflow) return null;
  result.failures = project(source.failures, fields.failures);
  result.boundsMs = boundsMs.slice();
  result.latency = { buckets, overflow, p95Ms };
  return result;
}

// Only enumerate the private receipt directory. Never open a receipt, session,
// or ledger. These are pending checks, not proof that a charge is outstanding.
async function pendingCount(root) {
  if (!root || await realpath(root) !== path.resolve(root)) return null;
  const name = path.join(root, '.usage-pending');
  let before;
  try { before = await lstat(name, { bigint: true }); }
  catch (err) { return err.code === 'ENOENT' ? 0 : null; }
  if (!before.isDirectory() || (process.getuid && (Number(before.uid) !== process.getuid() || (before.mode & 0o077n)))) return null;
  const same = st => before.dev === st.dev && before.ino === st.ino &&
    before.mtimeNs === st.mtimeNs && before.ctimeNs === st.ctimeNs;
  // Pin the directory on Linux. Fail closed on replacement, unexpected
  // entries or oversized queues instead of returning a partial count.
  let fd;
  try {
    let dir = name;
    if (process.platform === 'linux') {
      fd = await open(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
      if (!same(await fd.stat({ bigint: true }))) return null;
      dir = '/proc/self/fd/' + fd.fd;
    }
    let visited = 0, pending = 0;
    for await (const item of await opendir(dir)) {
      if (++visited > 1024 || !item.isFile()) return null;
      if (/^\.usage-[1-9]\d{0,8}-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.tmp$/.test(item.name)) continue;
      if (!item.name.endsWith('.json') || !archiveId(item.name.slice(0, -5))) return null;
      pending++;
    }
    return same(await lstat(name, { bigint: true })) ? pending : null;
  } finally { await fd?.close(); }
}

export function createCommunicationReader(root, readers = sources) {
  let checking;
  return async () => {
    // Concurrent refreshes share the I/O. No polling and no permanent cache.
    checking ??= pendingCount(root).catch(() => null).finally(() => { checking = null; });
    const result = { pendingSettlements: await checking };
    for (const key of Object.keys(sources)) {
      try {
        const source = readers[key]();
        const counters = project(source, fields[key]);
        result[key] = key === 'fish' ? fishProjection(source, counters) : counters;
      } catch {
        result[key] = null;
      }
    }
    return result;
  };
}
