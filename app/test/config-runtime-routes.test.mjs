// Real file round trip, fake subsystem boundaries. No HTTP, plugins or QQ connections.
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-config-runtime-'));
process.env.QQ_AGENT_DATA_DIR = dir;
const { DEFAULT_CONFIG, getConfig, reloadConfig, updateConfig, getConfigConflict } =
  await import('../src/core/config.js');
const { registerConfigRoutes } = await import('../src/console/routes/config.js');
const file = path.join(dir, 'config.json');
const writeDisk = (cfg) => fs.writeFileSync(file, JSON.stringify(cfg));
beforeEach(() => {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.api.priceRemoteUrl = 'off';
  cfg.proactive.enabled = false;
  cfg.admin.ownerUin = '';
  cfg.persona.templateId = '';
  cfg.persona.roleText = 'Original custom card';
  cfg.timeControl.enabled = false;
  writeDisk(cfg);
  reloadConfig();
  updateConfig({});
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const timers = ['dailyMoments', 'lifeFeed', 'qzoneInteractions', 'groupDigest', 'adminBriefing'];
function harness(extra = {}) {
  const calls = [];
  const routes = new Map();
  const record = (name) => () => { calls.push(name); };
  const noop = () => {};
  const deps = {
    getConfig, updateConfig, getConfigConflict, dataDir: dir,
    readBody: async (req) => req.body, json: (_, status, body) => ({ status, body }),
    safeConfigWithAsrStatus: () => ({ safe: true }), getBoundServerHost: () => '127.0.0.1',
    stableJson: JSON.stringify, log: noop, configLog: noop, mcpLog: noop,
    auditWrite: noop, emit: (name) => calls.push(name),
    store: {
      listChats: () => { calls.push('scan'); return ['group:10', 'group:20', 'private:10']; },
      closeConversationThread: (key, why) => { calls.push(key + '/' + why); return true; },
      setMaxPerChat: record('history'), setSynchronous: record('sqlite')
    },
    sessions: { setPersistIntervalMs: record('interval'), setStoragePolicy: record('policy') },
    orchestrator: {
      startProactiveLoop: record('start'), stopProactiveLoop: record('stop'), enforceChatControl: noop
    },
    ...Object.fromEntries(timers.map(k => [k, { reconfigure: record(k) }])),
    pluginRegistry: { reconfigure: record('plugins') }, mcpManager: { reload: record('mcp') },
    syncIncidentPilot: record('incident'), syncIdentityPilot: record('identity'),
    syncSlangPilot: record('slang'), ...extra
  };
  registerConfigRoutes({ add: (verb, url, fn) => routes.set(verb + ' ' + url, fn) }, deps);
  const send = (url, body) => routes.get('POST ' + url)({ url, body }, {});
  const save = async (body) => {
    if (!Object.hasOwn(body.api || {}, 'priceRemoteUrl') && !body.api?.baseUrl && !body.providers && !body.api?.__replace__
      && !Object.hasOwn(body.api || {}, 'provider')) return send('/api/config', body);
    const headers = {};
    await routes.get('GET /api/config')({}, { setHeader(k,v) { headers[k.toLowerCase()] = v; } });
    return routes.get('POST /api/config')({ url: '/api/config', headers, body }, {});
  };
  const reload = (body) => {
    writeDisk({ ...getConfig(), ...body });
    return send('/api/config/reload', {});
  };
  return { calls, save, reload, send };
}

for (const action of ['save', 'reload']) {
  test(action + ' reschedules all six timers on a time-only change', async () => {
    const h = harness();
    const result = await h[action]({ timeControl: { ...getConfig().timeControl, enabled: true } });
    assert.equal(result.status, 200);
    assert.equal(getConfig().timeControl.enabled, true);
    assert.deepEqual(h.calls.filter(x => ['stop', 'start', ...timers].includes(x)), ['stop', ...timers]);
    h.calls.length = 0;
    await h[action]({ timeControl: getConfig().timeControl });
    assert.deepEqual(h.calls.filter(x => ['stop', 'start', ...timers].includes(x)), []);
  });

  test(action + ' updates only affected schedules, once each', async () => {
    const h = harness();
    const { status } = await h[action]({
      proactive: { ...getConfig().proactive, enabled: true },
      admin: { ...getConfig().admin, ownerUin: '10001' }
    });
    assert.equal(status, 200);
    assert.deepEqual(h.calls.filter(x => ['stop', 'start', ...timers].includes(x)), ['start', 'adminBriefing']);
  });

  test(action + ' leaves unrelated sessions and SQLite settings alone', async () => {
    const h = harness();
    assert.equal((await h[action]({ api: { ...getConfig().api, temperature: 0.42 } })).status, 200);
    assert.deepEqual(h.calls, ['status']);
  });

  test(action + ' closes only threads whose effective conversation mode changes', async () => {
    const h = harness();
    const conversation = { ...getConfig().conversation, unifiedMode: false, groupModes: { 10: 'threaded' } };
    assert.equal((await h[action]({ conversation })).status, 200);
    assert.deepEqual(h.calls, ['scan', 'group:10/mode-changed', 'chat-update', 'status']);
    h.calls.length = 0;
    await h[action]({ conversation: { ...conversation, threadTtlMs: 1200000 } });
    assert.deepEqual(h.calls, ['status']);
  });
}

test('storage settings update only the relevant runtime methods', async () => {
  const h = harness();
  await h.save({ store: { sessionPersistMs: 5000 } });
  assert.deepEqual(h.calls, ['interval', 'status']);
  h.calls.length = 0;
  await h.reload({ store: {
    ...getConfig().store, sqliteSynchronous: 'NORMAL', maxMessagesPerChat: 1200,
    sessionCompressAfterDays: 20, sessionMaxTotalMb: 500
  } });
  assert.deepEqual(h.calls, ['history', 'sqlite', 'policy', 'status']);
});

test('role updates reconfigure identity without reindexing or scanning conversations', async () => {
  const sync = [];
  const h = harness({ syncIdentityPilot: options => sync.push(options) });
  const card = { ...getConfig().persona, roleText: 'Updated persona for a test' };
  const { status } = await h.save({ persona: card });
  assert.equal(status, 200);
  assert.deepEqual(h.calls, ['status']);
  assert.deepEqual(sync, [{ reindex: false, reconfigure: true }]);
  await h.save({ persona: structuredClone(getConfig().persona) });
  assert.equal(sync.length, 1);
  await h.reload({ allow: { ...getConfig().allow, groups: ['101'] } });
  assert.deepEqual(sync.at(-1), { reindex: true, reconfigure: true });
});

test('only one queued save can reach the runtime while an earlier save waits for MCP', async () => {
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const h = harness({ mcpManager: { reload() { entered.resolve(); return gate.promise; } } });
  const first = h.save({ mcp: {}, api: { temperature: 0.24 } });
  await entered.promise;
  const second = h.save({ api: { temperature: 0.45 } });
  const badChain = h.send('/api/model-replacement', {});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(getConfig().api.temperature, 0.24);
  assert.deepEqual(h.calls, []);
  gate.resolve();
  assert.deepEqual((await Promise.all([first, second, badChain])).map(r => r.status), [200, 200, 400]);
  assert.equal(getConfig().api.temperature, 0.45);
  assert.deepEqual(h.calls, ['status', 'status']);
});

test('read latest config after an async subsystem call, including on failure', async () => {
  for (const fail of [true, false]) {
    let writes = 0;
    const h = harness({
      updateConfig(...args) { writes++; return updateConfig(...args); },
      safeConfigWithAsrStatus: (cfg) => ({ current: cfg.api.temperature }),
      async syncIdentityPilot() {
        await Promise.resolve();
        updateConfig({ api: { temperature: fail ? 0.45 : 0.46 } });
        if (fail) throw new Error('synthetic startup failure');
      }
    });
    const r = await h.save({ persona: { roleText: fail ? 'one' : 'two' } });
    assert.equal(r.status, fail ? 500 : 200);
    assert.deepEqual(r.body.config, { current: fail ? 0.45 : 0.46 });
    assert.equal(writes, 1, 'an older failure must not revert over a newer save');
    if (fail) assert.doesNotMatch(r.body.error, /已恢复为关闭/);
  }
});

test('disk reload continues after failed modules without writing back to disk', async () => {
  const h = harness({
    mcpManager: { async reload() { throw new Error('offline'); } },
    syncIdentityPilot: async () => { throw new Error('index'); },
    updateConfig: () => assert.fail('reload must not write back')
  });
  const next = {
    mcp: { ...getConfig().mcp, enabled: !getConfig().mcp.enabled },
    persona: { ...getConfig().persona, roleText: 'reloaded card' }
  };
  const r = await h.reload(next);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.config, { safe: true });
  assert.deepEqual(r.body.warnings, ['MCP 重载失败：offline', '统一身份库重排失败：index']);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).persona.roleText, 'reloaded card');
});

