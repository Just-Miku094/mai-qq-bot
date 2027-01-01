import assert from 'node:assert/strict';
import { test, beforeEach, after } from 'node:test';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'search-devices-'));
process.env.QQ_AGENT_DATA_DIR = dir;
const { DEFAULT_CONFIG, getConfig, getConfigGeneration, updateConfig, getConfigConflict } = await import('../src/core/config.js');
const { registerSearchRoutes } = await import('../src/console/routes/search.js');
const { registerConfigRoutes } = await import('../src/console/routes/config.js');
const { sanitizeConfigSecrets } = await import('../src/core/secret-keys.js');
const file = path.join(dir, 'config.json');
const catalog = '/api/search-providers';
const general = '/api/web-search/test';
const custom = catalog + '/test';
const selectA = 'custom:custom-a';
const a = { id: 'custom-a', name: 'A', baseUrl: 'https://a.invalid/Tenant', apiKey: randomUUID() };
const b = { id: 'b', name: 'B', baseUrl: 'https://b.invalid/path', type: 'openai', apiKey: randomUUID() };
const addition = { baseUrl: 'https://c.invalid/path', type: 'openai', apiKey: randomUUID() };
const legacy = { baseUrl: 'https://old.invalid/test', apiKey: randomUUID() };
const ws = () => getConfig().webSearch;
const disk = () => JSON.parse(fs.readFileSync(file, 'utf8')).webSearch;
const tick = () => new Promise(resolve => setImmediate(resolve));
const snapshot = () => JSON.stringify([getConfigGeneration(), fs.readFileSync(file, 'utf8'), getConfig(), fs.readdirSync(dir)]);
const intact = before => assert.ok(before === snapshot(), 'rejected operation changed config, disk, backup or generation');
const noop = () => {};
function stale(r) {
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'CONFIG_STALE');
}
function safe(r) {
  const value = JSON.stringify(r);
  assert.ok([a,b,addition,legacy].every(row => !value.includes(row.apiKey)), 'unexpected key in response');
}
function setup(overrides = {}) {
  const routes = new Map();
  const router = { add(method, name, handler) { routes.set(method + ' ' + name, handler); } };
  const writes = [];
  const events = [];
  const record = () => events.push(1);
  const deps = {
    getConfig, getConfigConflict, json: (_, status, body) => ({ status, body }), readBody: async req => req.body,
    updateConfig(patch, options) { writes.push(options?.protectedWrite === true); return updateConfig(patch, options); },
    safeConfigWithAsrStatus: sanitizeConfigSecrets, emit: record, auditWrite: record,
    getBoundServerHost: noop, stableJson: JSON.stringify, dataDir: dir, log: noop, mcpLog: noop, configLog: noop,
    store: { listChats: () => [] }, sessions: {}, orchestrator: {}, pluginRegistry: {}, mcpManager: {},
    syncIncidentPilot: record, syncIdentityPilot: record, syncSlangPilot: record,
    dailyMoments: {}, lifeFeed: {}, qzoneInteractions: {}, groupDigest: {}, adminBriefing: {}, ...overrides
  };
  registerSearchRoutes(router, deps);
  registerConfigRoutes(router, deps);
  async function call(token, method, url, body, flags = {}) {
    const req = { headers: token === undefined ? {} : { 'x-config-revision': token }, url, body, ...flags };
    const res = { setHeader(k, v) { this[k.toLowerCase()] = v; } };
    const response = await routes.get(method + ' ' + url.split('?')[0])(req, res);
    safe(response);
    return { ...response, revision: res['x-config-revision'] };
  }
  const read = async () => (await call(undefined, 'GET', '/api/config')).revision;
  return { call, read, events, writes };
}
beforeEach(() => {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.webSearch = { ...cfg.webSearch, provider: selectA, providers: [a, b], custom: legacy };
  updateConfig(cfg, { force: true });
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('search / deleting the active item survives a second-write fault without a dangling selection', async t => {
  let writes = 0;
  let protectedCount = 0;
  const { read, call } = setup({
    updateConfig(patch, options) {
      if (++writes === 2) throw new Error('second write');
      if (options?.protectedWrite) protectedCount++;
      return updateConfig(patch, options);
    }
  });
  const rename = t.mock.method(fs, 'renameSync');
  const gen = getConfigGeneration();
  const result = await call(await read(), 'DELETE', catalog, { id: a.id });
  const dangling = disk().provider === selectA && !disk().providers.some(p => p.id === a.id);
  t.diagnostic('attempts=' + writes + ' dangling=' + dangling + ' protected=' + protectedCount);
  assert.equal(dangling, false);
  assert.equal(result.status, 200);
  assert.equal(result.body.deletedId, a.id);
  assert.equal(result.body.selected, 'bing');
  assert.equal(ws().provider, 'bing');
  assert.equal(disk().provider, 'bing');
  assert.equal(ws().providers.length, 1);
  assert.equal(writes, 1);
  assert.equal(protectedCount, 1);
  assert.equal(rename.mock.callCount(), 1);
  assert.equal(getConfigGeneration(), gen + 1);
});

test('search / add with explicit selection, add only, update with mask, remove inactive, each replace once', async t => {
  const { call, read, writes } = setup();
  const rename = t.mock.method(fs, 'renameSync');
  const gen = getConfigGeneration();
  const added = await call(await read(), 'POST', catalog, { ...addition, select: true });
  assert.equal(added.status, 200);
  const selected = 'custom:' + added.body.provider.id;
  assert.equal(ws().provider === selected && disk().provider === selected, true);
  assert.equal(added.body.selected === selected, true);
  assert.ok(added.body.provider.hasApiKey && !Object.hasOwn(added.body.provider, 'apiKey'));
  assert.equal((await call(await read(), 'POST', catalog, { baseUrl: 'https://d.invalid' })).status, 200);
  assert.equal(ws().provider === selected, true);
  const replaced = await call(await read(), 'POST', catalog, { ...a, name: 'renamed', apiKey: '******' });
  assert.equal(replaced.status, 200);
  assert.equal(replaced.body.provider.id, a.id);
  assert.ok(ws().providers[0].name === 'renamed' && ws().providers[0].apiKey === a.apiKey);
  assert.equal((await call(await read(), 'DELETE', catalog, { id: b.id })).status, 200);
  assert.equal(disk().provider === selected, true);
  assert.deepEqual(writes, [true, true, true, true]);
  assert.equal(getConfigGeneration(), gen + 4);
  assert.equal(rename.mock.callCount(), 4);
  const list = (await call(undefined, 'GET', catalog)).body.providers;
  assert.ok(list.every(p => typeof p.hasApiKey === 'boolean' && !Object.hasOwn(p, 'apiKey')));
});

test('search / missing and ambiguous ids, duplicate targets and non-boolean selection do not write', async () => {
  const { call, read, writes } = setup();
  for (const entries of [[a, b], [a, a], [a, { ...a, id: 'x' }], [{ ...a, id: '' }, b]]) {
    updateConfig({ webSearch: { providers: entries } });
    const before = snapshot();
    const rev = await read();
    for (const id of ['', 'missing', [a.id], ...(entries[0] === entries[1] ? [a.id] : [])]) {
      assert.equal((await call(rev, 'DELETE', catalog, { id })).status, 400);
    }
    const body = entries[1] === b ? { ...addition, select: 'true' } : { baseUrl: a.baseUrl };
    assert.equal((await call(rev, 'POST', catalog, body)).status, 400);
    intact(before);
  }
  assert.equal(writes.length, 0);
});

test('search / stale devices, foreign and preview revisions, late uploads and stopped work never write', async () => {
  let stop = false;
  const { call, read, writes, events } = setup({ isStopping: () => stop });
  const left = await read();
  const right = await read();
  assert.ok(left && right && left !== right);
  const preview = await call(left, 'POST', '/api/config/preview', {
    section: 'api', patch: { api: { temperature: 0.7 } }, revision: left
  });
  assert.equal(preview.status, 200);
  const slow = Promise.withResolvers();
  const pending = call(left, 'DELETE', catalog, slow.promise);
  await tick();
  const changed = call(right, 'POST', catalog, { ...b, name: 'changed' });
  await tick();
  const finished = ws().providers[1].name === 'changed';
  slow.resolve({ id: a.id });
  assert.equal((await changed).status, 200);
  stale(await pending);
  assert.ok(finished, 'upload held the write queue');
  updateConfig({ webSearch: { providers: [a, b] } });
  const before = snapshot();
  for (const token of [left, right, undefined, 'bad', await setup().read(), preview.body.revision]) {
    stale(await call(token, 'POST', catalog + '?force=1', addition));
    stale(await call(token, 'DELETE', catalog, { id: a.id }));
  }
  const rev = await read();
  assert.equal((await call(rev, 'DELETE', catalog, { id: a.id }, { aborted: true })).status, 503);
  const late = Promise.withResolvers();
  const flight = call(rev, 'POST', catalog, late.promise);
  stop = true;
  late.resolve(addition);
  assert.equal((await flight).status, 503);
  assert.equal(events.length, 0);
  assert.deepEqual(writes, [true]);
  intact(before);
});

test('search / queue head rechecks after a concurrent runtime refresh', async () => {
  const hold = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const { call, read } = setup({ mcpManager: { reload() { entered.resolve(); return hold.promise; } } });
  const first = call(await read(), 'POST', '/api/config', { mcp: {} });
  await entered.promise;
  const second = call(await read(), 'DELETE', catalog, { id: a.id });
  await tick();
  const waiting = ws().providers.length === 2;
  updateConfig({ webSearch: { provider: 'bing' } });
  hold.resolve();
  assert.equal((await first).status, 200);
  assert.ok(waiting);
  stale(await second);
  assert.equal(ws().providers.length, 2);
});

test('search / disk drift during flush and failed rename leave memory, generation and backups intact', async t => {
  const { call, read, events } = setup();
  const rev = await read();
  const before = snapshot();
  const original = fs.readFileSync(file);
  const rename = t.mock.method(fs, 'renameSync', () => { throw new Error('simulated storage error'); });
  const failed = await call(rev, 'POST', catalog, { ...b, name: 'new', select: true });
  rename.mock.restore();
  assert.equal(failed.status, 500);
  intact(before);
  const write = fs.writeFileSync;
  const flush = t.mock.method(fs, 'writeFileSync', (name, ...args) => {
    write(name, ...args);
    if (String(name).startsWith(file + '.')) write(file, original.toString() + ' ');
  });
  try {
    stale(await call(rev, 'DELETE', catalog + '?force=1', { id: a.id }));
    assert.ok(fs.readFileSync(file, 'utf8') === original.toString() + ' ');
    stale(await call(rev, 'POST', catalog, addition));
  } finally {
    flush.mock.restore();
    write(file, original);
  }
  intact(before);
  assert.equal(events.length, 0);
});

test('search / generic save restores keys by id and target across reorder and section replacement', async () => {
  const { call, read } = setup();
  const view = sanitizeConfigSecrets({ webSearch: ws() }).webSearch;
  const body = { webSearch: { __replace__: { ...view, providers: view.providers.slice().reverse() } } };
  assert.equal((await call(await read(), 'POST', '/api/config', body)).status, 200);
  assert.ok(disk().providers[0].apiKey === b.apiKey && disk().providers[1].apiKey === a.apiKey);
  assert.ok(disk().custom.apiKey === legacy.apiKey);
  const replacement = { ...a, baseUrl: addition.baseUrl, apiKey: addition.apiKey };
  const next = { webSearch: { providers: [replacement, b] } };
  assert.equal((await call(await read(), 'POST', '/api/config', next)).status, 200);
  assert.ok(disk().providers[0].apiKey === addition.apiKey);
});

test('search / reused id cannot forward an existing key to a changed endpoint or adapter', async t => {
  const { call, read, writes, events } = setup();
  const token = await read();
  const before = snapshot();
  const masked = sanitizeConfigSecrets({ webSearch: ws() }).webSearch.providers[0];
  const wrong = { ...masked, baseUrl: addition.baseUrl };
  const moved = await call(token, 'POST', '/api/config', { webSearch: { providers: [wrong, b] } });
  t.diagnostic('old-key-reached-new-target=' + ws().providers.some(p => p.baseUrl === addition.baseUrl && p.apiKey === a.apiKey));
  assert.equal(moved.status, 400);
  for (const entry of [
    { ...masked, type: 'bing' }, { ...wrong, apiKey: '******' }, { ...wrong, apiKey: a.apiKey },
    { ...wrong, apiKey: b.apiKey }, { ...wrong, apiKey: legacy.apiKey }, { ...wrong, type: ['openai'] },
    { ...wrong, baseUrl: [addition.baseUrl] }, { ...masked, id: '' }, b, null
  ]) {
    const body = { webSearch: { __replace__: { providers: [entry, b] } }, ui: { refreshMs: 9000 } };
    assert.equal((await call(token, 'POST', '/api/config?force=1', body)).status, 400);
  }
  assert.equal((await call(token, 'POST', catalog, { ...addition, apiKey: b.apiKey })).status, 400);
  assert.equal((await call(token, 'POST', '/api/config', { webSearch: { custom: { baseUrl: addition.baseUrl } } })).status, 400);
  assert.equal((await call(token, 'POST', '/api/config', { webSearch: { providers: [b] } })).status, 400);
  assert.equal(writes.length + events.length, 0);
  intact(before);
});

function fakeSearch(t, pending) {
  const hits = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    const entry = [a,b,legacy].find(p => p.baseUrl === String(url));
    hits.push(entry === legacy ? 'legacy' : entry && opts.headers.authorization === 'Bearer ' + entry.apiKey ? entry.id : 'wrong');
    if (pending) await pending;
    return Response.json({ results: [{ title: 'fixture', url: 'https://result.invalid' }] });
  });
  return hits;
}
for (const [route, body] of [[custom, { providerId: selectA }], [general, { query: 'test' }]]) {
  test('search / bound probe rejects stale and removed targets without legacy fallback ' + route, async t => {
    const hits = fakeSearch(t);
    const { read, call } = setup();
    const left = await read();
    const right = await read();
    const valid = await call(right, 'POST', route, body);
    assert.equal(valid.status, 200);
    assert.equal(valid.body.result?.ok ?? valid.body.ok, true);
    assert.deepEqual(hits, [a.id]);
    hits.length = 0;
    updateConfig({ webSearch: { providers: [b] } });
    const expired = await call(left, 'POST', route, body);
    const missing = await call(await read(), 'POST', route, body);
    const unsigned = await call(undefined, 'POST', route, body);
    t.diagnostic('removed-target-requests=' + hits.length + ' legacy-fallback=' + hits.includes('legacy'));
    stale(expired);
    stale(unsigned);
    assert.equal(missing.status, 400);
    if (route === custom) for (const providerId of [null, '', 'custom', 'custom:', a.id, [selectA]]) {
      assert.equal((await call(await read(), 'POST', route, { providerId })).status, 400);
    }
    updateConfig({ webSearch: { providers: [a, a] } });
    assert.equal((await call(await read(), 'POST', route, body)).status, 400);
    assert.equal(hits.length, 0);
  });
}

