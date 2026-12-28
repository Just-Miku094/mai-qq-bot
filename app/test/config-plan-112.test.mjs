import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, after } from 'node:test';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'config-plan-'));
process.env.QQ_AGENT_DATA_DIR = dir;
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const {
  DEFAULT_CONFIG, CONFIG_FILE, getConfig, getConfigConflict, getConfigGeneration,
  onTimeControlChange, peekInitializedConfig, planConfigUpdate, readConfigSnapshot,
  scheduleConfigSave, setRuntimeConfig, updateConfig
} = await import('../src/core/config.js');
const { setProviderKey, withProviderKeyIntent } = await import('../src/core/providers.js');
const { registerProviderRoutes } = await import('../src/console/routes/providers.js');

const protectedOptions = { protectedWrite: true };
const intent = { providerId: 'first', apiKey: 'fixture-intent' };
const first = 'https://first.invalid/v1';
const other = 'https://second.invalid/v1';
const before = () => ({
  files: fs.readdirSync(dir).map(n => [n, fs.readFileSync(path.join(dir, n), 'utf8')]),
  generation: getConfigGeneration(), conflict: getConfigConflict(),
  config: structuredClone(peekInitializedConfig())
});

function baseline() {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.providers = [
    { id: 'first', baseURL: first + '/', apiKey: 'old-inline' },
    { id: 'other', baseURL: other, apiKey: 'unrelated-inline' }
  ];
  cfg.providerKeys = { first: 'old-catalog', other: 'unrelated-catalog' };
  Object.assign(cfg.api, { provider: 'first', baseUrl: first, model: 'example' });
  return cfg;
}

test('an unavailable runtime is not initialized by snapshot reads or an unknown provider', () => {
  assert.equal(peekInitializedConfig(), null);
  const initial = before();
  assert.throws(readConfigSnapshot, { httpStatus: 503 });
  assert.equal(setProviderKey('unknown', 'fixture'), null);
  assert.throws(() => updateConfig({}, protectedOptions), { httpStatus: 503 });
  assert.deepEqual(before(), initial);
  setRuntimeConfig(baseline());
  const snapshot = readConfigSnapshot();
  assert.equal(snapshot.diskText, null);
  snapshot.config.providerKeys.first = 'changed';
  assert.equal(getConfig().providerKeys.first, 'old-catalog');
  updateConfig({}, protectedOptions);
});

test('repeated planning is local, does not touch either input, and has no delayed effects', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const initial = before();
  const current = getConfig();
  const original = structuredClone(current);
  const patch = { api: { fallback: { apiKey: '******', apiKeyHost: 'ignored.invalid' } },
    timeControl: { enabled: true }, store: { contextSliderPos: 0 } };
  const expected = structuredClone(patch);
  let notifications = 0;
  t.after(onTimeControlChange(() => { notifications++; }));
  const writes = ['writeFileSync', 'renameSync', 'mkdirSync', 'copyFileSync', 'chmodSync', 'unlinkSync']
    .map(name => t.mock.method(fs, name));
  const warning = t.mock.method(console, 'warn', () => {});
  for (let i = 0; i < 12; i++) {
    const plan = planConfigUpdate(current, patch);
    assert.equal(plan.timeControl.enabled, true);
    assert.equal(plan.store.randomPercent, 0);
    plan.api.model = 'detached';
    assert.throws(() => planConfigUpdate(current, { store: { blacklistKeywords: 'invalid' } }), { httpStatus: 400 });
    const stale = structuredClone(current);
    stale.store.blacklistKeywords = ['re:(a+)+'];
    assert.deepEqual(planConfigUpdate(stale, {}).store.blacklistKeywords, []);
    assert.deepEqual(readConfigSnapshot().config, original);
  }
  t.mock.timers.tick(1500);
  assert.equal(warning.mock.callCount(), 0);
  assert.equal(notifications, 0);
  assert.deepEqual(writes.map(fn => fn.mock.callCount()), [0, 0, 0, 0, 0, 0]);
  assert.strictEqual(getConfig(), current);
  assert.deepEqual(patch, expected);
  assert.deepEqual(before(), initial);
});

