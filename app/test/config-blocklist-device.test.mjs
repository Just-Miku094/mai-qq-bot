import test, { beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appDom, appPage } from './helpers/app-behavior.mjs';
import { api } from '../ui/core/api.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'config-blocklist-'));
process.env.QQ_AGENT_DATA_DIR = dir;
const { DEFAULT_CONFIG, getConfig, getConfigConflict, updateConfig, getConfigGeneration } = await import('../src/core/config.js');
const { sanitizeConfigSecrets } = await import('../src/core/secret-keys.js');
const { registerConfigRoutes } = await import('../src/console/routes/config.js');
const file = path.join(dir, 'config.json');
const tick = () => new Promise(resolve => setImmediate(resolve));
const noop = () => {};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const saved = () => JSON.parse(fs.readFileSync(file, 'utf8')).blocklist;
const snapshot = () => [getConfigGeneration(), getConfig(), fs.readFileSync(file, 'utf8'), fs.readdirSync(dir)];
const replace = blocklist => ({ blocklist: { __replace__: structuredClone(blocklist) } });
const initial = { 1: ['11'], 2: [22, '23', 22], 3: ['31'] };
const cleared = { 2: initial[2], 3: initial[3] };
beforeEach(() => {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.identityPilot.enabled = true;
  cfg.onebot.selfId = '99';
  cfg.allow.groups = ['1', '2'];
  updateConfig({ ...cfg, ...replace(initial) }, { force: true });
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

// Use the actual queue, snapshot checks, migration, atomic file replacement and
// runtime reconciliation. No sockets, live members or real identity service.
function server(overrides = {}) {
  const routes = new Map();
  const router = { add(method, url, fn) { routes.set(method + ' ' + url, fn); } };
  const count = { installs: 0, protected: 0, audits: 0, emits: 0, rebuilds: 0, leaked: false };
  const deps = {
    getConfig, getConfigConflict, getBoundServerHost: () => '127.0.0.1', dataDir: dir, stableJson: JSON.stringify,
    readBody: req => req.body, json: (_, status, body) => ({ status, body }),
    safeConfigWithAsrStatus: sanitizeConfigSecrets, configLog: noop, log: noop, mcpLog: noop,
    store: {}, sessions: {}, orchestrator: {}, mcpManager: {}, pluginRegistry: {},
    syncIncidentPilot: noop, syncSlangPilot: noop,
    ...Object.fromEntries(['dailyMoments', 'lifeFeed', 'groupDigest', 'adminBriefing', 'qzoneInteractions'].map(k => [k, {}])),
    syncIdentityPilot(options) {
      if (options.reindex && options.reconfigure) count.rebuilds++;
      return overrides.rebuild?.();
    },
    updateConfig(patch, options) {
      const next = updateConfig(patch, options);
      count.installs++;
      if (options.protectedWrite === true) count.protected++;
      return next;
    },
    auditWrite(_action, _target, { before, after }) {
      count.audits++;
      if (before?.blocklist || after?.blocklist) count.leaked = true;
    },
    emit() { count.emits++; },
    isStopping: () => Boolean(overrides.stopped)
  };
  registerConfigRoutes(router, deps);
  async function call(revision, body, url = '/api/config', request = {}) {
    const method = body === undefined ? 'GET' : 'POST';
    const headers = revision === undefined ? {} : { 'x-config-revision': revision };
    const response = new Headers();
    const res = { setHeader: (k, v) => response.set(k, v) };
    const handler = routes.get(method + ' ' + url.split('?')[0]);
    const result = await handler({ headers, body, url, ...request }, res);
    return { ...result, headers: response, revision: response.get('X-Config-Revision') };
  }
  const read = async () => (await call()).revision;
  return { count, call, read };
}

function stale(result) {
  assert.equal(result.status, 409);
  assert.equal(result.body.code, 'CONFIG_STALE');
}
function unchanged(before, count) {
  assert.ok(same(before, snapshot()), 'memory, disk, generation and backups must be unchanged');
  assert.ok(!Object.values(count).some(Boolean), 'no runtime, audit or installation');
}

test('blocklist / unversioned partial, replacement, invalid and mixed writes cannot force', async () => {
  const { call, count } = server();
  const before = structuredClone(snapshot());
  for (const patch of [replace({}), { blocklist: { 1: [] } }, { blocklist: null }, { blocklist: [] },
    { ...replace(cleared), allow: { groups: [] } }]) {
    stale(await call(undefined, patch, '/api/config?force=1'));
  }
  unchanged(before, count);
});

test('blocklist / invalid, foreign, preview and ABA revisions cannot force', async () => {
  const { call, read, count } = server();
  const version = await read();
  const preview = await call(version, { revision: version, section: 'api', patch: { api: { temperature: 0.7 } } },
    '/api/config/preview');
  assert.equal(preview.status, 200);
  const before = structuredClone(snapshot());
  for (const ticket of ['invalid', await server().read(), preview.body.revision]) {
    stale(await call(ticket, replace(cleared), '/api/config?force=1'));
  }
  unchanged(before, count);
  const upload = Promise.withResolvers();
  const flight = call(version, upload.promise, '/api/config?force=1');
  await tick();
  updateConfig(replace(cleared));
  updateConfig(replace(initial));
  const current = structuredClone(snapshot());
  upload.resolve(replace(cleared));
  stale(await flight);
  unchanged(current, count);
});

test('blocklist / either current device revision works until expiry', async t => {
  const { call, read, count } = server();
  const first = await read();
  const second = await read();
  assert.ok(first && second && first !== second);
  for (const revision of [first, second]) {
    const preview = await call(revision, { revision, section: 'api', patch: { api: { temperature: 0.7 } } },
      '/api/config/preview');
    assert.equal(preview.status, 200);
  }
  const before = structuredClone(snapshot());
  const later = performance.now() + 11 * 60 * 1000;
  t.mock.method(performance, 'now', () => later);
  stale(await call(second, replace(cleared), '/api/config?force=1'));
  unchanged(before, count);
});

test('blocklist / current at enqueue, stale at head after another install', async () => {
  const hold = Promise.withResolvers();
  const { call, read, count } = server({ rebuild: () => hold.promise });
  const first = call(await read(), replace(cleared));
  await tick();
  assert.equal(count.rebuilds, 1);
  const queued = call(await read(), replace(initial));
  await tick();
  assert.equal(count.installs, 1);
  updateConfig(replace({}));
  const before = structuredClone(snapshot());
  hold.resolve();
  const late = await first;
  assert.equal(late.status, 409);
  assert.equal(late.body.code, 'CONFIG_SUPERSEDED');
  assert.equal(late.body.committed, true);
  assert.ok(!late.revision && !late.body.config);
  stale(await queued);
  assert.equal(count.installs, 1);
  assert.equal(count.rebuilds, 1);
  assert.ok(same(before, snapshot()));
});

test('blocklist / stopped and disconnected uploads leave no effects', async () => {
  const options = {};
  const { call, read, count } = server(options);
  const version = await read();
  const before = structuredClone(snapshot());
  const socket = { destroyed: false };
  const pending = Promise.withResolvers();
  const upload = call(version, pending.promise, '/api/config', { socket });
  socket.destroyed = true;
  pending.resolve(replace({}));
  assert.equal((await upload).status, 503);
  options.stopped = true;
  assert.equal((await call(version, replace({}))).status, 503);
  unchanged(before, count);
});

test('blocklist / external edit during flush and failed rename leave no effects', async t => {
  const { call, read, count } = server();
  const version = await read();
  const disk = fs.readFileSync(file);
  const before = structuredClone(snapshot());
  const writeFile = fs.writeFileSync;
  const write = t.mock.method(fs, 'writeFileSync', (name, ...args) => {
    writeFile(name, ...args);
    if (String(name).startsWith(file + '.')) fs.appendFileSync(file, ' ');
  });
  try {
    stale(await call(version, replace({}), '/api/config?force=1'));
    assert.ok(fs.readFileSync(file, 'utf8') === disk.toString() + ' ');
  } finally {
    write.mock.restore();
    fs.writeFileSync(file, disk);
  }
  unchanged(before, count);
  t.mock.method(fs, 'renameSync', () => { throw new Error('fixture'); });
  assert.equal((await call(version, replace({}))).status, 500);
  unchanged(before, count);
});

test('blocklist / only changed lists require rebuild, inverse requires a new revision', async () => {
  const { read, call, count } = server();
  const version = await read();
  assert.equal((await call(version, replace(initial))).status, 200);
  assert.equal(count.rebuilds, 0);
  const clear = await read();
  assert.equal((await call(clear, replace(cleared))).status, 200);
  stale(await call(clear, replace(initial)));
  assert.ok(same(saved(), cleared));
  assert.equal((await call(await read(), { blocklist: { 1: initial[1] } })).status, 200);
  assert.ok(same(saved(), initial));
  assert.equal(count.rebuilds, 2);
});

// Connect the real modal and API module to the same local router as device B.
// Only the OneBot directory and the delivery order are simulated.
async function browser(t, options = {}) {
  const { w, state, $$ } = appPage(t);
  const backend = server(options);
  const seen = { reads: 0, posts: 0, members: 0 };
  const list = (uid, nickname = 'member') => ({ userId: String(uid), nickname });
  const members = { 1: [list(11), list(12), list(99)], 2: [list(23), list(24)] };
  const unexpected = [];
  t.after(() => assert.equal(unexpected.length, 0));
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    if (url === '/api/onebot/groups') return Response.json({ groups: [] });
    const match = /^\/api\/groups\/(\d+)\/members$/.exec(url);
    if (match) {
      const n = seen.members++;
      const rows = options.members ? await options.members(n) : members[match[1]];
      return Response.json({ members: rows });
    }
    if (url !== '/api/config') { unexpected.push(1); throw new Error('unexpected request'); }
    const write = request.method === 'POST';
    if (write) {
      seen.posts++;
      seen.signed = Boolean(request.headers['x-config-revision'] && request.headers['x-config-revision'] === seen.original);
    } else seen.reads++;
    const response = await backend.call(request.headers['x-config-revision'], write ? JSON.parse(request.body) : undefined);
    if (write) {
      seen.status = response.status;
      await options.deliver?.(response);
    } else if (seen.reads > 1) {
      seen.uncached = request.cache === 'no-store';
      await options.readback?.(response);
    } else options.initial?.(response);
    return Response.json(response.body, { status: response.status, headers: response.headers });
  });
  w.api = api;
  w.configRevision = api.configRevision;
  const config = await api('/api/config');
  seen.original = api.configRevision(config);
  Object.assign(state, { config, tab: 'settings', settingsSection: 'chat', settingsDirty: true });
  async function open() {
    w.openBlocklistModal();
    await tick();
    const overlay = $$('.model-modal-overlay').at(-1);
    const node = selector => overlay.querySelector(selector);
    const click = selector => node(selector).click();
    const group = n => click('[data-gid="' + n + '"]');
    const check = n => click('[data-uid="' + n + '"]');
    const save = () => click('#bl-save');
    const status = () => node('#bl-status').textContent;
    return { overlay, node, click, group, check, save, status };
  }
  return { ...backend, config, seen, list, state, w, open };
}