test('search / slow probe releases writer queue and discards a superseded response', async t => {
  const hold = Promise.withResolvers();
  const hits = fakeSearch(t, hold.promise);
  const { read, call } = setup();
  const rev = await read();
  const flight = call(rev, 'POST', custom, { providerId: selectA });
  await tick();
  const remove = call(rev, 'DELETE', catalog, { id: a.id });
  await tick();
  const removed = ws().providers.length === 1;
  hold.resolve();
  assert.deepEqual(hits, [a.id]);
  assert.ok(removed);
  assert.equal((await remove).status, 200);
  stale(await flight);
});

// 让真实 UI 模块经过 api() 调用同一个内存路由器。模拟页面只保存脱敏数据，不记录请求体或版本。
async function mount(t, { confirm = () => true, intercept, capability = true } = {}) {
  const { bindSearchProviderForm } = await import('../ui/pages/settings-bind/search-providers.js');
  const { bindSearchTest } = await import('../ui/pages/search-test.js');
  const { api } = await import('../ui/core/api.js');
  const { call } = setup();
  const calls = [];
  const controls = new Map();
  const $ = selector => controls.get(selector);
  const previous = globalThis.document;
  globalThis.document = { querySelector: $ };
  t.after(() => {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const token = options.headers['x-config-revision'];
    const method = options.method || 'GET';
    const body = options.body && JSON.parse(options.body);
    calls.push({ method, url, signed: Boolean(token), select: body?.select, target: body?.providerId === selectA });
    let result;
    if (url === general || url === custom) {
      result = { status: 200, body: { ok: true, result: { ok: true, count: 1 }, results: [] } };
    } else if ([catalog, '/api/config'].includes(url)) {
      result = await call(token, method, url, body);
    } else throw new Error('unexpected URL');
    if (intercept) await intercept({ url, method, result, calls });
    const headers = { 'X-Config-Protection': 'scoped-v1' };
    if (capability) headers['X-Config-Device'] = 'search';
    if (result.revision) headers['X-Config-Revision'] = result.revision;
    return Response.json(result.body, { status: result.status, headers });
  });

  const state = {
    config: await api('/api/config'), tab: 'settings', settingsSection: 'search',
    settingsEditEpoch: 0, settingsSaveEpoch: 0, settingsFormEpoch: 0, settingsDirty: false,
    settingsScope() {
      const stamp = () => [state.settingsFormEpoch, state.settingsEditEpoch, state.settingsSaveEpoch].join('.');
      const before = stamp();
      return { current: () => stamp() === before };
    }
  };
  calls.length = 0;
  function paint() {
    const epoch = ++state.settingsFormEpoch;
    state.credentialForm = { epoch, section: 'search', config: state.config, revision: api.configRevision(state.config) };
    controls.clear();
    for (const id of [
      'settings-form', 'cfg-searchprovider', 'cfg-save-result', 'cfg-search-maxresults',
      'new-sp-baseurl', 'new-sp-type', 'new-sp-name', 'new-sp-model', 'new-sp-apikey',
      'add-search-provider-btn', 'del-search-provider-btn', 'test-search-provider-btn',
      'add-search-provider-hint', 'search-provider-action-hint', 'cfg-search-test-btn',
      'cfg-search-test-query', 'cfg-search-test-result', 'cfg-search-test-meme'
    ]) {
      const listeners = {};
      controls.set('#' + id, {
        id, value: '', textContent: '', querySelector: () => ({ textContent: 'A' }),
        querySelectorAll: () => [...controls.values()],
        addEventListener(kind, fn) { (listeners[kind] ??= []).push(fn); },
        async send(kind) {
          if (kind !== 'click') { state.settingsEditEpoch++; state.settingsDirty = true; }
          return Promise.all((listeners[kind] || []).map(fn => fn({ target: this })));
        }
      });
    }
    $('#new-sp-type').value = 'openai';
    $('#cfg-searchprovider').value = state.config.webSearch.provider;
    bindSearchProviderForm({
      api, state, $, askForConfirmation: confirm, bindPeekToggle: noop, bindSearchTest,
      syncSettingsSaveBar: noop, renderSettings: paint, loadSettings: paint
    });
  }
  paint();
  function edit(id, value) {
    const node = $('#' + id);
    node.value = value;
    return node.send(id === 'new-sp-type' || id === 'cfg-searchprovider' ? 'change' : 'input');
  }
  async function fill() {
    await edit('new-sp-baseurl', addition.baseUrl);
    await edit('new-sp-apikey', addition.apiKey);
  }
  const click = id => $('#' + id + '-btn').send('click');
  return { state, calls, api, $, edit, fill, click, paint };
}