test('catalog key and ordinary patch are installed by one atomic write, even with a pending save', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const current = readConfigSnapshot().config;
  const initial = before();
  const patch = { api: { model: 'replacement', temperature: 0 } };
  const original = structuredClone(patch);
  const combined = withProviderKeyIntent(current, patch, intent);
  const plan = planConfigUpdate(current, combined);
  assert.deepEqual(before(), initial);
  assert.deepEqual(patch, original);
  assert.deepEqual(current, getConfig());
  assert.deepEqual(plan.providerKeys, { first: intent.apiKey, other: 'unrelated-catalog' });
  assert.equal(plan.providers[0].apiKey, '');
  assert.equal(plan.providers[1].apiKey, 'unrelated-inline');
  assert.equal(plan.api.model, 'replacement');
  assert.equal(plan.dailyMoments.writer.model, 'example');
  const rename = t.mock.method(fs, 'renameSync');
  const write = t.mock.method(fs, 'writeFileSync');
  scheduleConfigSave();
  const actual = updateConfig(combined, protectedOptions);
  t.mock.timers.tick(1500);
  assert.equal(rename.mock.callCount(), 1);
  assert.equal(write.mock.callCount(), 1);
  assert.equal(getConfigGeneration(), initial.generation + 1);
  assert.deepEqual(actual, plan);
  assert.equal(fs.readFileSync(CONFIG_FILE, 'utf8'), JSON.stringify(plan, null, 2));
  assert.deepEqual(readConfigSnapshot().config, plan);
});

test('pure plan and update agree for replacements, admin, bad rules, pinning and per-group overrides', () => {
  const samples = [
    [{ api: { modelPrices: { __replace__: {} } } }, true],
    [{ api: { fallback: { enabled: true, model: 'fixture', baseUrl: other } } }, false],
    [{ api: { fallback: { enabled: true, baseUrl: other, model: 'fixture', apiKey: 'dedicated' } } }, true],
    [{ api: { fallback: { baseUrl: first, apiKey: '******' } } }, false],
    [{ admin: { ownerUin: '12345' }, autoUpdate: { __replace__: { enabled: true } } }, true],
    [{ admin: { __replace__: {} } }, false],
    [{ store: { __replace__: { blacklistKeywords: ['re:(a+)+'] } } }, false],
    [{ store: { contextSliderPos: 0, groupSliderPos: { 2: 0 } } }, true],
    [{ tts: null, imageGen: null, asr: [] }, true],
    [{ dailyMoments: { writer: { mode: 'follow' } } }, true],
    [{ dailyMoments: { writer: { mode: 'fixed', model: '' } } }, false]
  ];
  for (const [patch, valid] of samples) {
    const initial = before();
    if (valid) {
      const plan = planConfigUpdate(getConfig(), patch);
      assert.deepEqual(before(), initial);
      assert.deepEqual(updateConfig(patch), plan);
      assert.equal(readConfigSnapshot().diskText, JSON.stringify(plan, null, 2));
    } else {
      assert.throws(() => planConfigUpdate(getConfig(), patch), { httpStatus: 400 });
      assert.throws(() => updateConfig(patch, protectedOptions), { httpStatus: 400 });
      assert.deepEqual(before(), initial);
    }
  }
});

test('unknown ids rejected by the existing endpoint incur no save or audit, even after debounce', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const initial = before();
  let handler;
  const unused = () => assert.fail('unexpected side effect');
  const router = { add(method, url, callback) { if (url === '/api/providers/set-key') handler = callback; } };
  registerProviderRoutes(router, {
    json: (_, status, result) => ({ status, result }), readBody: req => req, getConfig, auditWrite: unused,
    keyEndpointAllowed: () => true, storedKeyAllowedFor: unused, sanitizeProvider: unused, log: {},
    asrInstallSnapshot: unused, removeLocalAsrFiles: unused, startAsrInstall: unused, getAsrRunning: unused
  });
  for (const providerId of ['unknown', 'constructor', '__proto__', '__replace__', '', ' first']) {
    for (const apiKey of ['', '******', 'never-persist-this']) {
      const response = await handler({ providerId, apiKey }, {});
      assert.equal(response.status, 404);
      assert.equal(JSON.stringify(response).includes('never-persist-this'), false);
    }
  }
  t.mock.timers.tick(1500);
  assert.deepEqual(before(), initial);
});