for (const other of [false, true]) {
  test('blocklist / stale whole-table replacement after ' + (other ? 'other' : 'same') + ' group edit', appDom, async t => {
    const { call, count, read, config, state, seen, open } = await browser(t);
    const dialog = await open();
    const second = await read();
    assert.ok(second && seen.original && second !== seen.original);
    const changed = { ...initial, [other ? 2 : 1]: ['77'] };
    assert.equal((await call(second, replace(changed))).status, 200);
    const before = structuredClone(snapshot());
    dialog.check(11);
    dialog.save();
    await tick();
    t.diagnostic('signed=' + seen.signed + ' status=' + seen.status + ' peer_preserved=' + same(saved(), changed));
    assert.ok(same(before, snapshot()));
    assert.equal(seen.status, 409);
    assert.equal(seen.signed, true);
    assert.equal(count.rebuilds, 1);
    assert.ok(state.config === config && state.settingsDirty && !dialog.overlay.dataset.closing);
    assert.ok(!dialog.node('[data-uid="11"]').checked && !dialog.node('#bl-diff').hidden);
    assert.match(dialog.status(), /刷新/);
    const status = dialog.status();
    dialog.group(2);
    await tick();
    assert.ok(dialog.status() === status);
    dialog.save();
    assert.equal(seen.posts, 1);
  });
}