test('search UI / add and select uses one signed mutation and verifies the public readback', async t => {
  const { $, calls, state, fill, click } = await mount(t);
  await fill();
  const gen = getConfigGeneration();
  await click('add-search-provider');
  assert.deepEqual(calls.map(c => c.method + ' ' + c.url), ['POST ' + catalog, 'GET /api/config']);
  assert.ok(calls[0].signed && calls[0].select === true && calls[1].signed);
  assert.equal(getConfigGeneration(), gen + 1);
  assert.ok(state.config.webSearch.provider === ws().provider && ws().provider !== selectA);
  assert.ok(!state.settingsDirty && !$('#new-sp-apikey').value);
  assert.match($('#cfg-save-result').textContent, /已添加/);
  calls.length = 0;
  await click('del-search-provider');
  assert.deepEqual(calls.map(c => c.method), ['DELETE', 'GET']);
  assert.ok(calls[0].signed);
  assert.equal(getConfigGeneration(), gen + 2);
  assert.ok(state.config.webSearch.provider === 'bing' && disk().provider === 'bing');
});

test('search UI / another selection between add and receipt cannot be overwritten', async t => {
  const { fill, click, $, state, calls } = await mount(t, {
    intercept({ url, method }) {
      if (url === catalog && method === 'POST') updateConfig({ webSearch: { provider: 'custom:b' } });
    }
  });
  await fill();
  await click('add-search-provider');
  t.diagnostic('mutations=' + calls.filter(c => c.method !== 'GET').length + ' overwritten=' + (ws().provider !== 'custom:b'));
  assert.ok(disk().provider === 'custom:b');
  assert.ok(state.settingsDirty && $('#new-sp-apikey').value === addition.apiKey);
  assert.match($('#add-search-provider-hint').textContent, /核对/);
});

