import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vision-devices-'));
process.env.QQ_AGENT_DATA_DIR = dir;
const {
  getConfig, DEFAULT_CONFIG, getConfigGeneration, getConfigConflict, updateConfig, reloadConfig, readConfigSnapshot
} = await import('../src/core/config.js');
const { registerConfigRoutes } = await import('../src/console/routes/config.js');
const { registerVisionProbe } = await import('../src/console/routes/console-probes.js');
const { registerSystemRoutes } = await import('../src/console/routes/system.js');
const { registerProviderRoutes } = await import('../src/console/routes/providers.js');
const { deviceGuard } = await import('../src/console/config/device-guard.js');
const { scanModelsVision, modelVisionVerdict, visionEnabled } = await import('../src/llm/vision-scan.js');
const { sanitizeConfigSecrets } = await import('../src/core/secret-keys.js');
const configFile = path.join(dir, 'config.json');
const original = randomUUID(), replacement = randomUUID(), upstream = randomUUID();
const models = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
const baseUrl = 'https://fixture.invalid/Tenant';
const catalog = { id: 'demo', baseURL: baseUrl, models };
const key = 'demo|||a';
const old = { providerId: 'demo', model: 'a', source: 'probe', verdict: 'no-vision', checkedAt: 1, extra: 1 };
const history = { [key]: old, 'demo|||b': { ...old, model: 'b' } };
const select = (count = 1) => ({ providerIds: ['demo'], models: models.slice(0, count) });
const tick = () => new Promise(resolve => setImmediate(resolve));
const noop = () => {};
const ok = () => Response.json({ choices: [{ message: { content: upstream } }] });
const disk = () => JSON.parse(fs.readFileSync(configFile, 'utf8'));
const unchanged = () => JSON.stringify([getConfigGeneration(), getConfig(), disk(), fs.readdirSync(dir)]);
function stale(result) {
  assert.equal(result.status, 409);
  assert.equal(result.body.code, 'CONFIG_STALE');
}
function safe(data) {
  assert.ok([upstream, original, replacement].every(token => !JSON.stringify(data).includes(token)), 'unexpected sensitive text');
}
beforeEach(() => {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.api = { ...cfg.api, provider: 'demo', baseUrl, model: 'a', vision: true };
  cfg.providers = [catalog];
  cfg.providerKeys = { __replace__: { demo: original } };
  cfg.modelVision = { __replace__: {} };
  updateConfig(cfg, { force: true });
  updateConfig({ modelVision: history });
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

function setup(t, fetch = ok) {
  const routes = new Map(), events = [], calls = [];
  const router = { add(method, name, fn) { routes.set(method + ' ' + name, fn); } };
  const controller = new AbortController();
  const visionScan = { running: false };
  let runtime = 0;
  const record = () => runtime++;
  const deps = {
    router, visionScan, getConfig, getConfigConflict, updateConfig,
    stopSignal: controller.signal, isStopping: () => controller.signal.aborted,
    json: (_, status, body) => ({ status, body }), readBody: req => req.body,
    safeConfigWithAsrStatus: sanitizeConfigSecrets, auditWrite: record,
    emit: (type, data) => type === 'vision-scan' ? events.push(data) : record(),
    getBoundServerHost: noop, stableJson: JSON.stringify, dataDir: dir, log: noop, mcpLog: noop, configLog: noop,
    store: { listChats: () => [], setSynchronous: record, setMaxPerChat: record },
    sessions: { setPersistIntervalMs: record, setStoragePolicy: record },
    orchestrator: { enforceChatControl: record }, mcpManager: { reload: record }, pluginRegistry: { reconfigure: record },
    syncIncidentPilot: record, syncIdentityPilot: record, syncSlangPilot: record, socialTopology: {},
    ...Object.fromEntries(['dailyMoments','lifeFeed','groupDigest','adminBriefing','qzoneInteractions']
      .map(k => [k, { reconfigure: record }])),
    keyEndpointAllowed: () => true, sanitizeProvider: p => ({ id: p.id }),
    asrInstallSnapshot: noop, getAsrRunning: noop, removeLocalAsrFiles: noop, startAsrInstall: noop
  };
  registerSystemRoutes(deps);
  registerVisionProbe(router, deps);
  registerProviderRoutes(router, deps);
  registerConfigRoutes(router, deps);
  const guard = deviceGuard(router, deps);
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const model = JSON.parse(options.body).model;
    calls.push({
      target: url === baseUrl + '/chat/completions' && options.headers.authorization === 'Bearer ' + original,
      model, signal: options.signal, redirect: options.redirect
    });
    return fetch(calls.length);
  });
  const renamed = t.mock.method(fs, 'renameSync');
  const renames = () => renamed.mock.callCount();
  const mark = () => [getConfigGeneration(), renames(), runtime];
  function measure(before, status) {
    const [generation, writes, effects] = mark().map((n, i) => n - before[i]);
    t.diagnostic(JSON.stringify({ status, calls: calls.length, targetMatch: calls.filter(c => c.target).length,
      generation, renames: writes, runtime: effects }));
  }
  async function call(token, method, url, body, options = {}) {
    const req = { headers: token === undefined ? {} : { 'x-config-revision': token }, url, body, ...options };
    const res = { setHeader(k, v) { this[k.toLowerCase()] = v; } };
    const response = await routes.get(method + ' ' + url.split('?')[0])(req, res, {}, new URL(url, 'http://localhost'));
    // Simulate the normal end of the 202 exchange.
    res.destroyed = true;
    req.socket = { destroyed: true };
    return { ...response, revision: res['x-config-revision'], protection: res['x-config-protection'],
      capability: res['x-config-device']?.split(' ').includes('vision') };
  }
  const read = async () => (await call(undefined, 'GET', '/api/config')).revision;
  const scan = (token, body = select(), options) => call(token, 'POST', '/api/vision/scan', body, options);
  const result = (token, id) => call(token, 'GET', '/api/vision/results' + (id === null ? '' : '?taskId=' + id));
  async function finish() {
    for (let i = 0; i < 50 && visionScan.running; i++) await tick();
    assert.equal(visionScan.running, false);
  }
  return { call, read, scan, result, finish, events, calls, renames, mark, measure, guard, controller };
}

