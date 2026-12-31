import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'config-devices-'));
process.env.QQ_AGENT_DATA_DIR = dir;
const { DEFAULT_CONFIG, getConfig, getConfigConflict, updateConfig, getConfigGeneration } = await import('../src/core/config.js');
const { registerProviderRoutes } = await import('../src/console/routes/providers.js');
const { registerMediaSettingsRoutes } = await import('../src/console/routes/media-settings.js');
const { registerSystemRoutes } = await import('../src/console/routes/system.js');
const { registerConfigRoutes } = await import('../src/console/routes/config.js');
const url = 'https://fixture.invalid/Path/v1';
const file = path.join(dir, 'config.json');
const secret = randomUUID();
const replacement = randomUUID();
const entry = { id: 'demo', baseURL: url, models: ['a', 'b'] };
const remove = ['DELETE', '/api/providers/models', { providerId: 'demo', modelId: 'b', baseUrl: url }];
const noop = () => {};
function setup(overrides = {}) {
  const actions = [];
  const routes = new Map();
  const router = { add(method, name, fn) { routes.set(method + ' ' + name, fn); } };
  const record = () => actions.push(1);
  const deps = {
    socialTopology: {}, router, readBody: req => req.body, json: (_, status, body) => ({ status, body }), getConfig,
    updateConfig, getConfigConflict, emit: record, safeConfigWithAsrStatus: () => ({}), getBoundServerHost: noop,
    dataDir: dir, stableJson: JSON.stringify, configLog: noop, mcpLog: noop,
    store: { listChats: () => [], setSynchronous: record, setMaxPerChat: record },
    sessions: { setPersistIntervalMs: record, setStoragePolicy: record },
    orchestrator: { enforceChatControl: record }, mcpManager: { reload: record }, pluginRegistry: { reconfigure: record },
    syncIncidentPilot: record, syncIdentityPilot: record, syncSlangPilot: record,
    ...Object.fromEntries(['dailyMoments','lifeFeed','groupDigest','adminBriefing','qzoneInteractions'].map(k => [k, { reconfigure: record }])),
    auditWrite: record, keyEndpointAllowed: () => true, sanitizeProvider: p => ({ id: p.id }),
    asrInstallSnapshot: noop, getAsrRunning: noop, removeLocalAsrFiles: noop, startAsrInstall: noop, log: noop,
    ...overrides
  };
  registerSystemRoutes(deps);
  registerProviderRoutes(router, deps);
  registerMediaSettingsRoutes(router, deps);
  registerConfigRoutes(router, deps);
  async function call(token, method, target, body, options = {}) {
    const uri = new URL(target, 'http://localhost');
    const headers = token === undefined ? {} : { 'x-config-revision': token };
    const response = {};
    const res = { setHeader(k,v) { response[k.toLowerCase()] = v; } };
    const result = await routes.get(method + ' ' + uri.pathname)({ headers, body, url: target, ...options }, res, {}, uri);
    return { ...result, revision: response['x-config-revision'], scope: response['x-config-protection'] };
  }
  const read = async () => (await call(null, 'GET', '/api/config')).revision;
  return { call, read, actions };
}
beforeEach(() => {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.api = { ...cfg.api, apiKey: secret, fallback: { apiKey: secret }, provider: '', baseUrl: url, model: 'a' };
  cfg.providers = [structuredClone(entry)];
  cfg.providerKeys = { demo: secret };
  cfg.asr = { ...cfg.asr, provider: 'openai', baseUrl: url, apiKey: secret, apiKeyProvider: 'openai' };
  cfg.imageGen = { ...cfg.imageGen, baseUrl: url, apiKey: secret, apiKeyHost: 'fixture.invalid', model: 'fixture' };
  cfg.tts = { ...cfg.tts, provider: 'openai', baseUrl: url, apiKey: secret, apiKeyService: 'custom' };
  updateConfig(cfg, { force: true });
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const snapshot = () => [getConfigGeneration(), fs.readFileSync(file, 'utf8'), ...fs.readdirSync(dir)];
const intact = before => assert.ok(JSON.stringify(before) === JSON.stringify(snapshot()), 'unexpected config mutation');
function stale(response) {
  assert.equal(response.status, 409);
  assert.equal(response.body.code, 'CONFIG_STALE');
  assert.ok(![secret,replacement].some(k => JSON.stringify(response).includes(k)));
}
for (const route of ['api-key','fallback-key','asr-key','tts/key','imagegen/key','providers/key?providerId=demo']) {
  test('device read / ' + route, async () => {
    const { call, read } = setup();
    const left = await read();
    const right = await read();
    const get = token => call(token, 'GET', '/api/' + route);
    assert.notEqual(left, right);
    for (const token of [left, right]) {
      const response = await get(token);
      assert.equal(response.status, 200);
      assert.ok(response.body.apiKey === secret);
    }
    const api = { ...getConfig().api, apiKey: replacement, fallback: { apiKey: replacement } };
    updateConfig({ providers: [], providerKeys: { demo: replacement }, api });
    updateConfig({ providers: [entry] });
    for (const token of [left, undefined, right, 'invalid', await setup().read()]) stale(await get(token));
  });
}
for (const [method, target, body] of [
  remove, ['POST','/api/providers/models', { providerId: 'demo', baseUrl: url, models: ['z'] }],
  ['POST','/api/providers', { baseUrl: url, models: ['z'] }],
  ['POST','/api/providers/set-key', { providerId: 'demo', apiKey: replacement, baseUrl: url }],
  ['POST','/api/config', { api: { model: 'b' } }],
  ['POST','/api/config?force=1', { livingMemory: { graduated: true } }]
]) {
  test('slow upload / ' + method + ' ' + target, async () => {
    const { read, call, actions } = setup();
    const old = await read();
    const bodyReady = Promise.withResolvers();
    const flight = call(old, method, target, bodyReady.promise);
    await new Promise(resolve => setImmediate(resolve));
    updateConfig({ providers: [] });
    updateConfig({ providers: [entry] });
    const before = snapshot();
    bodyReady.resolve(body);
    stale(await flight);
    stale(await call(undefined, method, target, body));
    assert.equal(actions.length, 0);
    intact(before);
  });
}
test('catalog delete / missing model does not archive, successful delete archives once', async () => {
  const { read, call, actions } = setup();
  updateConfig({ providers: [{ ...entry, apiKey: secret }], providerKeys: { __replace__: {} } });
  const old = await read();
  const before = snapshot();
  const missing = await call(old, remove[0],remove[1], { ...remove[2], modelId: 'absent' });
  assert.equal(missing.status, 404);
  intact(before);
  assert.equal(actions.length, 0);
  assert.equal((await call(old, ...remove)).status, 200);
  assert.equal(getConfigGeneration(), before[0] + 1);
  assert.ok(getConfig().providerKeys.demo === secret);
  assert.deepEqual(getConfig().providers[0].models, ['a']);
  stale(await call(old, ...remove));
  assert.equal(actions.length, 1);
});
test('write queue / catalog delete waits until earlier runtime finishes, rechecks at head', async () => {
  const hold = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const { call, read } = setup({ mcpManager: { reload() { entered.resolve(); return hold.promise; } } });
  const first = call(await read(), 'POST', '/api/config', { mcp: {} });
  await entered.promise;
  const pending = call(await read(), ...remove);
  await new Promise(resolve => setImmediate(resolve));
  const stillPresent = getConfig().providers[0].models.includes('b');
  updateConfig({ providerKeys: { demo: replacement } });
  hold.resolve();
  assert.equal((await first).status, 200);
  assert.equal(stillPresent, true);
  stale(await pending);
});
test('write queue / incomplete upload never locks out a complete request', async () => {
  const { call, read } = setup();
  const old = await read();
  const slow = Promise.withResolvers();
  const first = call(old, 'POST', '/api/config', slow.promise);
  const second = call(old, ...remove);
  await new Promise(resolve => setImmediate(resolve));
  const deleted = !getConfig().providers[0].models.includes('b');
  slow.resolve({ api: { model: 'b' } });
  assert.equal((await second).status, 200);
  assert.equal(deleted, true);
  stale(await first);
});
test('file changed / no conflict backup or status side effects, even with force', async () => {
  const { read, call, actions } = setup();
  const old = await read();
  const disk = fs.readFileSync(file);
  try {
    fs.appendFileSync(file, ' ');
    const before = snapshot();
    stale(await call(old, 'POST', '/api/config?force=1', { api: { model: 'b' } }));
    stale(await call(old, 'GET', '/api/providers/key?providerId=demo'));
    assert.equal(actions.length, 0);
    intact(before);
  } finally { fs.writeFileSync(file, disk); }
});
test('config / signed draft cannot read a key, stopped or aborted work cannot commit', async () => {
  let stop = false;
  const { read, call } = setup({ isStopping: () => stop });
  const v = await read();
  const preview = await call(v, 'POST', '/api/config/preview', { section: 'api', patch: { api: { temperature: 0.7 } }, revision: v });
  assert.equal(preview.status, 200);
  stale(await call(preview.body.revision, 'GET', '/api/api-key'));
  const before = snapshot();
  assert.equal((await call(v, ...remove, { aborted: true })).status, 503);
  stop = true;
  assert.equal((await call(v, ...remove)).status, 503);
  intact(before);
});

test('device / an explicit direct script pair is distinct from an unsigned cached form', async () => {
  const { call } = setup();
  const baseUrl = 'https://new-scope.invalid/V1';
  const pair = { api: { baseUrl, apiKey: replacement }, imageGen: { baseUrl, apiKey: replacement } };
  const before = snapshot();
  stale(await call(undefined, 'POST', '/api/config', structuredClone(pair), { headers: { origin: 'https://browser.invalid' } }));
  for (const malformed of [null, 'text', []]) stale(await call(undefined, 'POST', '/api/config', { api: malformed }));
  intact(before);
  const result = await call(undefined, 'POST', '/api/config', pair);
  assert.equal(result.status, 200);
  assert.ok(getConfig().api.apiKey === replacement && getConfig().imageGen.apiKey === replacement);
});

test('device / batch probe checks ownership again before the next provider', async t => {
  const { call, read } = setup();
  updateConfig({ providers: Array.from({ length: 9 }, (_, i) => ({ ...entry, id: 'probe-' + i, apiKey: secret })) });
  const hold = Promise.withResolvers();
  let count = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    count++;
    await hold.promise;
    return Response.json({ data: [] });
  });
  const flight = call(await read(), 'POST', '/api/providers/test-all', {});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(count, 4);
  updateConfig({ providers: [entry] });
  hold.resolve();
  stale(await flight);
  assert.equal(count, 4);
});

