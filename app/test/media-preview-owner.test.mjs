import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { Readable } from 'node:stream';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-preview-'));
process.env.QQ_AGENT_DATA_DIR = dir;
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const { getConfig, setRuntimeConfig, readConfigSnapshot, DEFAULT_CONFIG } = await import('../src/core/config.js');
const { normalizeModelReplacement } = await import('../src/core/model-replacement-config.js');
const { deviceGuard } = await import('../src/console/config/device-guard.js');
const { registerMediaSettingsRoutes } = await import('../src/console/routes/media-settings.js');

const { IMAGEGEN_SERVICES } = await import('../src/llm/image-gen-presets.js');

function fixture(t, channel, fish = false, poll = false) {
  const voice = channel === 'tts';
  const baseUrl = poll ? IMAGEGEN_SERVICES.find(s => s.shape === 'modelscope').baseUrl : 'https://first.invalid/v1';
  const fallbackUrl = 'https://second.invalid/v1';
  const apiKey = randomUUID(), secondKey = randomUUID();
  const c = structuredClone(DEFAULT_CONFIG);
  c.providers = [{ id: 'backup', baseURL: fallbackUrl, models: ['m2'] }];
  c.providerKeys = { backup: secondKey };
  c.api = { ...c.api, provider: '', model: 'm0', baseUrl, apiKey };
  c.tts = { ...c.tts, enabled: true, provider: fish ? 'fish' : 'openai', model: 'm1',
    apiKey, apiKeyService: fish ? 'fish' : 'custom', baseUrl, voice: 'sample',
    voiceSlots: { [JSON.stringify([fallbackUrl, 'm2'])]: 'sample' } };
  c.imageGen = { ...c.imageGen, enabled: true, baseUrl: '', model: 'm1', apiKey: '' };
  c.modelReplacement = normalizeModelReplacement({ [channel]: {
    enabled: true, entries: [{ source: 'catalog', providerId: 'backup', model: 'm2' }]
  } });
  setRuntimeConfig(c);
  const stop = new AbortController();
  const routes = new Map();
  const router = { add(method, name, fn) { routes.set(name, fn); } };
  const deps = { json: (_, status, body) => ({ status, code: body.code || '' }),
    readBody: req => req.body, getConfig, keyEndpointAllowed: () => true, stopSignal: stop.signal };
  registerMediaSettingsRoutes(router, deps);
  const guard = deviceGuard(router, deps);
  function open() {
    const snap = readConfigSnapshot();
    const headers = {};
    guard.header({ setHeader(k, v) { headers[k] = v; } }, snap.config);
    const revision = headers['X-Config-Revision'];
    assert.ok(revision);
    return { config: snap.config, revision, capabilities: headers['X-Config-Device']?.split(' ') };
  }
  const a = open(), b = open();
  assert.ok(a.config !== b.config && a.revision !== b.revision);
  const update = (patch) => {
    const next = structuredClone(getConfig());
    patch(next);
    setRuntimeConfig(next);
  };
  const res = Object.assign(new EventEmitter(), { setHeader() {} });
  const send = (token, body = {}, extra = {}) => routes.get(voice ? '/api/tts/test' : '/api/imagegen/test')(
    Object.assign(new EventEmitter(), { headers: { 'x-config-revision': token, ...extra }, body }), res);
  const calls = [];
  let polls = 0;
  const upstream = { response: () => voice ? new Response(Buffer.from([42]))
    : Response.json({ data: [{ b64_json: '/9j/4A==' }] }) };
  t.mock.method(globalThis, 'fetch', (url, init) => {
    if (init.method === 'GET') {
      polls++;
      return upstream.poll();
    }
    const second = String(url).startsWith(fallbackUrl + '/');
    const matches = String(url).startsWith((second ? fallbackUrl : baseUrl) + '/')
      && init.headers.authorization === 'Bearer ' + (second ? secondKey : apiKey)
      && (fish ? init.headers.model : JSON.parse(init.body).model) === (second ? 'm2' : 'm1');
    calls.push({ second, matches, redirect: init.redirect });
    return upstream.response(calls.length, init);
  });
  let writes = 0;
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to);
    if (to === path.join(dir, 'config.json')) writes++;
  });
  let before;
  function mark() { before = readConfigSnapshot(); }
  mark();
  function report(result, expected) {
    const after = readConfigSnapshot();
    const stats = {
      ...result, calls: calls.length, fallback: calls.filter(c => c.second).length,
      matched: calls.every(c => c.matches), writes,
      generation: after.generation - before.generation,
      runtime: !Object.is(before.config[channel].model, after.config[channel].model),
      cursor: after.config.modelReplacement[channel].nextIndex - before.config.modelReplacement[channel].nextIndex
    };
    t.diagnostic(JSON.stringify(stats));
    assert.deepEqual(stats, {
      status: 409, code: 'CONFIG_STALE', calls: 0, fallback: 0, matched: true,
      writes: 0, generation: 0, runtime: false, cursor: 0, ...expected
    });
    if (!stats.writes) assert.ok(JSON.stringify(after) === JSON.stringify(before));
  }
  return { a, b, update, send, calls, polls: () => polls, mark, report, guard, upstream, stop, res };
}

