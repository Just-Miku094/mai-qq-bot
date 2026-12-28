import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRouter } from '../src/console/router.js';
import { registerRuntimeDiagnostics } from '../src/console/runtime-diagnostics.js';
import { createCommunicationReader } from '../src/console/communication-diagnostics.js';
import { requestFishAudio } from '../src/llm/fish-request.js';
import { boundsMs, latencyHistogram } from '../src/core/latency-histogram.js';
import { renderRuntimeDiagnostics, diagProjectCommunication } from '../ui/pages/runtime-diagnostics.js';

const marker = 'diagnostic-secret-sentinel';
const dirOf = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'diag-comm-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  return dir;
};
const getters = values => Object.fromEntries(['preview', 'voice', 'llm', 'fish'].map(k => [k, () => values[k]]));
const asPanel = communications => renderRuntimeDiagnostics({
  databases: {}, media: { limits: {} }, memory: {}, models: { daily: {} }, reconnect: {}, communications
});

test('authorized read and export accept only named finite counters, never raw keys or errors', async t => {
  const dataDir = dirOf(t);
  const base = await createCommunicationReader(dataDir)();
  for (const key of ['preview', 'voice', 'llm', 'fish']) assert.ok(base[key]);
  assert.deepEqual(diagProjectCommunication(base), base);
  assert.equal(base.pendingSettlements, 0);
  assert.match(asPanel(base), /P95 暂无样本/);
  const dirty = structuredClone(base);
  for (const row of [dirty, dirty.preview, dirty.fish, dirty.fish.failures, dirty.fish.latency, dirty.voice, dirty.llm]) {
    Object.assign(row, { headers: marker, [marker]: 50, message: marker, url: marker, stack: marker });
  }
  const communicationSources = getters(dirty);
  const json = (res, code, body) => { res.code = code; res.body = body; };
  const router = createRouter({ authorize: req => req.auth, json });
  registerRuntimeDiagnostics(router, {
    json, dataDir, getConfig: () => ({}), onebot: {}, getReconnectStats: () => ({}), communicationSources
  });
  async function fetchSnapshot() {
    const res = { setHeader(k, v) { this[k] = v; } };
    await router.handle({ url: '/api/runtime-diagnostics', method: 'GET', auth: true }, res);
    assert.equal(res.code, 200);
    assert.equal(res['cache-control'], 'no-store');
    assert.ok(!JSON.stringify(res.body).includes(marker));
    return res.body.communications;
  }
  assert.deepEqual(await fetchSnapshot(), base);
  assert.deepEqual(diagProjectCommunication(dirty), base);
  assert.ok(!asPanel(dirty).includes(marker));
  communicationSources.preview = () => { throw new Error(marker); };
  dirty.fish.failures.timeout = marker;
  dirty.llm.ok = -1;
  const partial = await fetchSnapshot();
  assert.deepEqual(partial, { pendingSettlements: 0, preview: null, voice: base.voice, llm: null, fish: null });
  assert.match(asPanel(partial), /暂不可用/);
  assert.deepEqual(fs.readdirSync(dataDir), []);
});