test('rejected writes and invalid remote reloads have no runtime effects', async () => {
  const h = harness({ getBoundServerHost: () => '0.0.0.0' });
  const snapshot = fs.readFileSync(file, 'utf8');
  assert.equal((await h.save({ server: { __replace__: {} } })).status, 409);
  assert.equal(fs.readFileSync(file, 'utf8'), snapshot);
  assert.equal((await h.reload({ server: { ...getConfig().server, token: '' } })).status, 409);
  assert.deepEqual(h.calls, []);
});

test('a slow MCP reconnect cannot close threads created under the new mode', async () => {
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const existing = ['group:10'];
  const closed = [];
  const h = harness({
    mcpManager: { reload() { entered.resolve(); return gate.promise; } },
    store: {
      listChats: () => existing.slice(),
      closeConversationThread(key) { closed.push(key); return true; }
    }
  });
  const saving = h.save({ conversation: { mode: 'threaded' }, mcp: {} });
  await entered.promise;
  const whenConnecting = closed.slice();
  existing.push('group:20');
  gate.resolve();
  assert.equal((await saving).status, 200);
  assert.deepEqual(closed, ['group:10']);
  assert.deepEqual(whenConnecting, closed);
});

test('a failed save does not leave the queue locked or apply a partial runtime', async () => {
  let first = true;
  const h = harness({
    updateConfig(patch, options) {
      if (first) {
        first = false;
        throw new Error('synthetic write failure');
      }
      return updateConfig(patch, options);
    }
  });
  const failure = assert.rejects(h.save({ timeControl: { enabled: true } }), /synthetic write failure/);
  const success = h.save({ store: { sessionPersistMs: 5000 } });
  await failure;
  assert.equal((await success).status, 200);
  assert.deepEqual(h.calls, ['interval', 'status']);
  assert.equal(getConfig().timeControl.enabled, false);
});