test('ownership is checked on the effective section and cannot be spoofed with an id or raw map', () => {
  const initial = before();
  const current = baseline();
  for (const [patch, key, input = current] of [
    [{ api: {} }, { ...intent, providerId: 'missing' }],
    [{ api: {} }, { ...intent, providerId: 'other' }],
    [{ api: {} }, { ...intent, apiKey: '******' }],
    [{ api: {} }, { ...intent, extra: 1 }],
    [{ api: { provider: 'other' } }, intent],
    [{ api: { apiKey: 'duplicate' } }, intent],
    [{ api: { baseUrl: other } }, intent],
    [{ api: { __replace__: { provider: 'first', baseUrl: other } } }, intent],
    [{ api: {} }, intent, { ...current, providers: [] }],
    [{ api: {} }, intent, { ...current, providers: [...current.providers, current.providers[0]] }],
    [{ api: {} }, intent, { ...current, api: { ...current.api, baseUrl: other } }],
    [{ api: {}, providerKeys: {} }, null],
    [{ api: {}, providers: [] }, intent],
    [{ api: { baseUrl: other } }, null]
  ]) {
    assert.throws(() => withProviderKeyIntent(input, patch, key), { httpStatus: 400 });
  }
  const manual = { api: { apiKey: 'manual' } };
  assert.deepEqual(withProviderKeyIntent(DEFAULT_CONFIG, manual), manual);
  assert.deepEqual(before(), initial);
});

test('protected writes refuse externally replaced, deleted or unreadable configuration without backup', () => {
  const initial = before();
  const raw = fs.readFileSync(CONFIG_FILE, 'utf8');
  try {
    fs.unlinkSync(CONFIG_FILE);
    assert.throws(readConfigSnapshot, { httpStatus: 409 });
    assert.throws(() => updateConfig({}, protectedOptions), { httpStatus: 409 });
    fs.mkdirSync(CONFIG_FILE);
    assert.throws(readConfigSnapshot, { httpStatus: 503 });
    fs.rmdirSync(CONFIG_FILE);
    fs.writeFileSync(CONFIG_FILE, raw + '\n');
    assert.throws(readConfigSnapshot, { httpStatus: 409 });
    assert.throws(() => updateConfig({}, { ...protectedOptions, force: true }), { httpStatus: 409 });
    assert.equal(fs.readFileSync(CONFIG_FILE, 'utf8'), raw + '\n');
  } finally {
    fs.writeFileSync(CONFIG_FILE, raw);
  }
  assert.deepEqual(before(), initial);
});

test('external write while flushing the temporary file wins, no draft key or backup remains', t => {
  const initial = before();
  const raw = fs.readFileSync(CONFIG_FILE, 'utf8');
  const write = fs.writeFileSync;
  const spy = t.mock.method(fs, 'writeFileSync', (...args) => {
    write(...args);
    write(CONFIG_FILE, raw + '\n');
  });
  const patch = withProviderKeyIntent(getConfig(), { api: { model: 'new' } }, { ...intent, apiKey: 'late' });
  assert.throws(() => updateConfig(patch, protectedOptions), { httpStatus: 409 });
  assert.equal(spy.mock.callCount(), 1);
  assert.equal(fs.readFileSync(CONFIG_FILE, 'utf8'), raw + '\n');
  write(CONFIG_FILE, raw);
  assert.deepEqual(before(), initial);
});

test('temporary write and rename faults do not leave a credential in memory or beside config.json', t => {
  const initial = before();
  const patch = withProviderKeyIntent(getConfig(), { api: { model: 'new' } }, { ...intent, apiKey: 'never-store' });
  for (const method of ['writeFileSync', 'renameSync']) {
    const original = fs[method];
    const spy = t.mock.method(fs, method, (...args) => {
      if (method === 'writeFileSync') original(...args);
      throw new Error('fixture failure');
    });
    assert.throws(() => updateConfig(patch, protectedOptions), /fixture failure/);
    spy.mock.restore();
    assert.deepEqual(before(), initial);
  }
});

test('a listener failure after protected commit cannot turn it into a misleading failed save', t => {
  let warnings = 0;
  let observed = 0;
  t.after(onTimeControlChange(() => { throw new Error('do not export this'); }));
  t.after(onTimeControlChange(() => { observed++; }));
  const updated = updateConfig({ timeControl: { enabled: true } }, {
    ...protectedOptions, onTimeControlWarning: () => { warnings++; }
  });
  assert.equal(updated.timeControl.enabled, true);
  assert.equal(observed, 1);
  assert.equal(warnings, 1);
  assert.equal(readConfigSnapshot().diskText, JSON.stringify(updated, null, 2));
});

test('clearing via dedicated command cannot bring back an obsolete inline key', () => {
  setRuntimeConfig(baseline());
  assert.equal(setProviderKey('first', '').apiKey, '');
  const { config } = readConfigSnapshot();
  assert.equal(config.providers[0].apiKey, '');
  assert.equal(config.providers[1].apiKey, 'unrelated-inline');
  assert.deepEqual(config.providerKeys, { other: 'unrelated-catalog' });
});
