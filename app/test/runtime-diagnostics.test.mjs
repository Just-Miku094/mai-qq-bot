import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { createRouter } from '../src/console/router.js';
import { registerRuntimeDiagnostics, modelSources } from '../src/console/runtime-diagnostics.js';
import { createDatabaseMonitor } from '../src/console/database-monitor.js';
import { openDatabase } from '../src/core/sqlite.js';
import { readDatabaseHealth } from '../src/core/database-health.js';
import { mediaDiagnostics, mediaStage, withMediaBudget } from '../src/core/media-budget.js';
import { latencyHistogram, boundsMs } from '../src/core/latency-histogram.js';

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'runtime-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return dir;
}

test('P95 is a nearest-rank upper bound, including zero, ties, and the open tail', () => {
  const h = latencyHistogram();
  for (const bad of [null, -1, NaN, Infinity, 'secret']) h.add(bad);
  assert.equal(h.snapshot().p95Ms, null);
  assert.equal(h.snapshot().overflow, false);
  h.add(0);
  for (let i = 1; i < 19; i++) h.add(25);
  h.add(boundsMs.at(-1) + 1);
  assert.equal(h.snapshot().p95Ms, 25);
  h.add(25.01);
  assert.equal(h.snapshot().p95Ms, 50);
  h.add(boundsMs.at(-1) + 2);
  assert.equal(h.snapshot().p95Ms, null);
  assert.equal(h.snapshot().overflow, true);
  h.snapshot().buckets.fill(0);
  assert.equal(h.snapshot().buckets.reduce((n, v) => n + v), 22);
});

test('media phase counts match histogram totals including local failure, with no observations retained', async () => {
  await assert.rejects(withMediaBudget({ bytes: 1 }, () =>
    mediaStage('transcode', () => { throw new Error('private-fixture'); })));
  const view = mediaDiagnostics();
  assert.equal(view.stages.transcode.failed, 1);
  assert.ok(view.stages.transcode.p95Ms > 0);
  for (const item of Object.values(view.stages)) {
    assert.equal(item.buckets.length, view.boundsMs.length + 1);
    assert.equal(item.buckets.reduce((n, v) => n + v), item.count);
  }
  view.boundsMs.fill(-1);
  assert.ok(mediaDiagnostics().boundsMs[0] > 0);
  assert.ok(!JSON.stringify(view).includes('private-fixture'));
});

const api = { apiFormat: 'acp', acp: { model: 'gemini-4-neon' }, thinking: { chat: 'low', write: 'medium' } };

test('read-only model provenance distinguishes legacy, follow, fixed and invalid modes', () => {
  const view = writer => modelSources({ api, dailyMoments: { writer, enabled: false } });
  const initial = view(undefined);
  assert.deepEqual(initial.chat, { channel: 'acp', thinking: 'low', model: 'neon' });
  assert.deepEqual(initial.daily, { channel: 'acp', thinking: 'medium', model: 'neon', mode: 'auto', enabled: false });
  assert.equal(view({ mode: 'follow' }).daily.mode, 'follow');
  const fixed = { mode: 'fixed', model: 'gemini-helium', channel: 'acp', thinking: 'high' };
  assert.deepEqual(view(fixed).daily, { mode: 'fixed', model: 'helium', channel: 'acp', thinking: 'high', enabled: false });
  const wrong = view({ ...fixed, channel: 'private-provider' });
  assert.equal(wrong.daily.mode, 'invalid');
  assert.equal(wrong.daily.model, 'unknown');
  assert.deepEqual(view(undefined), initial);
});