test('inactive group overrides do not trigger a scan, a global change preserves pinned groups', async () => {
  const h = harness();
  await h.save({ conversation: { unifiedMode: true, groupModes: { 10: 'legacy' } } });
  assert.deepEqual(h.calls, ['status']);
  h.calls.length = 0;
  await h.save({ conversation: { mode: 'threaded', unifiedMode: false, groupModes: { 10: 'legacy' } } });
  assert.deepEqual(h.calls, ['scan', 'group:20/mode-changed', 'private:10/mode-changed', 'chat-update', 'status']);
});

test('an earlier MCP wait cannot transfer rollback authority to a newer writer', async () => {
  let writes = 0;
  const h = harness({
    updateConfig(...args) { writes++; return updateConfig(...args); },
    mcpManager: { async reload() { updateConfig({ api: { temperature: 0.35 } }); } },
    syncIdentityPilot: async () => { throw new Error('synthetic failure'); }
  });
  const r = await h.save({ mcp: {}, persona: { roleText: 'new card' } });
  assert.equal(r.status, 500);
  assert.equal(writes, 1);
  assert.equal(getConfig().api.temperature, 0.35);
  assert.doesNotMatch(r.body.error, /已恢复为关闭/);
});

test('the committed price setting applies even when identity refresh fails', async () => {
  const { priceFeedStatus } = await import('../src/pricing/price-feed.js');
  const h = harness({ syncIdentityPilot: async () => { throw new Error('synthetic failure'); } });
  const r = await h.save({ api: { priceRemoteUrl: 'disabled' }, persona: { roleText: 'new card' } });
  assert.equal(r.status, 500);
  assert.equal(getConfig().api.priceRemoteUrl, 'disabled');
  assert.equal(priceFeedStatus().url, 'disabled');
  assert.equal(priceFeedStatus().enabled, false);
  assert.equal(r.body.committed, true);
  assert.equal(r.body.code, 'CONFIG_RUNTIME');
  assert.equal(Object.hasOwn(r.body, 'config'), false);
  assert.doesNotMatch(JSON.stringify(r.body), /synthetic failure/);
});