for (const change of ['rotate', 'address', 'delete', 'recreate', 'ABA', 'slow']) {
  test('vision / superseded confirmation / ' + change, async t => {
    const h = setup(t);
    const left = await h.read(), right = await h.read();
    assert.ok(left && right && left !== right);
    const body = Promise.withResolvers();
    const upload = change === 'slow' ? h.scan(left, body.promise) : null;
    await tick();
    if (change === 'delete' || change === 'recreate') {
      updateConfig({ providers: [{ ...catalog, models: models.slice(1) }] });
      if (change === 'recreate') updateConfig({ providers: [catalog] });
    } else if (change === 'address') {
      const moved = baseUrl.toLowerCase();
      updateConfig({ providers: [{ ...catalog, baseURL: moved }], api: { baseUrl: moved } });
    } else {
      const saved = await h.call(right, 'POST', '/api/providers/set-key', { providerId: 'demo', apiKey: replacement, baseUrl });
      assert.equal(saved.status, 200);
      if (change === 'ABA') updateConfig({ providerKeys: { demo: original } });
    }
    const before = h.mark(), state = unchanged();
    body.resolve(select());
    const response = await (upload || h.scan(left));
    await h.finish();
    h.measure(before, response.status);
    stale(response);
    assert.equal(h.calls.length, 0);
    assert.ok(state === unchanged());
    assert.equal(modelVisionVerdict('demo', 'a'), undefined);
    assert.equal(visionEnabled(), true);
    assert.ok(!disk().modelVision[key]);
    assert.equal(Boolean(disk().modelVision['demo|||b']), ['delete', 'recreate'].includes(change));
  });
}

