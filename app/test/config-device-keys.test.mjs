import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { settingsDom, settingsPage } from './helpers/settings-behavior.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'device-keys-'));
process.env.QQ_AGENT_DATA_DIR = dir;
const { DEFAULT_CONFIG, getConfig, getConfigConflict, updateConfig, getConfigGeneration } = await import('../src/core/config.js');
const { sanitizeConfigSecrets } = await import('../src/core/secret-keys.js');
const { createRouter } = await import('../src/console/router.js');
const { registerSystemRoutes } = await import('../src/console/routes/system.js');
const { registerConfigRoutes } = await import('../src/console/routes/config.js');
const { webSearch } = await import('../src/llm/web-search.js');
const { OneBotClient } = await import('../src/onebot/onebot.js');
const file = path.join(dir, 'config.json');
const noop = () => {};
const tick = () => new Promise(resolve => setImmediate(resolve));
const search = {
  deepseek: 'DEEPSEEK_API_KEY', zhipu: 'ZHIPU_API_KEY', bocha: 'BOCHA_API_KEY',
  baidu: 'BAIDU_SEARCH_API_KEY', metaso: 'METASO_API_KEY', doubao: 'DOUBAO_SEARCH_API_KEY', tavily: 'TAVILY_API_KEY'
};
const names = [...Object.keys(search), 'ws', 'http'];
const values = Object.fromEntries(names.map(n => [n, randomUUID()]));
const fresh = randomUUID();
const urls = { wsUrl: 'wss://onebot.invalid/In', httpUrl: 'https://onebot.invalid/Out' };
const from = 'https://search.invalid/Path', to = 'https://other.invalid/Path';
const route = n => '/api/' + (search[n] ? 'search' : 'onebot') + '-key?field=' + n;
const storage = n => n === 'ws' ? 'accessToken' : n === 'http' ? 'httpAccessToken' : 'apiKey';
const keyValue = (name, body) => search[name] ? body.apiKey : body.token;
const changes = (n, value, url) => search[n]
  ? { webSearch: { [n]: { apiKey: value, baseUrl: url } } }
  : { onebot: { [storage(n)]: value, [n + 'Url']: url } };

function setup(overrides = {}) {
  const actions = [];
  const record = () => actions.push(1);
  const deps = {
    authorize: req => !req.unauthorized, keyEndpointAllowed: req => !req.untrusted,
    socialTopology: {}, readBody: req => req.body, json: (res, status, body) => Object.assign(res, { status, body }),
    getConfig, updateConfig, getConfigConflict, emit: record, safeConfigWithAsrStatus: sanitizeConfigSecrets,
    getBoundServerHost: noop, dataDir: dir, stableJson: JSON.stringify, configLog: noop, mcpLog: noop,
    store: { listChats: () => [], setSynchronous: record, setMaxPerChat: record },
    sessions: { setPersistIntervalMs: record, setStoragePolicy: record },
    orchestrator: { enforceChatControl: record }, mcpManager: { reload: record }, pluginRegistry: { reconfigure: record },
    syncIncidentPilot: record, syncIdentityPilot: record, syncSlangPilot: record,
    ...Object.fromEntries(['dailyMoments','lifeFeed','groupDigest','adminBriefing','qzoneInteractions'].map(k => [k, { reconfigure: record }])),
    auditWrite: record, log: noop, ...overrides
  };
  const router = createRouter(deps);
  registerSystemRoutes({ ...deps, router });
  registerConfigRoutes(router, deps);
  async function call(url, revision, body, extra = {}) {
    const headers = revision === undefined ? {} : { 'x-config-revision': revision };
    const res = { setHeader(k,v) { if (k.toLowerCase() === 'x-config-revision') res.revision = v; } };
    await router.handle({ url, method: body ? 'POST' : 'GET', headers, body, ...extra }, res);
    return res;
  }
  const read = async () => (await call('/api/config')).revision;
  const save = (revision, patch) => call('/api/config', revision, JSON.parse(JSON.stringify(patch)));
  const snapshot = () => JSON.stringify([getConfigGeneration(), getConfig(), fs.readFileSync(file, 'utf8'), fs.readdirSync(dir), actions.length]);
  return { call, read, save, snapshot };
}

