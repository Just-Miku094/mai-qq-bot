import { formHeaders } from './helpers/config-form.mjs';
import assert from 'node:assert/strict';
import { EventEmitter, getEventListeners, once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { after, test } from 'node:test';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preview-test-'));
process.env.QQ_AGENT_DATA_DIR = dir;
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const { createVoicePreview, voicePreviewStats } = await import('../src/console/routes/voice-preview.js');

const { setRuntimeConfig, DEFAULT_CONFIG } = await import('../src/core/config.js');
const { deviceGuard } = await import('../src/console/config/device-guard.js');

function fixture(deps = {}) {
  const req = new EventEmitter();
  const res = Object.assign(new EventEmitter(), { setHeader(k, v) { this[k] = v; } });
  const stop = new AbortController();
  const writes = [];
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.tts = { ...cfg.tts, enabled: true, timeoutMs: 6000 };
  setRuntimeConfig(cfg);
  const guard = deviceGuard({}, {});
  req.headers = {};
  guard.header({ setHeader(k,v) { req.headers[k.toLowerCase()] = v; } }, cfg);
  const handler = createVoicePreview({
    stopSignal: stop.signal, guard, getConfig: () => cfg,
    readBody: async () => ({}), json: (_, status, data) => writes.push({ status, data }),
    synthesize: () => assert.fail('unexpected dispatch'), ...deps
  });
  return { req, res, stop, writes, handler, run: () => handler(req, res), clean() {
    assert.equal(getEventListeners(stop.signal, 'abort').length, 0);
    assert.equal(req.listenerCount('aborted') + res.listenerCount('close'), 0);
    assert.equal(voicePreviewStats().active, 0);
  } };
}

test('preview accepts a completed POST, preserves length limits and suppresses unsafe metadata', async () => {
  let args;
  const f = fixture({
    readBody: () => ({ text: 't'.repeat(100), emotion: 'e'.repeat(40) }),
    synthesize: (a) => { args = a; return { format: 'PRIVATE', buffer: Buffer.from('a') }; }
  });
  const task = f.run();
  f.req.emit('close');
  await task;
  assert.equal(args.text.length, 80);
  assert.equal(args.emotion.length, 32);
  assert.equal(args.signal.aborted, false);
  assert.deepEqual(f.writes, [{ status: 200, data: { ok: true, format: 'mp3', audio: 'YQ==' } }]);
  f.clean();
});

test('preview disconnect or shutdown while reading never dispatches, even on late body', async () => {
  for (const how of ['upload', 'response', 'shutdown', 'already']) {
    let count = 0;
    const gate = Promise.withResolvers();
    const f = fixture({ readBody: () => gate.promise, synthesize: () => count++ });
    if (how === 'already') f.stop.abort();
    const task = f.run();
    if (how === 'upload') f.req.emit('aborted');
    if (how === 'response') f.res.emit('close');
    if (how === 'shutdown') f.stop.abort();
    await task;
    gate.resolve({});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(count, 0);
    assert.deepEqual(f.writes.map(w => w.status), f.stop.signal.aborted ? [503] : []);
    f.clean();
  }
});

test('one preview deadline covers upload and non-cooperating upstream, including late rejection', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10000 });
  for (const how of ['timeout', 'stop', 'close']) {
    const gate = Promise.withResolvers();
    let request;
    const f = fixture({ synthesize: a => { request = a; return gate.promise; } });
    const start = Date.now();
    const task = f.run();
    t.mock.timers.tick(4000);
    await Promise.resolve();
    assert.equal(request.deadlineAt, start + 6000);
    if (how === 'timeout') t.mock.timers.tick(2000);
    if (how === 'stop') f.stop.abort();
    if (how === 'close') f.res.emit('close');
    await task;
    assert.equal(request.signal.aborted, true);
    gate.reject(new Error('PRIVATE'));
    assert.deepEqual(f.writes.map(w => w.status), how === 'close' ? [] : [how === 'stop' ? 503 : 504]);
    f.clean();
  }
});

test('preview errors are fixed responses, with no raw upstream or user fields', async () => {
  for (const code of ['FISH_LIMIT', 'FISH_TRANSPORT', 'FISH_HTTP']) {
    const f = fixture({ synthesize: () => { throw Object.assign(new Error('PRIVATE'), { code, retryAfterMs: 1250 }); } });
    await f.run();
    assert.equal(f.writes[0].status, code === 'FISH_LIMIT' ? 429 : 400);
    if (code === 'FISH_LIMIT') assert.equal(f.res['Retry-After'], '2');
    assert.doesNotMatch(JSON.stringify([f.writes, voicePreviewStats()]), /PRIVATE/);
    f.clean();
  }
});

test('loopback disconnect AFTER upload aborts exactly one pending preview', { timeout: 4000 }, async () => {
  const start = Promise.withResolvers();
  const end = Promise.withResolvers();
  let calls = 0;
  const f = fixture({
    readBody: async req => { req.resume(); await once(req, 'end'); return {}; },
    synthesize: ({ signal }) => {
      calls++;
      start.resolve(signal);
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    }
  });
  const server = http.createServer((req, res) => f.handler(req, res).then(end.resolve, end.reject));
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const client = http.request({ host: '127.0.0.1', port: server.address().port, method: 'POST', headers: f.req.headers });
    client.on('error', () => {});
    client.end('{}');
    const signal = await start.promise;
    assert.equal(signal.aborted, false);
    client.destroy();
    await end.promise;
    assert.equal(signal.aborted, true);
    assert.equal(calls, 1);
    assert.equal(f.writes.length, 0);
    f.clean();
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('application drain stops an in-flight Fish preview without invoking QQ or starting background services', { timeout: 8000 }, async t => {
  const { createApp } = await import('../src/console/app.js');
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.server = { ...cfg.server, token: 'preview-local', host: '127.0.0.1', singleInstanceLock: false };
  cfg.tts = { ...cfg.tts, enabled: true, provider: 'fish', apiKey: 'fixture', timeoutMs: 30000 };
  setRuntimeConfig(cfg);
  const app = createApp({ log() {} });
  const gate = Promise.withResolvers();
  try {
    app.server.listen(0, '127.0.0.1');
    await once(app.server, 'listening');
    const headers = await formHeaders(app.server.address().port, 'preview-local');
    const outbound = t.mock.method(globalThis, 'fetch', async (_url, { signal }) => {
      gate.resolve(signal);
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    });
    const response = new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: app.server.address().port, path: '/api/tts/test',
        method: 'POST', headers: { ...headers, 'content-type': 'application/json', 'x-console-token': 'preview-local' } },
      res => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject);
      req.end('{}');
    });
    const signal = await Promise.race([gate.promise, response.then(status => { throw new Error('unexpected ' + status); })]);
    await app.stop();
    assert.equal(signal.aborted, true);
    assert.equal(await response, 503);
    assert.equal(outbound.mock.callCount(), 1);
    assert.equal(voicePreviewStats().active, 0);
  } finally {
    await app.stop();
  }
});