for (const channel of ['tts', 'imageGen']) {
  for (const mounted of [true, false]) {
    test('preview ' + channel + ' / browser mount / ' + mounted, async t => {
      const { a, send, calls, report } = fixture(t, channel);
      const response = await send(a.revision, {}, {
        origin: 'https://console.invalid',
        ...(mounted ? { 'x-config-device-client': 'mounted-v1' } : {})
      });
      report(response, mounted ? { status: 200, code: '', calls: 1 } : {});
      if (mounted) assert.equal(calls[0].redirect, 'error');
    });
  }
  for (const scenario of ['current', 'missing', 'expired', 'foreign', 'ticket', 'service', 'credential', 'model', 'ABA', 'upload']) {
    test('preview ' + channel + ' / ' + scenario, async t => {
      const { a, b, update, send, mark, report, guard } = fixture(t, channel);
      let token = a.revision;
      if (scenario === 'missing') token = undefined;
      if (scenario === 'expired') {
        const now = performance.now();
        t.mock.method(performance, 'now', () => now + 601000);
      }
      if (scenario === 'foreign') token = deviceGuard({}, {}).revisions.issue(readConfigSnapshot());
      if (scenario === 'ticket') token = guard.revisions.issue(readConfigSnapshot(), {});
      const upload = Promise.withResolvers();
      const flight = scenario === 'upload' && send(token, upload.promise);
      if (scenario === 'service') update(c => {
        (channel === 'tts' ? c.tts : c.api).baseUrl = 'https://changed.invalid/v1';
      });
      if (scenario === 'credential') update(c => { (channel === 'tts' ? c.tts : c.api).apiKey = randomUUID(); });
      if (['model','ABA','upload'].includes(scenario)) update(c => { c[channel].model = 'other'; });
      if (['ABA','upload'].includes(scenario)) update(c => { c[channel].model = b.config[channel].model; });
      mark();
      upload.resolve({});
      report(await (flight || send(token)), scenario === 'current' ? { status: 200, code: '', calls: 1 } : {});
    });
  }

  for (const scenario of ['success-after-edit', 'failed-after-edit', 'replacement', 'queue', 'stop', 'close']) {
    test('preview ' + channel + ' / ' + scenario, { timeout: 5000 }, async t => {
      const { a, send, update, mark, report, guard, upstream, stop, res } = fixture(t, channel);
      const entered = Promise.withResolvers(), release = Promise.withResolvers();
      const success = upstream.response;
      upstream.response = async i => {
        if (i === 1) {
          entered.resolve();
          await release.promise;
          if (scenario !== 'success-after-edit') return new Response(null, { status: 402 });
        }
        return success();
      };
      const flight = send(a.revision);
      await Promise.race([entered.promise, flight.then(() => assert.fail('dispatch missing'))]);
      // This local write can run even while the remote request is still in flight.
      await guard.serialize(() => {})();
      const queue = Promise.withResolvers();
      if (scenario === 'queue') {
        void guard.serialize(() => queue.promise)();
        release.resolve();
        await new Promise(resolve => setImmediate(resolve));
      }
      if (['success-after-edit','failed-after-edit','queue'].includes(scenario)) {
        update(c => { c.providerKeys.backup = randomUUID(); });
      }
      if (scenario === 'stop') stop.abort();
      if (scenario === 'close') res.emit('close');
      mark();
      queue.resolve();
      release.resolve();
      const result = await flight;
      await new Promise(resolve => setImmediate(resolve));
      if (scenario === 'replacement') return report(result, { status: 200, code: '', calls: 2, fallback: 1,
        writes: 1, generation: 1, runtime: true, cursor: 1 });
      if (scenario === 'stop') return report(result, { status: 503, code: '', calls: 1 });
      if (scenario === 'close') {
        return report(result ?? { status: null, code: '' }, { status: null, code: '', calls: 1 });
      }
      report(result, { calls: 1 });
    });
  }
}