beforeEach(() => {
  const cfg = structuredClone(DEFAULT_CONFIG);
  for (const name of Object.keys(search)) Object.assign(cfg.webSearch[name], { apiKey: values[name], baseUrl: from });
  Object.assign(cfg.onebot, urls, { accessToken: values.ws, httpAccessToken: values.http });
  updateConfig(cfg, { force: true });
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('device keys / conditional readback rejects an intervening masked WS rotation even when HTTP inherits it', async () => {
  const { call, read, save, snapshot } = setup();
  updateConfig({ onebot: { httpAccessToken: '' } });
  const committed = await save(await read(), { onebot: { wsHeartbeat: 'off' } });
  assert.equal(committed.status, 200);
  assert.ok(committed.revision);
  const same = await call('/api/config', committed.revision);
  assert.equal(same.status, 200);
  updateConfig({ onebot: { accessToken: fresh } });
  const before = snapshot();
  stale(await call('/api/config', committed.revision));
  const after = await call('/api/config');
  assert.deepEqual(after.body.onebot, same.body.onebot);
  assert.equal(snapshot(), before);
  const client = new OneBotClient({ ...getConfig().onebot, httpToken: getConfig().onebot.httpAccessToken });
  assert.ok(client.httpToken === fresh && getConfig().onebot.httpAccessToken === '');
});

function stale(result) {
  assert.equal(result.status, 409);
  assert.equal(result.body.code, 'CONFIG_STALE');
  assert.ok(!('token' in result.body || 'apiKey' in result.body));
}

for (const n of names) {
  test('device keys / rotate and restore / ' + n, async t => {
    const { call, read, save, snapshot } = setup();
    const a = await read(), b = await read();
    assert.ok(a && b && a !== b);
    for (const rev of [a,b]) {
      const r = await call(route(n), rev);
      assert.equal(r.status, 200);
      assert.ok(keyValue(n, r.body) === values[n]);
    }
    const other = await setup().read();
    stale(await call(route(n), other));
    stale(await save(other, changes(n, fresh)));
    assert.equal((await save(b, changes(n, fresh))).status, 200);
    const old = await call(route(n), a);
    t.diagnostic('old read status=' + old.status + ' received rotation=' + (keyValue(n, old.body) === fresh));
    stale(old);
    assert.equal((await save(await read(), changes(n, values[n]))).status, 200);
    const before = snapshot();
    for (const revision of [a, b, other, undefined, 'invalid']) {
      stale(await call(route(n), revision));
      stale(await call('/api/config?force=1', revision, changes(n, fresh)));
    }
    assert.ok(before === snapshot());
  });

  test('device keys / protected target and replacement / ' + n, async t => {
    const { save, read, snapshot } = setup();
    const source = search[n] ? from : urls[n + 'Url'];
    const next = source.replace('.invalid', '.invalid:9000');
    const before = snapshot();
    const rev = await read();
    const unchanged = () => assert.ok(before === snapshot());
    const rejected = async patch => {
      const result = await save(rev, patch);
      assert.equal(result.status, 400);
      unchanged();
    };
    const held = await save(rev, changes(n, undefined, next));
    const current = search[n] ? getConfig().webSearch[n] : getConfig().onebot;
    t.diagnostic('target only=' + held.status + ' retained old at new target=' +
      (current[search[n] ? 'baseUrl' : n + 'Url'] === next && current[storage(n)] === values[n]));
    assert.equal(held.status, 400);
    unchanged();
    for (const url of [next, source.toLowerCase(), source.replace('s:', ':'), source + '/other']) {
      for (const key of [values[n], '******', '']) await rejected(changes(n, key, url));
    }
    await rejected(changes(n, [fresh], next));
    await rejected(changes(n, fresh, [next]));
    await rejected(changes(n, n === 'ws' ? values.http : values.ws, next));
    const section = search[n] ? 'webSearch' : 'onebot';
    await rejected({ [section]: { __replace__: changes(n, values[n], next)[section] } });
    if (search[n]) await rejected({ webSearch: { [n]: { __replace__: { baseUrl: next, hasApiKey: true } } } });
    for (const key of ['******', '', values[n]]) {
      const result = await save(await read(), changes(n, key, source));
      assert.equal(result.status, 200);
      assert.ok(!JSON.stringify(result.body).includes(values[n]));
      assert.ok((search[n] ? getConfig().webSearch[n] : getConfig().onebot)[storage(n)] === values[n]);
    }
    const masked = sanitizeConfigSecrets(getConfig())[section];
    assert.equal((await save(await read(), { [section]: { __replace__: masked } })).status, 200);
    assert.ok((search[n] ? getConfig().webSearch[n] : getConfig().onebot)[storage(n)] === values[n]);
    const ok = await save(await read(), changes(n, fresh, next));
    assert.equal(ok.status, 200);
    assert.ok((search[n] ? getConfig().webSearch[n] : getConfig().onebot)[storage(n)] === fresh);
  });
}

test('device keys / field allowlist, authentication, origin, revision class, queue and stop', async () => {
  let stop = false;
  const { call, read, snapshot } = setup({ isStopping: () => stop });
  const rev = await read();
  const preview = await call('/api/config/preview', rev, { section: 'api', revision: rev, patch: { api: { temperature: 0.7 } } });
  assert.ok(preview.body.revision);
  for (const name of ['ws', 'baidu']) {
    const path = route(name);
    for (const field of ['invalid', 'toString', 'constructor', '__proto__']) {
      assert.equal((await call(path.split('=')[0] + '=' + field, rev)).status, 400);
    }
    assert.equal((await call(path, rev, null, { unauthorized: true })).status, 401);
    assert.equal((await call(path, rev, null, { untrusted: true })).status, 403);
    stale(await call(path, preview.body.revision));
  }
  const upload = Promise.withResolvers();
  const pending = call('/api/config', rev, upload.promise);
  await tick();
  assert.equal((await call('/api/config', rev, { onebot: { wsHeartbeat: 'off' } })).status, 200);
  const before = snapshot();
  upload.resolve(changes('ws', fresh));
  stale(await pending);
  assert.equal((await call('/api/config', await read(), changes('ws', fresh), { aborted: true })).status, 503);
  const valid = await read();
  stop = true;
  assert.equal((await call(route('ws'), valid)).status, 503);
  assert.equal((await call('/api/config', valid, changes('ws', fresh))).status, 503);
  assert.ok(snapshot() === before);
});

for (const [name, variable] of Object.entries(search)) {
  test('device keys / environment and synthetic adapter / ' + name, async t => {
    const { save, read, call, snapshot } = setup();
    const old = process.env[variable], env = randomUUID();
    t.after(() => { if (old === undefined) delete process.env[variable]; else process.env[variable] = old; });
    process.env[variable] = env;
    updateConfig({ webSearch: { provider: name, [name]: { apiKey: '' } } });
    const rev = await read();
    assert.ok((await call(route(name), rev)).body.apiKey === '');
    const requests = [];
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      const key = options.headers?.authorization;
      requests.push({ newTarget: String(url).startsWith(to), env: key === 'Bearer ' + env, rotated: key === 'Bearer ' + fresh });
      return new Response('', { status: 403 });
    });
    const before = snapshot();
    const moved = await save(rev, changes(name, undefined, to));
    await webSearch('fixture').catch(noop);
    assert.equal(requests.length, 1);
    t.diagnostic('env-only move=' + moved.status + ' environment reached new fake target=' + (requests[0].newTarget && requests[0].env));
    assert.equal(moved.status, 400);
    assert.deepEqual(requests[0], { newTarget: false, env: true, rotated: false });
    for (const key of ['******', '', env]) assert.equal((await save(rev, changes(name, key, to))).status, 400);
    assert.ok(before === snapshot());
    assert.equal((await save(rev, changes(name, fresh, to))).status, 200);
    await webSearch('fixture').catch(noop);
    assert.deepEqual(requests[1], { newTarget: true, env: false, rotated: true });
  });
}