test('blocklist / submit once, remove empty group, retain hidden duplicates and untouched groups', appDom, async t => {
  const { open, state, config, count, seen, w } = await browser(t);
  const d = await open();
  assert.ok(!d.node('[data-uid="99"]'));
  d.check(11);
  d.group(2);
  await tick();
  d.check(23);
  d.check(24);
  const generation = getConfigGeneration();
  const rename = t.mock.method(fs, 'renameSync');
  d.save();
  d.node('#bl-save').dispatchEvent(new w.Event('click'));
  await tick();
  const expected = { 2: [22, 22, '24'], 3: initial[3] };
  assert.equal(seen.posts, 1);
  assert.equal(seen.signed, true);
  assert.equal(seen.reads, 2);
  assert.equal(getConfigGeneration(), generation + 1);
  assert.equal(rename.mock.callCount(), 1);
  assert.equal(count.installs, 1);
  assert.equal(count.protected, 1);
  assert.equal(count.rebuilds, 1);
  assert.equal(count.leaked, false);
  assert.ok(same(saved(), expected) && same(getConfig().blocklist, expected));
  assert.ok(same(state.config.blocklist, expected) && same(config.blocklist, initial));
  assert.ok(api.deviceReady(state.config, 'blocklist') && state.settingsDirty);
  assert.equal(d.overlay.dataset.closing, '1');
});