test('vision / missing, foreign, malformed, preview and unmounted browser revisions', async t => {
  const h = setup(t);
  const valid = await h.read();
  const preview = await h.call(undefined, 'POST', '/api/config/preview', {
    section: 'api', patch: { api: { temperature: 0.7 } }, revision: valid
  });
  assert.equal(preview.status, 200);
  const foreign = deviceGuard({}, { json: noop }).revisions.issue(readConfigSnapshot());
  const before = h.mark(), checks = [];
  const future = performance.now() + 11 * 60 * 1000;
  const time = t.mock.method(performance, 'now', () => future);
  checks.push(await h.scan(valid));
  await h.finish();
  time.mock.restore();
  for (const token of [undefined, foreign, 'bad', preview.body.revision]) {
    checks.push(await h.scan(token));
    await h.finish();
  }
  checks.push(await h.scan(valid, select(), { headers: { 'x-config-revision': valid, origin: 'http://localhost' } }));
  await h.finish();
  h.measure(before, checks.map(r => r.status));
  checks.forEach(stale);
  assert.equal(h.calls.length, 0);
  assert.deepEqual(h.mark(), before);
});

test('vision / no implicit HTTP expansion, empty arrays, unknown, duplicate and mixed scopes', async t => {
  const h = setup(t);
  const before = h.mark(), statuses = [];
  for (const scope of [{}, { models: [] }, { providerIds: ['demo'] }, select(0),
    { ...select(), providerIds: [] }, { ...select(), models: ['a', 'missing'] },
    { ...select(), models: ['a', 'a'] }, { ...select(), models: ['a|||b'] },
    { ...select(), providerIds: ['demo', 'demo'] }, { ...select(), models: 'a' }]) {
    statuses.push((await h.scan(await h.read(), scope)).status);
    await h.finish();
  }
  h.measure(before, statuses);
  assert.ok(statuses.every(status => status === 400));
  assert.equal(h.calls.length, 0);
  assert.deepEqual(h.mark(), before);
});

test('vision / static omitted filters scan the catalog, [] selects none', async t => {
  const h = setup(t);
  const providers = [{ ...catalog, apiKey: original, models: ['a','b'] }];
  const before = h.mark();
  for (const filters of [{ onlyModels: [] }, { onlyProviderIds: [] }, {}]) {
    const scan = await scanModelsVision({ providers, ...filters });
    assert.equal(scan.total, Object.keys(filters).length ? 0 : 2);
  }
  h.measure(before, 'static');
  assert.equal(h.calls.length, 2);
  assert.ok(h.calls.every(c => c.target));
  assert.equal(h.renames(), 1);
});

test('vision / single authorized click, concurrent lock, receipt, readback and replacement', async t => {
  const hold = Promise.withResolvers();
  const h = setup(t, () => hold.promise);
  const left = await h.read(), right = await h.read(), before = h.mark();
  const [first, second] = await Promise.all([h.scan(left), h.scan(right)]);
  const id = first.body.taskId;
  const running = await h.result(left, id);
  hold.resolve(ok());
  await h.finish();
  const receipt = await h.result(left, id);
  h.measure(before, [first.status, second.status, receipt.status]);
  assert.equal(first.status, 202);
  assert.equal(second.status, 409);
  assert.equal(first.body.total, 1);
  assert.ok(typeof id === 'string' && id);
  assert.equal(running.body.status, 'running');
  assert.deepEqual(running.body.results, {});
  assert.equal(h.calls.length, 1);
  assert.ok(h.calls[0].target && h.calls[0].redirect === 'error' && h.calls[0].model === 'a');
  assert.equal(h.renames(), 1);
  assert.equal(receipt.body.status, 'done');
  assert.equal(receipt.body.scanning, false);
  assert.equal(receipt.body.taskId, id);
  assert.ok(receipt.capability && receipt.protection === 'scoped-v1' && receipt.revision && receipt.revision !== left);
  assert.deepEqual(Object.keys(receipt.body.results), [key]);
  assert.ok(!Object.hasOwn(receipt.body.results[key], 'extra'));
  assert.equal(receipt.body.results[key].verdict, 'vision');
  assert.equal(disk().modelVision[key].verdict, 'vision');
  assert.equal(visionEnabled(), true);
  assert.equal((await h.call(receipt.revision, 'GET', '/api/config')).status, 200);
  stale(await h.result(right, id));
  stale(await h.result(undefined, id));
  stale(await h.result(left, null));
  assert.equal((await h.result(undefined, null)).body.results['demo|||b'].verdict, 'no-vision');
  safe([receipt, h.events]);
  const newer = await h.scan(receipt.revision);
  await h.finish();
  assert.ok(newer.body.taskId !== id);
  stale(await h.result(left, id));
});