test('device keys / inherited HTTP credential is never returned by the independent field', async t => {
  const { call, read, save, snapshot } = setup();
  updateConfig({ onebot: { httpAccessToken: '' } });
  const rev = await read();
  assert.ok((await call(route('http'), rev)).body.token === '');
  const before = snapshot();
  const result = await save(rev, { onebot: { httpUrl: to } });
  const client = new OneBotClient({ ...getConfig().onebot, httpToken: getConfig().onebot.httpAccessToken });
  t.diagnostic('HTTP-only move=' + result.status + ' WS inherited at new target=' +
    (client.httpUrl === to && client.httpToken === values.ws));
  assert.equal(result.status, 400);
  assert.ok(client.httpToken === values.ws && client.httpUrl === urls.httpUrl);
  for (const httpAccessToken of ['', '******', values.ws]) {
    assert.equal((await save(rev, { onebot: { httpUrl: to, httpAccessToken } })).status, 400);
  }
  assert.ok(before === snapshot());
  assert.equal((await save(rev, { onebot: { httpUrl: to, httpAccessToken: fresh } })).status, 200);
  assert.ok(getConfig().onebot.accessToken === values.ws && getConfig().onebot.httpAccessToken === fresh);
});

test('device keys / compare both DeepSeek paths, exact WS and Tavily paths, normalized HTTP roots', async () => {
  const { save, read } = setup();
  for (const [name, url, status] of [
    ['deepseek', from + '/responses', 200], ['deepseek', from + '/v1', 400],
    ['tavily', from + '/', 400], ['baidu', from + '/', 200],
    ['ws', urls.wsUrl + '/', 400], ['ws', urls.wsUrl + '?other=1', 400],
    ['http', urls.httpUrl + '/', 200], ['http', urls.httpUrl.replace('.invalid', '.invalid:443'), 200]
  ]) assert.equal((await save(await read(), changes(name, undefined, url))).status, status);
});