test('changing only the daily writer does not restart the scheduler or change the global model', async () => {
  const h = harness();
  const api = structuredClone(getConfig().api);
  const writer = { mode: 'fixed', model: 'draft-only', thinking: 'on' };
  assert.equal((await h.save({ dailyMoments: { writer } })).status, 200);
  assert.deepEqual(getConfig().api, api);
  assert.equal(getConfig().dailyMoments.writer.model, 'draft-only');
  assert.deepEqual(h.calls, ['status']);
  assert.equal((await h.save({ dailyMoments: { enabled: true } })).status, 200);
  assert.ok(h.calls.includes('dailyMoments'));
});

test('a stale picker cannot move the catalog key through legacy config save', async () => {
  const h = harness();
  const first = 'https://service.invalid/One';
  const last = 'https://service.invalid/Two';
  const providers = [{ id: 'left', baseURL: first }, { id: 'right', baseURL: last }];
  updateConfig({ api: { provider: 'left', baseUrl: first }, providers, providerKeys: { left: 'fixture-left', right: 'fixture-right' } });
  const before = fs.readFileSync(file);
  for (const patch of [
    { api: { provider: 'right', baseUrl: first } },
    { api: { __replace__: { provider: 'left', baseUrl: first.toLowerCase() } } },
    { providers: [{ id: 'left', baseURL: last }] }
  ]) {
    assert.equal((await h.save(patch)).status, 409);
    assert.ok(fs.readFileSync(file).equals(before));
    assert.deepEqual(h.calls, []);
  }
  assert.equal((await h.save({ api: { provider: 'right', baseUrl: last } })).status, 200);
});

for (const [oldMode, oldPaused, newMode, newPaused] of [
  ['active', true, 'active', false],
  ['active', false, 'active', true],
  ['observe', false, 'active', false],
  ['active', true, 'observe', true]
]) {
  test('reject hot reload changing control axes: ' + [oldMode, oldPaused, newMode, newPaused].join(' '), async () => {
    updateConfig({ runtime: { mode: oldMode, paused: oldPaused } });
    const h = harness();
    const before = getConfig();
    const reply = await h.reload({ runtime: { mode: newMode, paused: newPaused } });
    assert.equal(reply.status, 409);
    assert.equal(reply.body.code, 'CONFIG_RELOAD_REJECTED');
    assert.equal(getConfig(), before);
    assert.deepEqual(h.calls, []);
    assert.throws(() => updateConfig({}, { protectedWrite: true }), { code: 'CONFIG_CONFLICT' });
    assert.equal(JSON.parse(fs.readFileSync(file)).runtime.paused, newPaused);
  });
}

test('hot reload validates the actual replacement and rejects disk races without accepting a new baseline', async t => {
  const h = harness();
  const original = getConfig();
  const malformed = [
    { __replace__: { mode: 'active', paused: false } }, { paused: 'false' }, { mode: 'auto' }
  ];
  for (const runtime of malformed) {
    const res = await h.reload({ runtime });
    assert.equal(res.status, 409);
    assert.deepEqual(h.calls, []);
    assert.ok(getConfig() === original);
  }
  const read = fs.readFileSync;
  let seen = false;
  const swap = t.mock.method(fs, 'readFileSync', (name, ...args) => {
    const raw = read(name, ...args);
    if (name === file && !seen) {
      seen = true;
      writeDisk({ ...original, runtime: { mode: 'active', paused: false } });
    }
    return raw;
  });
  const result = await h.reload({ api: { ...original.api, temperature: 0.482 } });
  swap.mock.restore();
  assert.ok(seen);
  assert.equal(result.status, 409);
  assert.ok(getConfig() === original);
  assert.deepEqual(h.calls, []);
  assert.throws(() => updateConfig({}, { protectedWrite: true }), { code: 'CONFIG_CONFLICT' });
  assert.equal((await h.reload({ api: { ...original.api, temperature: 0.482 } })).status, 200);
  assert.equal(getConfig().api.temperature, 0.482);
});

test('hot reload never echoes a broken config or invokes the migration backup path', async () => {
  const h = harness();
  const before = fs.readdirSync(dir);
  fs.writeFileSync(file, '{"secret":"sentinel-reload-body",INVALID}');
  const rejected = await h.send('/api/config/reload', {});
  assert.equal(rejected.status, 409);
  assert.doesNotMatch(JSON.stringify(rejected), /sentinel|secret|INVALID|\.json/);
  assert.deepEqual(fs.readdirSync(dir), before);
  assert.deepEqual(h.calls, []);
});