for (const reason of ['rotate', 'disk', 'stop', 'queued-stop', 'queued-change']) {
  test('vision / in-flight jobs and queued writes / ' + reason, async t => {
    const hold = Promise.withResolvers();
    const queue = Promise.withResolvers();
    const h = setup(t, () => hold.promise);
    const queued = reason.startsWith('queued');
    const left = await h.read(), right = await h.read();
    const first = await h.scan(left, select(queued ? 1 : 7));
    const waiting = queued && h.guard.serialize(() => queue.promise)();
    if (queued) { hold.resolve(ok()); await tick(); }
    if (reason === 'rotate') {
      const write = h.call(right, 'POST', '/api/providers/set-key', { providerId: 'demo', apiKey: replacement, baseUrl });
      const changed = await Promise.race([write, tick().then(() => null)]);
      assert.equal(changed?.status, 200, 'remote wait must not lock local writes');
    } else if (reason === 'disk') {
      fs.appendFileSync(configFile, '\n');
    } else if (reason.endsWith('stop')) h.controller.abort();
    else updateConfig({ api: { temperature: 0.75 } });
    const before = h.mark(), state = unchanged();
    hold.resolve(ok());
    queue.resolve();
    await waiting;
    await h.finish();
    const result = await h.result(left, first.body.taskId);
    h.measure(before, [first.status, result.status]);
    assert.equal(first.status, 202);
    assert.equal(h.calls.length, queued ? 1 : 3);
    assert.ok(h.calls.every(c => c.target));
    if (reason.endsWith('stop')) {
      if (!queued) assert.ok(h.calls.every(c => c.signal.aborted));
      assert.equal(result.status, 503);
      assert.equal((await h.scan(left)).status, 503);
    } else stale(result);
    assert.ok(unchanged() === state);
    if (reason === 'disk') reloadConfig();
  });
}

function timer(t) {
  let callback, cleared = false;
  const handle = {};
  t.mock.method(globalThis, 'setInterval', (fn, ms) => {
    assert.equal(ms, 2000);
    callback = fn;
    return handle;
  });
  t.mock.method(globalThis, 'clearInterval', id => { if (id === handle) cleared = true; });
  return { fire: () => callback(), cleared: () => cleared };
}
for (const mode of ['timer', 'timer-stop', 'timer-change', 'timer-retry', 'five', 'five-change']) {
  test('vision / local checkpoint ownership / ' + mode, async t => {
    const hold = Promise.withResolvers();
    const count = mode.startsWith('five') ? 6 : 2;
    const h = setup(t, index => index === count ? hold.promise : ok());
    const clock = timer(t);
    const left = await h.read(), initial = h.mark();
    const first = await h.scan(left, select(count));
    await tick();
    if (mode === 'timer-stop') h.controller.abort();
    if (mode === 'timer-change') updateConfig({ providerKeys: { demo: replacement } });
    if (mode === 'timer-retry') fs.renameSync.mock.mockImplementationOnce(() => { throw new Error(upstream); });
    const baseline = h.mark();
    if (count === 2) await clock.fire();
    const partial = await h.result(left, first.body.taskId);
    const partialWrites = h.renames();
    if (mode === 'five-change') updateConfig({ providerKeys: { demo: replacement } });
    const before = h.mark();
    hold.resolve(ok());
    await h.finish();
    const result = await h.result(left, first.body.taskId);
    h.measure(initial, [first.status, partial.status, result.status]);
    assert.ok(clock.cleared());
    assert.equal(h.calls.length, count);
    assert.ok(h.calls.every(c => c.target));
    if (mode.endsWith('change') || mode.endsWith('stop')) {
      if (mode.endsWith('change')) stale(result);
      else assert.equal(result.status, 503);
      assert.deepEqual(h.mark(), before);
      if (count === 2) assert.deepEqual(before, baseline);
      if (mode.endsWith('change')) assert.ok(!Object.hasOwn(disk().modelVision, key));
    } else {
      assert.equal(partialWrites, 1);
      assert.equal(Object.keys(partial.body.results).length, mode.endsWith('retry') ? 0 : count - 1);
      assert.equal(h.renames(), 2);
      assert.equal(result.body.status, 'done');
      assert.equal(Object.keys(result.body.results).length, count);
      assert.equal(getConfigGeneration(), initial[0] + (mode.endsWith('retry') ? 1 : 2));
      safe([h.events, result]);
    }
  });
}