test('device keys / malformed, partial, whole and mixed unsigned patches fail closed', async () => {
  const { save, snapshot } = setup();
  const before = snapshot();
  for (const patch of [
    { onebot: null }, { onebot: { __replace__: {} } }, { webSearch: [] }, { webSearch: { __replace__: {} } },
    { onebot: { wsHeartbeat: 'off' }, webSearch: { tavily: { baseUrl: to } } },
    ...Object.keys(search).map(name => ({ webSearch: { [name]: { __replace__: { apiKey: fresh } } } }))
  ]) stale(await save(undefined, patch));
  assert.ok(snapshot() === before);
});

test('device keys / expired reads and writes cannot be forced', async t => {
  const { call, read, snapshot } = setup();
  const rev = await read(), before = snapshot();
  const later = performance.now() + 11 * 60 * 1000;
  t.mock.method(performance, 'now', () => later);
  for (const n of ['http', 'tavily']) {
    stale(await call(route(n), rev));
    stale(await call('/api/config?force=1', rev, changes(n, fresh)));
  }
  assert.ok(snapshot() === before);
});

test('device keys / recheck queued revisions and disconnected requests at the head', async () => {
  const hold = Promise.withResolvers(), entered = Promise.withResolvers();
  const { read, call, save } = setup({ mcpManager: { reload() { entered.resolve(); return hold.promise; } } });
  const first = save(await read(), { mcp: {} });
  await Promise.race([entered.promise, first.then(() => assert.fail('runtime never started'))]);
  const rev = await read();
  const socket = { destroyed: false };
  const closed = call('/api/config', rev, changes('http', fresh), { socket });
  const pending = save(rev, changes('tavily', fresh));
  await tick();
  socket.destroyed = true;
  const generation = getConfigGeneration();
  updateConfig(changes('ws', randomUUID()));
  hold.resolve();
  assert.equal((await first).status, 200);
  assert.equal((await closed).status, 503);
  stale(await pending);
  assert.equal(getConfigGeneration(), generation + 1);
  assert.ok(getConfig().onebot.httpAccessToken === values.http && getConfig().webSearch.tavily.apiKey === values.tavily);
});