test('device / slow image test cannot borrow the previous configuration', async () => {
  const { call, read } = setup();
  const upload = Promise.withResolvers();
  const flight = call(await read(), 'POST', '/api/imagegen/test', upload.promise);
  updateConfig({ providers: [] });
  upload.resolve({});
  stale(await flight);
});

for (const rotate of [true, false]) {
  test('device / thinking proof is issued only from its own commit / rotation=' + rotate, async t => {
    const { call, read } = setup();
    const hold = Promise.withResolvers();
    const entered = Promise.withResolvers();
    t.mock.method(globalThis, 'fetch', async () => {
      entered.resolve();
      await hold.promise;
      return Response.json({ choices: [{ message: { content: '2' } }], usage: {} });
    });
    const token = await read();
    const flight = call(token, 'POST', '/api/providers/probe-thinking', { baseUrl: url, model: 'a' });
    await Promise.race([entered.promise, flight.then(() => assert.fail('no probe'))]);
    if (rotate) updateConfig({ providers: [] });
    const before = snapshot();
    hold.resolve();
    const response = await flight;
    assert.equal(response.status, 200);
    assert.equal(response.body.result.persisted, !rotate);
    assert.equal(Boolean(response.revision), !rotate);
    if (rotate) intact(before);
    else assert.equal((await call(response.revision, 'GET', '/api/api-key')).status, 200);
    stale(await call(token, 'GET', '/api/api-key'));
  });
}