test('search UI / rename by another device during delete confirmation preserves the renamed item', async t => {
  const { click, $, calls } = await mount(t, {
    confirm() {
      updateConfig({ webSearch: { providers: [{ ...a, name: 'renamed' }, b] } });
      return true;
    }
  });
  await click('del-search-provider');
  const removed = !disk().providers.some(p => p.id === a.id && p.name === 'renamed');
  t.diagnostic('renamed-item-removed=' + removed);
  assert.ok(!removed && calls[0]?.signed);
  assert.match($('#search-provider-action-hint').textContent, /刷新/);
});

test('search UI / cancel, duplicate clicks and changed local target during confirmation do not submit', async t => {
  const hold = Promise.withResolvers();
  let asks = 0;
  const { calls, edit, click } = await mount(t, { confirm: () => ++asks === 1 ? hold.promise : false });
  const flight = click('del-search-provider');
  await click('del-search-provider');
  await edit('cfg-searchprovider', 'custom:b');
  await edit('cfg-searchprovider', selectA);
  hold.resolve(true);
  await flight;
  assert.equal(asks, 1);
  await click('del-search-provider');
  assert.equal(asks, 2);
  assert.equal(calls.length, 0);
});

test('search UI / changing endpoint or adapter after key input requires re-entry even after switching back', async t => {
  const { calls, click, fill, edit, $ } = await mount(t);
  await fill();
  await edit('new-sp-type', 'bing');
  await edit('new-sp-type', 'openai');
  await click('add-search-provider');
  assert.equal(calls.length, 0);
  assert.match($('#add-search-provider-hint').textContent, /重新输入/);
  await edit('new-sp-apikey', addition.apiKey);
  await edit('new-sp-baseurl', b.baseUrl);
  await click('add-search-provider');
  assert.equal(calls.length, 0);
  await fill();
  await click('add-search-provider');
  assert.equal(calls.filter(c => c.method !== 'GET').length, 1);
});