for (const changed of [false, true]) {
  test('preview Fish / replacement disabled / changed=' + changed, async t => {
    const { a, send, update, mark, report, upstream } = fixture(t, 'tts', true);
    upstream.response = () => {
      if (changed) update(c => { c.providerKeys.backup = randomUUID(); });
      mark();
      return new Response(null, { status: 402 });
    };
    report(await send(a.revision), changed ? { calls: 1 } : { status: 400, code: '', calls: 1 });
  });
}

// Count task creation separately from polls, download and redirects. Even
// DNS is unnecessary here. No socket or loopback service backs these requests.
for (const scenario of ['success','before-poll','before-download','redirect','shutdown','simple-url']) {
  test('preview image result / ' + scenario, { timeout: 3000 }, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { a, send, update, mark, report, upstream, stop, polls } = fixture(t, 'imageGen', false, scenario !== 'simple-url');
    const url = 'http://192.0.2.1/result';
    const rotate = () => {
      update(c => { c.api.apiKey = randomUUID(); });
      mark();
    };
    let downloads = 0;
    t.mock.method(http, 'request', (_, reply) => Object.assign(new EventEmitter(), {
      end() {
        downloads++;
        const redirect = scenario === 'redirect' && downloads === 1;
        if (redirect) rotate();
        reply(Object.assign(Readable.from([Buffer.from([255,216,255,224])]), {
          statusCode: redirect ? 302 : 200, headers: redirect ? { location: url } : {}
        }));
      }
    }));
    upstream.response = () => {
      if (scenario === 'simple-url') {
        rotate();
        return Response.json({ data: [{ url }] });
      }
      return Response.json({ task_id: 'job' });
    };
    upstream.poll = () => {
      if (scenario === 'before-download') rotate();
      return Response.json({ task_status: 'SUCCEED', output_images: [url] });
    };
    const flight = send(a.revision);
    await new Promise(resolve => setImmediate(resolve));
    if (scenario === 'before-poll') rotate();
    if (scenario === 'shutdown') stop.abort();
    t.mock.timers.tick(5000);
    const result = await flight;
    await new Promise(resolve => setImmediate(resolve));
    t.diagnostic(JSON.stringify({ polls: polls(), downloads }));
    const expected = scenario === 'success' ? { status: 200, code: '' }
      : scenario === 'shutdown' ? { status: 503, code: '' } : {};
    report(result, { calls: 1, ...expected });
    assert.equal(polls(), ['before-poll','shutdown','simple-url'].includes(scenario) ? 0 : 1);
    assert.equal(downloads, ['success','redirect'].includes(scenario) ? 1 : 0);
  });
}

test('preview Fish / lost ownership after reserving refunds the undispatched ticket', async t => {
  const { requestFishAudio, fishRequestStats } = await import('../src/llm/fish-request.js');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-ownership-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  let checks = 0, sends = 0;
  const args = { dataDir, url: 'https://api.invalid/tts', key: randomUUID(), payload: { format: 'mp3' },
    fetchFn: async () => { sends++; return new Response(Buffer.from([42])); } };
  const before = fishRequestStats().dispatched;
  await assert.rejects(requestFishAudio({ ...args, beforeDispatch() {
    if (++checks === 2) throw new Error('stale');
  } }));
  assert.equal(checks, 2);
  assert.equal(sends, 0);
  assert.equal(fishRequestStats().dispatched, before);
  for (let i = 0; i < 2; i++) await requestFishAudio(args);
  await assert.rejects(requestFishAudio(args), { code: 'FISH_LIMIT' });
  assert.equal(sends, 2);
});

test('preview image / inherited and explicit credentials at the same destination dispatch once', async t => {
  const { update, guard, send, mark, upstream, report } = fixture(t, 'imageGen');
  update(c => {
    c.providers[0].baseURL = c.api.baseUrl;
    c.providers[0].models = ['m1'];
    c.providerKeys.backup = c.api.apiKey;
    c.modelReplacement.imageGen.entries[0].model = 'm1';
  });
  upstream.response = () => new Response(null, { status: 402 });
  mark();
  report(await send(guard.revisions.issue(readConfigSnapshot())), {
    status: 400, code: '', calls: 1, cursor: 1, writes: 1, generation: 1
  });
});