for (const mode of ['disk-failure', 'unknown', 'partial']) {
  test('vision / no historical success / ' + mode, async t => {
    const h = setup(t, index => {
      if (mode !== 'disk-failure' && index === 1) throw new Error(upstream);
      return ok();
    });
    if (mode === 'disk-failure') fs.renameSync.mock.mockImplementation(() => { throw new Error(upstream); });
    const left = await h.read(), before = h.mark();
    const first = await h.scan(left, select(mode === 'partial' ? 2 : 1));
    await h.finish();
    const result = await h.result(left, first.body.taskId);
    h.measure(before, [first.status, result.status, result.body.status || 'absent']);
    assert.equal(result.body.status, 'failed');
    assert.equal(result.body.scanning, false);
    assert.equal(h.renames(), 1);
    if (mode === 'disk-failure') {
      assert.deepEqual(result.body.results, {});
      assert.equal(getConfigGeneration(), before[0]);
      assert.equal(disk().modelVision[key].checkedAt, 1);
      assert.ok(h.events.some(row => row.error?.includes('落盘失败')));
    } else assert.equal(result.body.results[key].verdict, 'unknown');
    if (mode === 'partial') assert.equal(result.body.results['demo|||b'].verdict, 'vision');
    safe([h.events, result]);
  });
}

for (const form of ['partial', 'whole', 'mixed']) {
  test('vision / protected config patch / ' + form, async t => {
    const h = setup(t);
    const oldToken = await h.read();
    const patch = { [key]: { verdict: 'vision' } };
    const body = { modelVision: form === 'whole' ? { __replace__: patch } : patch };
    if (form === 'mixed') body.api = { temperature: 0.7 };
    const save = (token, value, extra) => h.call(token, 'POST', '/api/config?force=1', value, extra);
    const held = Promise.withResolvers();
    const delayed = save(oldToken, held.promise);
    updateConfig({ api: { temperature: 0.55 } });
    const valid = await h.read(), before = h.mark(), state = unchanged();
    held.resolve(body);
    const attempts = [await delayed, await save(oldToken, body), await save(undefined, body),
      await save(valid, body, { headers: { 'x-config-revision': valid, origin: 'http://localhost' } })];
    h.measure(before, attempts.map(r => r.status));
    attempts.forEach(stale);
    assert.ok(state === unchanged());
    assert.deepEqual(h.mark(), before);
    const response = await save(valid, body, { headers: {
      'x-config-revision': valid, origin: 'http://localhost', 'x-config-device-client': 'mounted-v1'
    } });
    h.measure(before, response.status);
    assert.equal(response.status, 200);
    assert.ok(response.revision && response.capability);
    assert.equal(disk().modelVision[key].verdict, 'vision');
    assert.equal(visionEnabled(), true);
    assert.equal(Object.hasOwn(disk().modelVision, 'demo|||b'), form !== 'whole');
    if (form === 'mixed') assert.equal(disk().api.temperature, 0.7);
    assert.equal(h.renames() - before[1], 1);
  });
}

test('vision / untouched unavailable owners survive, becoming reachable cannot inherit a submitted verdict', async t => {
  const h = setup(t);
  const dormant = { id: 'dormant', baseURL: baseUrl + '/d', models: ['a'] };
  const unknown = { ...old, providerId: 'orphan' };
  const row = { ...old, providerId: dormant.id };
  updateConfig({ providers: [catalog, dormant] });
  updateConfig({ modelVision: { 'orphan|||a': unknown, 'dormant|||a': row } });
  updateConfig({ api: { temperature: 0.7 } });
  assert.equal(modelVisionVerdict('orphan', 'a'), 'no-vision');
  assert.equal(modelVisionVerdict('dormant', 'a'), 'no-vision');
  assert.equal(modelVisionVerdict('demo', 'a'), 'no-vision');
  const before = h.mark();
  updateConfig({
    providers: [catalog, dormant, { ...dormant, id: 'orphan' }],
    providerKeys: { orphan: replacement, dormant: replacement },
    modelVision: { 'orphan|||a': unknown, 'dormant|||a': row, 'orphan|||b': old }
  });
  h.measure(before, 'reachability');
  assert.ok(JSON.stringify(disk().modelVision) === JSON.stringify(history));
  assert.equal(h.renames() - before[1], 1);
});