for (const reject of [false, true]) {
  test('blocklist / member ABA ignores late ' + (reject ? 'error' : 'success'), appDom, async t => {
    const gates = Array.from({ length: 3 }, () => Promise.withResolvers());
    const { open, seen, w, list } = await browser(t, { members: n => gates[n].promise });
    const d = await open();
    d.group(2);
    d.group(1);
    gates[2].resolve([list(11, 'latest'), list(12, 'other')]);
    await tick();
    const search = d.node('#bl-search');
    search.value = 'late';
    search.dispatchEvent(new w.Event('input'));
    d.check(11);
    const status = d.status();
    const check = d.node('[data-uid="11"]');
    gates[1].resolve([list(23)]);
    if (reject) gates[0].reject(new Error('fixture'));
    else gates[0].resolve([list(12)]);
    await tick();
    const current = d.node('#bl-search');
    const kept = d.node('[data-uid="11"]') === check && !check.checked;
    t.diagnostic('search_preserved=' + (current === search && current?.value === 'late') +
      ' selection_preserved=' + kept + ' status_preserved=' + (d.status() === status));
    assert.ok(current === search && current.value === 'late' && kept);
    assert.ok(!d.node('[data-uid="12"]') && d.status() === status);
    d.click('#bl-cancel');
    assert.equal(seen.posts, 0);
  });
}

for (const close of ['cancel', 'backdrop', 'cross']) {
  test('blocklist / late save after ' + close + ' leaves reopened modal and config alone', appDom, async t => {
    const gate = Promise.withResolvers();
    const { open, state, config, seen } = await browser(t, {
      async deliver() { await gate.promise; if (close === 'backdrop') throw new Error('fixture'); }
    });
    const first = await open();
    first.check(11);
    first.save();
    await tick();
    if (close === 'backdrop') first.overlay.click();
    else first.click(close === 'cross' ? '.model-modal-close' : '#bl-cancel');
    assert.ok(first.overlay.isConnected && first.overlay.dataset.closing === '1');
    const status = first.status();
    const second = await open();
    second.check(12);
    const next = second.status();
    gate.resolve();
    await tick();
    t.diagnostic('global_unchanged=' + (state.config === config) + ' new_modal_unchanged=' +
      (second.status() === next && !second.overlay.dataset.closing) + ' readback=' + (seen.reads > 1));
    assert.ok(state.config === config && state.settingsDirty);
    assert.ok(second.node('[data-uid="12"]').checked && second.status() === next && !second.overlay.dataset.closing);
    assert.ok(first.status() === status);
    assert.equal(seen.posts, 1);
    assert.equal(seen.reads, 2);
    assert.equal(seen.uncached, true);
  });
}

for (const mode of ['capability', 'background', 'remount', 'cancel', 'save', 'mutation']) {
  test('blocklist / zero writes on ' + mode, appDom, async t => {
    const { open, seen, state, w } = await browser(t);
    if (mode === 'capability') w.api = Object.assign((...args) => api(...args), { configRevision: api.configRevision });
    const d = await open();
    d.check(11);
    if (mode === 'background') state.config = await api('/api/config');
    if (mode === 'remount') state.settingsFormEpoch++;
    if (mode === 'save') state.settingsSaveEpoch++;
    if (mode === 'mutation') state.config.allow.groups.pop();
    if (mode === 'cancel') d.click('#bl-cancel');
    const before = structuredClone(snapshot());
    d.node('#bl-save').dispatchEvent(new w.Event('click'));
    await tick();
    assert.equal(seen.posts, 0);
    assert.ok(same(snapshot(), before) && state.settingsDirty);
    if (mode === 'capability') assert.match(d.status(), /刷新/);
  });
}