for (const phase of ['write', 'read', 'remount']) {
  test('search UI / late ' + phase + ' cannot clear newer input or render another page', async t => {
    const hold = Promise.withResolvers();
    const entered = Promise.withResolvers();
    const { state, edit, fill, click, $, calls, paint } = await mount(t, {
      async intercept({ method, calls }) {
        if (calls.length && method === (phase === 'write' ? 'POST' : 'GET')) {
          if (method === 'GET' && calls.length === 1) return;
          entered.resolve();
          await hold.promise;
        }
      }
    });
    await fill();
    const old = state.config;
    const pending = click('add-search-provider');
    await Promise.race([entered.promise, pending]);
    if (phase === 'remount') paint();
    else if (phase === 'write') void click('add-search-provider');
    await edit('new-sp-name', 'latest draft');
    const page = state.settingsFormEpoch;
    hold.resolve();
    await pending;
    assert.equal(calls.filter(c => c.method === 'POST').length, 1);
    assert.equal(state.settingsFormEpoch, page);
    assert.ok(state.config === old && state.settingsDirty);
    assert.equal($('#new-sp-name').value, 'latest draft');
  });
}

for (const fault of ['transport', 'receipt', 'readback']) {
  test('search UI / uncertain ' + fault + ' reads back once without retry or success', async t => {
    const { calls, $, state, fill, click } = await mount(t, {
      intercept({ method, result, calls }) {
        if (method === 'POST') {
          if (fault === 'transport') throw new Error('simulated connection loss');
          if (fault === 'receipt') delete result.body.selected;
        }
        if (method === 'GET' && calls.length > 1 && fault === 'readback') result.body.webSearch.providers = [];
      }
    });
    const before = state.config;
    await fill();
    await click('add-search-provider');
    assert.deepEqual(calls.map(c => c.method), ['POST', 'GET']);
    assert.ok(state.config === before && $('#new-sp-apikey').value === addition.apiKey && state.settingsDirty);
    assert.match($('#add-search-provider-hint').textContent, /核对/);
  });
}