test('the panel keeps the previous API compatible, rejects corrupted counters, and never invents zero', async t => {
  const dir = dirOf(t);
  const view = await createCommunicationReader(dir)();
  for (const bad of [null, '0', marker, {}, [], -1, 0.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    for (const key of ['preview', 'fish', 'llm', 'voice']) {
      const raw = structuredClone(view);
      raw[key][Object.keys(raw[key])[0]] = bad;
      raw.pendingSettlements = bad;
      const display = diagProjectCommunication(raw);
      assert.equal(display.pendingSettlements, null);
      assert.equal(display[key], null);
      assert.equal((await createCommunicationReader(dir, getters(raw))())[key], null);
      assert.ok(!asPanel(raw).includes(marker));
    }
  }
  for (const old of [undefined, null, false, []]) {
    assert.equal(diagProjectCommunication(old), null);
    assert.doesNotMatch(asPanel(old), /runtime-export|comm-llm/);
  }
  assert.match(asPanel({}), /id="runtime-export" disabled/);
});

test('Fish P95 uses the same fixed buckets, sample count and overflow convention on both sides', async t => {
  const dir = dirOf(t);
  const view = await createCommunicationReader(dir)();
  for (const values of [[0], ...boundsMs.map(x => [x]), [...Array(19).fill(100), 61000], [61001]]) {
    const h = latencyHistogram();
    values.forEach(ms => h.add(ms));
    Object.assign(view.fish, { count: values.length, latency: h.snapshot() });
    const result = await createCommunicationReader(dir, getters(view))();
    assert.deepEqual(result, view);
    assert.deepEqual(diagProjectCommunication(result), result);
    if (values.length === 20) assert.match(asPanel(result), /P95 <b>≤ 100 ms/);
    if (values[0] > 60000) assert.match(asPanel(result), /P95 <b>&gt; 60 秒/);
  }
  for (const damage of [
    f => f.boundsMs.reverse(), f => f.boundsMs.push(56), f => f.latency.buckets.pop(),
    f => { f.latency.buckets[0] = marker; }, f => f.latency.buckets.fill(0),
    f => { f.latency.p95Ms = 10; }, f => { f.latency.overflow = false; },
    f => { f.failures.http = -2; }, f => { delete f.failures.timeout; }
  ]) {
    const dirty = structuredClone(view);
    damage(dirty.fish);
    assert.equal((await createCommunicationReader(dir, getters(dirty))()).fish, null);
    assert.equal(diagProjectCommunication(dirty).fish, null);
  }
});

test('actual Fish adapter with mock transport keeps upstream 429, backoff and client cancellation separate', async t => {
  const dir = dirOf(t);
  const read = createCommunicationReader(dir);
  const before = (await read()).fish;
  let sent = 0;
  const request = signal => requestFishAudio({
    dataDir: dir, url: '/' + marker, key: marker, payload: { text: marker }, signal,
    fetchFn: () => {
      sent++;
      return new Response(marker, { status: 429, headers: { 'Retry-After': '120', 'X-Sentinel': marker } });
    }
  });
  await assert.rejects(request(), { fishReason: 'upstream429' });
  await assert.rejects(request(), { fishReason: 'backoff' });
  await assert.rejects(request(AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(sent, 1);
  const result = await read();
  assert.ok(!JSON.stringify(result).includes(marker));
  const { fish } = result;
  assert.equal(fish.count - before.count, 3);
  assert.equal(fish.dispatched - before.dispatched, 1);
  for (const key of ['upstream429', 'backoff', 'cancelled']) {
    assert.equal(fish.failures[key] - before.failures[key], 1);
  }
  assert.deepEqual(diagProjectCommunication(result), result);
});

test('read only outstanding receipt names, never create, resolve or expose a receipt', async t => {
  const dir = dirOf(t);
  const queue = path.join(dir, '.usage-pending');
  const read = createCommunicationReader(dir);
  assert.equal((await read()).pendingSettlements, 0);
  assert.deepEqual(fs.readdirSync(dir), []);
  fs.mkdirSync(queue, { mode: 0o700 });
  const file = path.join(queue, marker + '.json');
  const tmp = path.join(queue, '.usage-1-' + ['ab'.repeat(4), 'abab', 'abab', 'abab', 'ab'.repeat(6)].join('-') + '.tmp');
  fs.writeFileSync(file, marker, { mode: 0o600 });
  fs.writeFileSync(tmp, marker);
  const results = await Promise.all(Array.from({ length: 12 }, read));
  for (const result of results) {
    assert.equal(result.pendingSettlements, 1);
    assert.ok(!JSON.stringify(result).includes(marker));
    assert.match(asPanel(result), /日账待结算 1/);
  }
  assert.equal(fs.readFileSync(file, 'utf8'), marker);
  fs.unlinkSync(file);
  assert.equal((await read()).pendingSettlements, 0);
  fs.writeFileSync(path.join(queue, 'bad.id.json'), marker);
  assert.equal((await read()).pendingSettlements, null);
  assert.ok((await read()).llm);
});

test('links and ineligible queues never become counts', { skip: process.platform === 'win32' }, async t => {
  const dir = dirOf(t);
  const queue = path.join(dir, '.usage-pending');
  const outside = dirOf(t);
  const read = createCommunicationReader(dir);
  const secret = path.join(outside, marker + '.json');
  fs.writeFileSync(secret, marker);
  fs.symlinkSync(outside, queue);
  assert.equal((await read()).pendingSettlements, null);
  fs.unlinkSync(queue);
  fs.mkdirSync(queue, { mode: 0o700 });
  fs.symlinkSync(secret, path.join(queue, 'session.json'));
  assert.equal((await read()).pendingSettlements, null);
  fs.unlinkSync(path.join(queue, 'session.json'));
  fs.chmodSync(queue, 0o755);
  assert.equal((await read()).pendingSettlements, null);
  fs.chmodSync(queue, 0o700);
  for (let i = 0; i < 1025; i++) fs.writeFileSync(path.join(queue, 's' + i + '.json'), '');
  assert.equal((await read()).pendingSettlements, null);
  assert.equal(fs.readFileSync(secret, 'utf8'), marker);
});
