import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRouter } from '../src/console/router.js';
import { registerRuntimeDiagnostics } from '../src/console/runtime-diagnostics.js';
import { readVideoDiagnostics } from '../src/console/video-diagnostics.js';
import { latencyHistogram, boundsMs } from '../src/core/latency-histogram.js';
import { createVideoTickets } from '../src/video/tickets.js';
import { videoStats } from '../src/video/metrics.js';
import { diagProjectVideo, renderRuntimeDiagnostics } from '../ui/pages/runtime-diagnostics.js';

const canary = 'PRIVATE_SENTINEL_115';
const marker = 'https://example.invalid/' + canary + '/BV1Synthetic0?session=group:123';
const ready = { state: 'ready', used: 3, remaining: 9 };
const unknown = { state: 'unknown' };
const clean = () => ({ quota: ready, process: videoStats() });
const server = v => readVideoDiagnostics(null, { quota: () => v.quota, process: () => v.process });
const screen = video => renderRuntimeDiagnostics({
  video, databases: { items: [] }, memory: {}, media: { limits: {} }, reconnect: {}, models: { daily: {} }
});
const verify = (dirty, expected) => {
  assert.deepEqual(server(dirty), expected);
  assert.deepEqual(diagProjectVideo(dirty), expected);
  assert.ok(!JSON.stringify(server(dirty)).includes(canary));
  assert.ok(!screen(dirty).includes(canary));
};
function temp(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'runtime-video-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  return dataDir;
}

test('quota is local, optional and does not acquire a reservation on refresh', t => {
  const dataDir = temp(t);
  const empty = { quota: { state: 'missing' }, process: videoStats() };
  for (let i=0; i<40; i++) assert.deepEqual(readVideoDiagnostics(dataDir), empty);
  assert.deepEqual(readdirSync(dataDir), []);
  const ledger = createVideoTickets({ dataDir });
  try {
    for (let n=1; n<=3; n++) assert.equal(ledger.reserve({ chatKey: 'group:' + n, mid: '5' }), 'ok');
    for (let i=0; i<40; i++) assert.deepEqual(readVideoDiagnostics(dataDir), clean());
    assert.equal(ledger.reserve({ chatKey: 'group:1', mid: '5' }), 'duplicate');
  } finally { ledger.close(); }
});

test('GET alone can read video counters, route preserves no-store, authorization and independent fallback', async t => {
  const dataDir = temp(t);
  const json = (res, code, data) => { res.code = code; res.data = data; };
  const router = createRouter({ authorize: req => req.auth, json });
  const calls = [];
  const videoSources = {
    quota: () => { calls.push('quota'); return { ...ready, marker }; },
    process: () => { calls.push('process'); return { ...videoStats(), marker }; }
  };
  registerRuntimeDiagnostics(router, {
    json, dataDir, getConfig: () => ({}), onebot: {}, getReconnectStats: () => ({}), videoSources
  });
  async function request(method = 'GET', auth = true) {
    const res = { setHeader(k, v) { this[k] = v; }, writeHead(code) { this.code = code; }, end() {} };
    await router.handle({ method, auth, url: '/api/runtime-diagnostics' }, res);
    assert.ok(!JSON.stringify(res).includes(canary));
    return res;
  }
  assert.equal((await request('GET', false)).code, 401);
  assert.equal((await request('POST')).code, 405);
  assert.deepEqual(calls, []);
  const res = await request();
  assert.equal(res.code, 200);
  assert.equal(res['cache-control'], 'no-store');
  assert.deepEqual(res.data.video, clean());
  assert.deepEqual(calls, ['quota', 'process']);
  const fail = () => { throw new Error(marker); };
  videoSources.process = fail;
  assert.deepEqual((await request()).data.video, { quota: ready, process: null });
  videoSources.quota = fail;
  const result = await request();
  assert.deepEqual(result.data.video, { quota: unknown, process: null });
  assert.equal(result.data.communications.pendingSettlements, 0);
  assert.equal(result.data.databases.items.length, 7);
  assert.deepEqual(readdirSync(dataDir), []);
});

test('unexpected keys and malformed numbers cannot escape either independent projection', () => {
  const dirty = structuredClone(clean());
  for (const row of [dirty, dirty.quota, dirty.process, ...Object.values(dirty.process),
    ...Object.values(dirty.process.latency)]) {
    if (typeof row === 'object') Object.assign(row, { raw: marker, [canary]: marker, toJSON: () => marker });
  }
  verify(dirty, clean());
  for (const quota of [{state:'missing',used:12,remaining:0}, {state:marker}, { ...ready, remaining: 1 },
    { ...ready, used: -1, remaining: 13 }, { ...ready, used: '3' }, null]) {
    verify({ quota, process: videoStats() },
      { quota: quota?.state === 'missing' ? { state: 'missing' } : unknown, process: videoStats() });
  }
  for (const n of [-1, 0.5, Infinity, NaN, 2**53, null, marker, true]) {
    for (const item of ['entered', 'active', 'ended', 'usageUnknown', 'tickets', 'outcomes', 'interruptions',
      'download', 'recognition', 'latency']) {
      const raw = clean();
      if (item === 'latency') raw.process.latency.download.buckets[3] = n;
      else if (typeof raw.process[item] === 'object') raw.process[item][Object.keys(raw.process[item])[0]] = n;
      else raw.process[item] = n;
      verify(raw, { quota: ready, process: null });
    }
  }
  for (const mutate of [p => p.entered++, p => p.outcomes.ok++, p => p.tickets.duplicate++,
    p => p.interruptions.entry++, p => p.latency.total.buckets.pop(),
    p => { p.latency.ticket.p95Ms = marker; }, p => { p.latency.total.overflow = true; }]) {
    const raw = clean();
    mutate(raw.process);
    verify(raw, { quota: ready, process: null });
  }
});

test('stage samples, overflow and nearest rank match between runtime and page', () => {
  for (const values of [[], ...boundsMs.map(n => [n]), [60001], [...Array(19).fill(25), 60001]]) {
    const raw = clean();
    const p = raw.process;
    const h = latencyHistogram();
    for (const n of values) h.add(n);
    p.entered = p.ended = p.outcomes.ok = p.tickets.ok = p.download.ok = p.recognition.ok = values.length;
    for (const key of Object.keys(p.latency)) p.latency[key] = { count: values.length, ...h.snapshot() };
    verify(raw, raw);
  }
});