test('search UI / mixed versions, unrelated edits and background refresh cannot authorize a mutation', async t => {
  const { state, api, calls, fill, click, edit } = await mount(t);
  await fill();
  const original = state.config;
  state.config = await api('/api/config');
  calls.length = 0;
  await click('add-search-provider');
  state.config = original;
  const revision = state.credentialForm.revision;
  state.credentialForm.revision = '';
  await click('add-search-provider');
  state.credentialForm.revision = revision;
  await edit('cfg-search-maxresults', '9');
  await click('add-search-provider');
  assert.equal(calls.length, 0);
});

for (const capability of [true, false]) {
  test('search UI / both probes require saved target and the original snapshot, capability=' + capability, async t => {
    const { calls, edit, click, fill } = await mount(t, { capability });
    await edit('cfg-search-test-query', 'fixture');
    await click('cfg-search-test');
    await click('test-search-provider');
    await edit('cfg-searchprovider', 'custom:b');
    await click('cfg-search-test');
    if (!capability) {
      await click('del-search-provider');
      await fill();
      await click('add-search-provider');
      assert.equal(calls.length, 0);
      return;
    }
    assert.deepEqual(calls.map(c => c.url), [general, custom]);
    assert.ok(calls.every(c => c.signed && c.target));
  });
}