test('runtime diagnostics require ordinary console authorization, GET only, never return arbitrary identifiers', async t => {
  const secret = 'not-for-export';
  const dataDir = tempDir(t);
  const json = (res, code, value) => { res.code = code; res.value = value; };
  const router = createRouter({ authorize: req => req.auth, json });
  let reads = 0;
  const cfg = { api: { model: secret, baseUrl: 'https' + '://' + secret, apiKey: secret },
    dailyMoments: { writer: { mode: 'fixed', channel: secret, model: secret } } };
  const baseline = structuredClone(cfg);
  registerRuntimeDiagnostics(router, {
    json, getConfig: () => { reads++; return cfg; }, dataDir, onebot: { connected: true, name: secret },
    getReconnectStats: () => ({ started: 8, running: true, pending: secret, stale: -1, duplicates: secret, trace: secret,
      partialFailed: 1, lastResult: 'partial_failed', succeededChats: 6, failedChats: 1,
      reasons: { uid_unresolved: 1, [secret]: 3, timeout: secret } })
  });
  const route = '/api/runtime-diagnostics';
  async function request(method, auth) {
    const res = {
      setHeader(k, v) { this[k] = v; }, writeHead(code) { this.code = code; }, end() {}
    };
    await router.handle({ url: route, method, auth }, res);
    return res;
  }
  assert.equal((await request('GET', false)).code, 401);
  assert.equal((await request('POST', true)).code, 405);
  assert.equal(reads, 0);
  writeFileSync(join(dataDir, 'database-health.json'), JSON.stringify({ items: [secret] }));
  const res = await request('GET', true);
  assert.equal(res.code, 200);
  assert.equal(res['cache-control'], 'no-store');
  assert.equal(reads, 1);
  assert.deepEqual(cfg, baseline);
  const { databases, reconnect, models } = res.value;
  assert.equal(databases.checked, 0);
  assert.equal(databases.stale, true);
  assert.equal(databases.items.length, 7);
  assert.equal(reconnect.connected, true);
  assert.equal(reconnect.started, 8);
  assert.equal(reconnect.duplicates, 0);
  assert.equal(reconnect.stale, 0);
  assert.equal(reconnect.partialFailed, 1);
  assert.equal(reconnect.lastResult, 'partial_failed');
  assert.equal(reconnect.succeededChats, 6);
  assert.equal(reconnect.failedChats, 1);
  assert.equal(reconnect.reasons.uid_unresolved, 1);
  assert.equal(reconnect.reasons.timeout, 0);
  assert.equal(Object.keys(reconnect.reasons).length, 7);
  assert.equal(models.chat.model, 'other');
  assert.ok(!JSON.stringify(res.value).includes(secret));
  assert.deepEqual(readdirSync(dataDir), ['database-health.json']);
});

test('monitor reads SQLite in a child and publishes only anonymous results after close', async t => {
  const dir = tempDir(t);
  const db = openDatabase(join(dir, 'messages.sqlite'));
  db.exec('CREATE TABLE example (value TEXT);');
  db.close();
  const monitor = createDatabaseMonitor(dir, { firstMs: 1 });
  await monitor.stopDatabaseMonitor();
  t.after(() => monitor.stopDatabaseMonitor());
  monitor.startDatabaseMonitor();
  monitor.startDatabaseMonitor();
  for (let n = 0; n < 250 && readDatabaseHealth(dir).stale; n++) await wait(20);
  const view = readDatabaseHealth(dir);
  assert.equal(view.ok, 1);
  assert.equal(view.checked, 1);
  assert.equal(view.items.length, 7);
  await monitor.stopDatabaseMonitor();
  assert.deepEqual(readdirSync(dir).sort(), ['database-health.json', 'messages.sqlite']);
});

test('monitor timeout and shutdown suppress late results and await reaping exactly once', async () => {
  for (const timeout of [true, false]) {
    let calls = 0, kills = 0, saved = 0;
    const child = new EventEmitter();
    child.kill = () => {
      kills++;
      setImmediate(() => {
        child.emit('message', { ok: 7 });
        child.emit('close', 0);
      });
    };
    const monitor = createDatabaseMonitor('', {
      firstMs: 0, timeoutMs: timeout ? 1 : 20000, launch: () => { calls++; return child; },
      read: () => ({ stale: true }), save: () => { saved++; }
    });
    monitor.startDatabaseMonitor();
    await wait(10);
    if (timeout) await wait(10);
    await Promise.all([monitor.stopDatabaseMonitor(), monitor.stopDatabaseMonitor()]);
    assert.deepEqual({ calls, kills, saved }, { calls: 1, kills: 1, saved: 0 });
  }
});