for (const route of ['preview', 'upsert', 'remove', 'reload']) {
  test('vision / alternate target changes / ' + route, async t => {
    const h = setup(t);
    const revision = await h.read(), before = h.mark();
    let result;
    if (route === 'preview') {
      const draft = { section: 'api', revision, patch: { api: {} }, keyIntent: { providerId: 'demo', key: replacement } };
      const preview = await h.call(undefined, 'POST', '/api/config/preview', draft);
      assert.equal(preview.status, 200);
      assert.equal(modelVisionVerdict('demo', 'a'), 'no-vision');
      result = await h.call(undefined, 'POST', '/api/config/commit', { ...draft, revision: preview.body.revision });
    } else if (route === 'reload') {
      const external = disk();
      external.api.baseUrl = external.providers[0].baseURL = baseUrl + '/new';
      fs.writeFileSync(configFile, JSON.stringify(external));
      reloadConfig();
      reloadConfig();
    } else if (route === 'upsert') {
      result = await h.call(revision, 'POST', '/api/providers', { baseUrl, apiKey: replacement, models: ['a'] });
    } else {
      result = await h.call(revision, 'DELETE', '/api/providers/models', { providerId: 'demo', modelId: 'a', baseUrl });
    }
    h.measure(before, result?.status || 'reload');
    if (result) assert.equal(result.status, 200);
    assert.equal(modelVisionVerdict('demo', 'a'), undefined);
    assert.equal(visionEnabled(), true);
    assert.equal(h.renames(), route === 'reload' ? 0 : 1);
    if (route === 'reload') updateConfig({ api: { temperature: 0.65 } });
    assert.equal(Object.hasOwn(disk().modelVision, key), false);
  });
}

test('vision / closed time window and cancelled uploads never dispatch', async t => {
  const h = setup(t);
  const current = await h.read();
  const cancelled = await h.scan(current, select(), { aborted: true });
  await h.finish();
  updateConfig({ timeControl: { enabled: true, schedule: { mode: 'custom', windows: [] }, overrides: {} } });
  const left = await h.read(), before = h.mark();
  const accepted = await h.scan(left);
  await h.finish();
  const result = await h.result(left, accepted.body.taskId);
  h.measure(before, [cancelled.status, accepted.status, result.status]);
  assert.equal(cancelled.status, 503);
  assert.equal(result.body.status, 'failed');
  assert.equal(h.calls.length, 0);
  assert.deepEqual(h.mark(), before);
});

test('vision / in-place target changes abort outstanding writes without a generation bump', async t => {
  const hold = Promise.withResolvers();
  const h = setup(t, () => hold.promise);
  const left = await h.read(), before = h.mark();
  const first = await h.scan(left, select(7));
  getConfig().providerKeys.demo = replacement;
  hold.resolve(ok());
  await h.finish();
  const result = await h.result(left, first.body.taskId);
  h.measure(before, [first.status, result.status]);
  assert.equal(h.calls.length, 3);
  assert.deepEqual(h.mark(), before);
  stale(result);
});

test('vision / external editor wins during the temp-file flush', async t => {
  const h = setup(t);
  const left = await h.read(), before = h.mark();
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (name, ...rest) => {
    write(name, ...rest);
    if (String(name).includes('.tmp.')) write(configFile, JSON.stringify({ ...disk(), external: true }));
  });
  const first = await h.scan(left);
  await h.finish();
  const result = await h.result(left, first.body.taskId);
  h.measure(before, [first.status, result.status]);
  stale(result);
  assert.equal(disk().external, true);
  assert.deepEqual(h.mark(), before);
});