test('device keys / external edits during flush and rename failure leave no backup or runtime effects', async t => {
  const { call, read, save, snapshot } = setup();
  const rev = await read(), before = snapshot(), disk = fs.readFileSync(file, 'utf8');
  const write = fs.writeFileSync, rename = fs.renameSync;
  let external = true, attempts = 0;
  t.mock.method(fs, 'writeFileSync', (name, ...args) => {
    write(name, ...args);
    if (external && name.startsWith(file + '.')) write(file, disk + ' ');
  });
  t.mock.method(fs, 'renameSync', (from, dest) => {
    if (dest !== file) return rename(from, dest);
    attempts++;
    throw new Error('synthetic rename failure');
  });
  try {
    stale(await call('/api/config?force=1', rev, changes('http', fresh, urls.httpUrl)));
    stale(await call(route('http'), rev));
    stale(await call(route('tavily'), rev));
    assert.ok(fs.readFileSync(file, 'utf8') === disk + ' ');
    assert.equal(attempts, 0);
  } finally { write(file, disk); }
  assert.ok(before === snapshot());
  external = false;
  const result = await save(rev, changes('tavily', fresh));
  assert.equal(result.status, 500);
  assert.equal(result.body.code, 'CONFIG_WRITE_FAILED');
  assert.equal(attempts, 1);
  assert.ok(before === snapshot());
});

test('device keys / mixed changes commit once even when runtime fails, then require a new read', async t => {
  const { save, read, call } = setup({ emit() { throw new Error('synthetic runtime failure'); } });
  const rev = await read(), generation = getConfigGeneration();
  const rename = fs.renameSync;
  let replaced = 0;
  t.mock.method(fs, 'renameSync', (from, dest) => {
    if (dest === file) replaced++;
    return rename(from, dest);
  });
  const patch = { ...changes('ws', fresh), ...changes('metaso', randomUUID(), to) };
  const result = await save(rev, patch);
  assert.equal(result.status, 500);
  assert.ok(result.body.committed && result.body.code === 'CONFIG_RUNTIME');
  assert.ok(!JSON.stringify(result.body).includes(fresh));
  stale(await save(rev, patch));
  assert.equal(replaced, 1);
  assert.equal(getConfigGeneration(), generation + 1);
  const reread = await call('/api/config');
  assert.ok(reread.revision && reread.body.onebot.hasAccessToken && reread.body.webSearch.metaso.hasApiKey);
  assert.ok(!('accessToken' in reread.body.onebot || 'apiKey' in reread.body.webSearch.metaso));
  assert.ok(getConfig().onebot.accessToken === fresh && getConfig().webSearch.metaso.baseUrl === to);
});

function ui(t, name) {
  const page = settingsPage(t);
  const { window: w, state, render, field } = page;
  const section = search[name] ? 'search' : 'onebot';
  const id = name === 'deepseek' ? 'cfg-ds-searchkey' : search[name] ? 'cfg-' + name + '-key'
    : name === 'ws' ? 'cfg-obtoken' : 'cfg-obhttptoken';
  const target = search[name] ? 'cfg-searchprovider' : 'cfg-' + name + 'url';
  const original = sanitizeConfigSecrets(getConfig());
  if (search[name]) original.webSearch.provider = name;
  const requests = [];
  const revision = randomUUID();
  state.config = original;
  w.api = (url, options = {}) => {
    if (!url.includes('-key?')) return Promise.resolve({});
    const gate = Promise.withResolvers();
    requests.push({ url, snapshot: options.configSnapshot, ...gate });
    return gate.promise;
  };
  w.api.protection = 'scoped-v1';
  w.api.deviceReady = cfg => cfg === original;
  w.api.configRevision = () => revision;
  function mount() {
    state.credentialForm = { config: original, section, revision, epoch: state.settingsFormEpoch + 1 };
    render(section);
    // happy-dom can reset selection when the form moves into a card. Select it like a user.
    if (search[name]) {
      page.input(target, name).dispatchEvent(new w.Event('change', { bubbles: true }));
      assert.equal(field(target).value, name);
    }
  }
  mount();
  const toggle = () => field(id + '-toggle').click();
  const reply = (gate, value) => gate.resolve(search[name] ? { apiKey: value } : { token: value });
  const saved = () => search[name] ? page.patch().webSearch[name] : page.patch().onebot;
  const address = field(target).value;
  const changeBack = () => {
    page.input(target, search[name] ? 'bing' : to);
    page.input(target, address);
  };
  return { ...page, w, mount, requests, id, field, toggle, reply, original, saved, changeBack, target };
}