for (const mode of ['runtime', 'incomplete', 'unsigned', 'wrong', 'network', 'changed', 'unavailable', 'unprotected']) {
  test('blocklist / verify without retry on ' + mode, appDom, async t => {
    const { open, seen, state, config, count } = await browser(t, {
      rebuild() { if (mode === 'runtime') throw new Error('fixture'); },
      deliver(response) {
        if (mode === 'incomplete') delete response.body.config;
        if (mode === 'unsigned') response.headers.delete('X-Config-Revision');
        if (mode === 'wrong') response.body.config.blocklist = initial;
        if (mode === 'network') throw new Error('fixture');
        if (mode === 'changed') updateConfig({ allow: { groups: [] } });
      },
      readback(response) {
        if (mode === 'unavailable') throw new Error('fixture');
        if (mode === 'unprotected') response.headers.delete('X-Config-Device');
      }
    });
    const d = await open();
    const generation = getConfigGeneration();
    d.check(11);
    d.save();
    await tick();
    d.save();
    await tick();
    assert.equal(seen.posts, 1);
    assert.equal(seen.reads, 2);
    assert.equal(seen.uncached, true);
    assert.equal(count.rebuilds, 1);
    assert.equal(getConfigGeneration(), generation + (mode === 'changed' ? 2 : 1));
    assert.ok(same(saved(), cleared));
    assert.ok(state.config === config && state.settingsDirty && !d.overlay.dataset.closing);
    assert.match(d.status(), mode === 'runtime' ? /运行/ : /核对/);
  });
}

for (const mode of ['edit', 'page', 'close', 'replace']) {
  test('blocklist / stale readback after ' + mode, appDom, async t => {
    const gate = Promise.withResolvers();
    const { open, seen, state, config } = await browser(t, { readback: () => gate.promise });
    const d = await open();
    d.check(11);
    d.save();
    await tick();
    if (mode === 'edit') { d.check(12); d.check(12); }
    if (mode === 'page') state.settingsEditEpoch++;
    if (mode === 'close') d.click('#bl-cancel');
    if (mode === 'replace') await open();
    const status = d.status();
    gate.resolve();
    await tick();
    assert.equal(seen.posts, 1);
    assert.equal(seen.reads, 2);
    assert.ok(state.config === config && state.settingsDirty && d.status() === status);
    if (mode !== 'close') assert.ok(!d.overlay.dataset.closing);
  });
}

test('blocklist / cached caller or old server cannot send a protected write', appDom, async t => {
  const { open, config, count, seen } = await browser(t, {
    initial(response) { response.headers.delete('X-Config-Device'); }
  });
  assert.ok(api.configRevision(config));
  const before = structuredClone(snapshot());
  for (const options of [{}, { configSnapshot: config }]) {
    for (const body of [replace({}), { blocklist: { 1: [] }, allow: { private: [] } }]) {
      await assert.rejects(api('/api/config?force=1', { ...options, method: 'POST', body: JSON.stringify(body) }),
        error => error.code === 'CONFIG_STALE');
    }
  }
  const d = await open();
  assert.match(d.status(), /刷新/);
  d.check(11);
  d.save();
  await tick();
  assert.equal(seen.posts, 0);
  unchanged(before, count);
});

test('blocklist / detached row and reverted edits cannot submit', appDom, async t => {
  const { open, count, w, seen, state } = await browser(t);
  state.settingsDirty = false;
  const d = await open();
  const old = d.node('[data-uid="11"]');
  d.group(2);
  await tick();
  old.checked = true;
  old.dispatchEvent(new w.Event('change'));
  d.check(23);
  d.check(23);
  assert.ok(d.node('#bl-diff').hidden);
  const before = structuredClone(snapshot());
  d.save();
  await tick();
  assert.equal(d.overlay.dataset.closing, '1');
  assert.equal(seen.posts, 0);
  assert.equal(state.settingsDirty, false);
  unchanged(before, count);
});

test('blocklist / member delivery after close cannot update the fading window', appDom, async t => {
  const gate = Promise.withResolvers();
  const { open, seen, list } = await browser(t, { members: () => gate.promise });
  const d = await open();
  d.click('#bl-cancel');
  assert.ok(d.overlay.isConnected && d.overlay.dataset.closing === '1');
  const content = d.node('#bl-right').innerHTML;
  gate.resolve([list(11)]);
  await tick();
  assert.ok(d.node('#bl-right').innerHTML === content);
  assert.equal(seen.posts, 0);
});