test('search UI / deleting an inactive item leaves the saved selection intact', async t => {
  const { state, edit, click, calls } = await mount(t);
  await edit('cfg-searchprovider', 'custom:b');
  await click('del-search-provider');
  assert.deepEqual(calls.map(c => c.method), ['DELETE', 'GET']);
  assert.ok(state.config.webSearch.provider === selectA && disk().provider === selectA);
  assert.ok(disk().providers.length === 1 && disk().providers[0].id === a.id);
});

test('search UI / missing unaffected items in a delete readback cannot confirm success', async t => {
  const { state, click, $ } = await mount(t, {
    intercept({ method, result, calls }) {
      if (method === 'GET' && calls.length > 1) result.body.webSearch.providers = [];
    }
  });
  const prior = state.config;
  await click('del-search-provider');
  assert.ok(state.config === prior && disk().providers.length === 1);
  assert.match($('#search-provider-action-hint').textContent, /核对/);
});

test('search UI / a completed ordinary save may refresh the form snapshot without remount', async t => {
  const { state, calls, api, edit, fill, click } = await mount(t);
  await edit('cfg-search-maxresults', '9');
  const { config } = await api('/api/config', {
    configSnapshot: state.config, method: 'POST', body: JSON.stringify({ webSearch: { maxResults: 9 } })
  });
  state.config = config;
  state.credentialForm = { ...state.credentialForm, config, revision: api.configRevision(config) };
  state.settingsDirty = false;
  calls.length = 0;
  await fill();
  await click('add-search-provider');
  assert.deepEqual(calls.map(c => c.method), ['POST', 'GET']);
  assert.ok(!state.settingsDirty && disk().maxResults === 9 && disk().providers.length === 3);
});

test('search / stale generic replacements, mixed edits and removed explicit probe target never run', async t => {
  const hits = fakeSearch(t);
  const { call, read, writes, events } = setup();
  const rev = await read();
  const body = { webSearch: { __replace__: { provider: 'bing', providers: [] } }, ui: { refreshMs: 8000 } };
  stale(await call(undefined, 'POST', '/api/config?force=1', body));
  assert.equal((await call(rev, 'DELETE', catalog, { id: a.id })).status, 200);
  const before = snapshot();
  stale(await call(rev, 'POST', '/api/config?force=1', body));
  const selected = await call(await read(), 'POST', general, { query: 'fixture', providerId: selectA });
  assert.equal(selected.status, 400);
  assert.equal(hits.length + events.length, 0);
  assert.deepEqual(writes, [true]);
  intact(before);
});