for (const name of names) {
  test('device key UI / display, hide, edit and switch away and back / ' + name, settingsDom, async t => {
    const { requests, field, toggle, id, input, reply, original, saved, changeBack } = ui(t, name);
    const key = field(id);
    toggle();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, route(name));
    assert.ok(requests[0].snapshot === original);
    reply(requests[0], values[name]);
    await tick();
    assert.ok(key.value === values[name] && key.type === 'text');
    assert.ok(!Object.hasOwn(saved(), storage(name)));
    toggle();
    assert.ok(key.type === 'password' && key.value === (search[name] ? '******' : ''));
    input(id, fresh);
    toggle();
    toggle();
    assert.ok(saved()[storage(name)] === fresh);
    changeBack();
    assert.ok(!Object.hasOwn(saved(), storage(name)) && key.value !== fresh);
    assert.equal(requests.length, 1);
  });
}

for (const n of ['ws', 'http', 'deepseek']) {
  test('device key UI / two devices, B rotates while A keeps old form / ' + n, settingsDom, async t => {
    const { call, save, read } = setup();
    const a = await read(), b = await read();
    const { w, field, id, toggle, original } = ui(t, n);
    const next = n === 'ws' ? 'wss://other.invalid/In' : to;
    assert.equal((await save(b, changes(n, fresh, next))).status, 200);
    const api = w.api;
    let received = false;
    w.api = Object.assign(async (path, options) => {
      const result = await call(path, options?.configSnapshot === original ? a : undefined);
      received = keyValue(n, result.body) === fresh;
      if (result.status !== 200) throw Object.assign(new Error('stale'), { status: result.status });
      return result.body;
    }, api);
    toggle();
    await tick();
    const visible = field(id).value === fresh;
    t.diagnostic('old UI received rotation=' + received + ' displayed rotation=' + visible);
    assert.ok(!received && !visible);
    assert.match(field(id).closest('.field').textContent, /刷新/);
  });

  test('device key UI / background read and missing capability cannot rebase a form / ' + n, settingsDom, async t => {
    const { w, state, requests, original, toggle } = ui(t, n);
    state.config = structuredClone(original);
    w.api.deviceReady = () => true;
    toggle();
    assert.equal(requests.length, 0);
    state.config = original;
    w.api.configRevision = () => randomUUID();
    toggle();
    assert.equal(requests.length, 0);
    delete w.api.deviceReady;
    toggle();
    assert.equal(requests.length, 0);
  });

  test('device key UI / target ABA, typing, cancel, discard, remount and late failure / ' + n, settingsDom, async t => {
    const { w, id, field, changeBack, toggle, requests, mount, reply, input, state } = ui(t, n);
    for (const mode of ['aba', 'type', 'cancel', 'discard', 'remount', 'late']) {
      mount();
      toggle();
      const request = requests.at(-1);
      assert.ok(request);
      if (mode === 'aba') changeBack();
      if (mode === 'type') input(id, fresh);
      if (mode === 'cancel') toggle();
      if (mode === 'discard') state.settingsFormEpoch++;
      if (mode === 'remount') mount();
      if (mode === 'late') {
        changeBack();
        toggle();
        reply(requests.at(-1), fresh);
        await tick();
        request.reject(Object.assign(new Error('stale'), { status: 409 }));
      } else reply(request, values[n]);
      await tick();
      assert.ok(field(id).value !== values[n]);
      if (mode === 'type' || mode === 'late') assert.ok(field(id).value === fresh);
      if (mode === 'late') assert.doesNotMatch(field(id).closest('.field').textContent, /刷新/);
    }
    w.enteredCredential.resetDeviceKeys();
    assert.ok(field(id).value !== fresh);
  });
}

test('device key UI / HTTP target invalidates only an inherited WS credential', settingsDom, async t => {
  const { input, field, id, saved, toggle, requests, reply, mount, original } = ui(t, 'ws');
  input(id, fresh);
  input('cfg-httpurl', to);
  assert.ok(saved().accessToken === fresh);
  original.onebot.hasHttpAccessToken = false;
  mount();
  toggle();
  assert.equal(requests.length, 1);
  input('cfg-httpurl', to);
  input('cfg-httpurl', urls.httpUrl);
  reply(requests[0], values.ws);
  await tick();
  assert.ok(!field(id).value);
  input(id, fresh);
  input('cfg-httpurl', to);
  assert.ok(!Object.hasOwn(saved(), 'accessToken'));
});
