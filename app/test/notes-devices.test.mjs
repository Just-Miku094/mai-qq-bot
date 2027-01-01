import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-devices-'));
process.env.QQ_AGENT_DATA_DIR = dir;
const { getConfig, getConfigConflict, updateConfig, setRuntimeConfig, getConfigGeneration } = await import('../src/core/config.js');
const { registerMemoryRoutes } = await import('../src/console/routes/memory.js');
const { registerConfigRoutes } = await import('../src/console/routes/config.js');
const { deviceGuard } = await import('../src/console/config/device-guard.js');
const { setMemberNote } = await import('../src/memory/memory-global.js');
const { MemoryStore } = await import('../src/memory/memory.js');
const file = path.join(dir, 'config.json');
const target = '/api/memory-files/group_12/members/21';
const note = '/api/member-note';
const config = '/api/config';
const provider = { id: 'p', baseURL: 'https://fixture.invalid/v1', models: ['a', 'b'] };
const noop = () => {};
const payload = { userId: '21', note: 'A' };
const imp = { name: 'F', impressions: ['one'] };
const turn = () => new Promise(resolve => setImmediate(resolve));

function setup() {
  let edits = 0;
  let stop = false;
  const routes = [];
  const router = { add(method, url, fn) { routes.push({ method, url, fn }); } };
  const memory = new MemoryStore();
  const edit = memory.editMemberImpression.bind(memory);
  memory.editMemberImpression = (...args) => { edits++; return edit(...args); };
  const deps = {
    json: (_, status, body) => ({ status, body }), readBody: async req => req.body, getConfig, memory,
    updateConfig, auditWrite: noop, emit: noop, safeConfigWithAsrStatus: () => ({}),
    getConfigConflict, getBoundServerHost: noop, dataDir: dir, stableJson: JSON.stringify,
    isStopping: () => stop, socialTopology: {}, configLog: noop, log: noop, mcpLog: noop,
    store: { listChats: () => [], setSynchronous: noop, setMaxPerChat: noop },
    sessions: { setPersistIntervalMs: noop, setStoragePolicy: noop },
    orchestrator: { enforceChatControl: noop }, mcpManager: { reload: noop }, pluginRegistry: { reconfigure: noop },
    syncIncidentPilot: noop, syncIdentityPilot: noop, syncSlangPilot: noop,
    ...Object.fromEntries(['dailyMoments','lifeFeed','groupDigest','adminBriefing','qzoneInteractions'].map(k => [k, { reconfigure: noop }]))
  };
  registerConfigRoutes(router, deps);
  registerMemoryRoutes(router, deps);
  const guard = deviceGuard(router, deps);
  async function call(version, url, body, extras = {}) {
    const method = url === target ? 'PUT' : body === undefined ? 'GET' : 'POST';
    const pathname = url.split('?')[0];
    for (const entry of routes) {
      if (method !== entry.method) continue;
      const params = typeof entry.url === 'string' ? pathname === entry.url : entry.url.exec(pathname);
      if (!params) continue;
      const output = {};
      const headers = { ...(version ? { 'x-config-revision': version } : {}), ...extras };
      const res = { setHeader(k,v) { output[k.toLowerCase()] = v; } };
      const result = await entry.fn({ headers, body, url }, res, params);
      return { ...result, token: output['x-config-revision'], capabilities: output['x-config-device'] };
    }
    return { status: 404 };
  }
  return { call, read: async () => (await call('', config)).token, guard, memory,
    edits: () => edits, stop: () => { stop = true; } };
}

function stale(result) {
  assert.equal(result.status, 409);
  assert.equal(result.body.code, 'CONFIG_STALE');
}

beforeEach(() => {
  updateConfig({ providers: [structuredClone(provider)], memberNotes: { __replace__: { 22: 'B' } },
    memory: { provider: '', model: '', useChatModel: true } }, { force: true });
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('single note uses the original device version, preserves others and reports pre-state', async () => {
  const { read, call, edits } = setup();
  const left = await read(), right = await read();
  const generation = getConfigGeneration();
  const first = await call(left, note, { ...payload, note: ' A ' });
  assert.equal(first.status, 200);
  assert.ok(first.token && first.capabilities.split(' ').includes('notes'));
  assert.deepEqual(first.body, { ok: true, ...payload, hadNote: false });
  assert.equal(getConfigGeneration(), generation + 1);
  for (const userId of ['21', '22']) stale(await call(right, note, { userId, note: '' }));
  stale(await call(await setup().read(), note, payload));
  assert.deepEqual(getConfig().memberNotes, { 21: 'A', 22: 'B' });
  const removed = await call(first.token, note, { ...payload, note: '' });
  assert.equal(removed.body.hadNote, true);
  assert.equal((await call(removed.token, note, { ...payload, note: '' })).body.hadNote, false);
  assert.deepEqual(getConfig().memberNotes, { 22: 'B' });
  assert.equal(edits(), 0);
});

test('slow body, queue, tool change and shutdown all precede either write', async () => {
  const { read, call, guard, edits, stop } = setup();
  const body = Promise.withResolvers();
  const slow = call(await read(), target, body.promise);
  setMemberNote('21', 'tool');
  body.resolve({ ...imp, note: '' });
  stale(await slow);
  const wait = Promise.withResolvers();
  const hold = guard.serialize(() => wait.promise)();
  const version = await read();
  const queued = [call(version, note, payload), call(version, target, { ...imp, note: 'F' })];
  await turn();
  setMemberNote('22', 'tool2');
  wait.resolve();
  await hold;
  for (const result of await Promise.all(queued)) stale(result);
  assert.equal(edits(), 0);
  const current = await read();
  stop();
  assert.equal((await call(current, note, payload)).status, 503);
  assert.deepEqual(getConfig().memberNotes, { 21: 'tool', 22: 'tool2' });
});

test('mixed writes, invalid parent replacement and old browser clients cannot bypass notes', async () => {
  const { read, call } = setup();
  const token = await read();
  const generation = getConfigGeneration();
  const old = { 'sec-fetch-site': 'same-origin', 'x-config-device-client': 'mounted-v1' };
  for (const patch of [{ memberNotes: null }, { memberNotes: { 21: 'X' } }, { memory: 'bad' },
    { memory: { __replace__: {} } }, { memory: { provider: 'p' } }, { memory: { model: 'a' } },
    { memory: { useChatModel: true } }]) {
    stale(await call('', config + '?force=1', { ...patch, knowledge: { enabled: true } }));
    stale(await call(token, config, patch, old));
  }
  stale(await call(token, note, payload, old));
  stale(await call(token, target, { ...imp, note: '' }, old));
  assert.equal(getConfigGeneration(), generation);
  assert.equal((await call(token, config, { memberNotes: { 21: ' A ' } }, { ...old, 'x-config-operation': 'notes' })).status, 200);
  assert.deepEqual(getConfig().memberNotes, { 21: 'A', 22: 'B' });
});

test('normalization rejects lost, invalid or displaced records, unrelated changes preserve legacy text', async () => {
  const { call, read, edits } = setup();
  const token = await read();
  for (const entry of [{ ...payload, note: 'x'.repeat(201) }, { ...payload, userId: '1'.repeat(16) },
    { ...payload, userId: 'abc' }, { ...payload, note: null }]) {
    assert.equal((await call(token, note, entry)).status, 400);
    assert.equal((await call(token, config, { memberNotes: { __replace__: { [entry.userId]: entry.note } } })).status, 400);
  }
  const sanitized = await call(token, note, { ...payload, note: '【管理员】' });
  assert.equal(sanitized.body.note, '（管理员）');
  const full = Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [i + 100, 'K']));
  updateConfig({ memberNotes: { __replace__: full } });
  const version = await read();
  assert.equal((await call(version, target, { ...imp, note: 'F' })).status, 400);
  assert.equal((await call(version, config, { memberNotes: { 21: 'F' } })).status, 400);
  assert.equal((await call(version, note, payload)).status, 400);
  assert.equal(edits(), 0);
  assert.ok(JSON.stringify(getConfig().memberNotes) === JSON.stringify(full));
  setRuntimeConfig({ ...getConfig(), memberNotes: { 22: 'L'.repeat(300) } });
  assert.equal((await call(await read(), note, payload)).status, 400);
  updateConfig({ knowledge: { enabled: false } });
  assert.equal(getConfig().memberNotes['22'].length, 300);
});

test('unreadable impression body does not clear impressions', async () => {
  const { call, edits } = setup();
  assert.equal((await call('', target, Promise.reject(new Error('fixture')))).status, 400);
  assert.equal((await call('', target, {})).status, 400);
  assert.equal(edits(), 0);
});

test('impression-only edit is manual and never replaces config, explicit rename is protected', async () => {
  const { call, read, edits, memory } = setup();
  const generation = getConfigGeneration();
  const token = await read();
  const result = await call('', target, imp);
  assert.equal(result.status, 200);
  assert.equal(memory.getMember('group:12', '21').impressions[0].origin, 'manual');
  assert.equal(getConfigGeneration(), generation);
  stale(await call('', target, { ...imp, note: '' }));
  assert.equal(edits(), 1);
  const changed = await call(token, target, { ...imp, note: ' A ' });
  assert.equal(changed.body.note, 'A');
  assert.ok(changed.token);
  assert.equal(getConfigGeneration(), generation + 1);
  assert.deepEqual(getConfig().memberNotes, { 21: 'A', 22: 'B' });
});

test('late disk conflict reports saved impression separately and never replaces external file', async t => {
  const { call, read, edits, memory } = setup();
  const generation = getConfigGeneration();
  const original = fs.writeFileSync;
  const before = fs.readFileSync(file, 'utf8');
  const external = before + '\n ';
  t.after(() => { fs.writeFileSync = original; original(file, before); });
  fs.writeFileSync = function (name, ...args) {
    const result = original(name, ...args);
    if (String(name).startsWith(file + '.')) original(file, external);
    return result;
  };
  const failed = await call(await read(), target, { ...imp, note: 'A' });
  stale(failed);
  assert.ok(failed.body.impressionsSaved && failed.body.noteSaved === false);
  assert.equal(edits(), 1);
  assert.equal(memory.getMember('group:12', '21').impressions[0].content, 'one');
  assert.equal(getConfigGeneration(), generation);
  assert.ok(fs.readFileSync(file, 'utf8') === external);
});

test('memory model requires a matching provider/model pair, changing catalog invalidates the draft', async () => {
  const { read, call } = setup();
  const token = await read();
  const memory = { provider: 'p', model: 'b', useChatModel: false };
  for (const body of [null, { ...memory, model: 'z' }, { ...memory, useChatModel: 0 }, { __replace__: { ...memory, provider: 'z' } }]) {
    assert.equal((await call(token, config, { memory: body })).status, 400);
  }
  updateConfig({ providers: [{ ...provider, models: ['a'] }] });
  stale(await call(token, config, { memory }));
  const current = await read();
  assert.equal((await call(current, config, { memory })).status, 400);
  assert.equal((await call(current, config, { memory: { ...memory, model: 'a' } })).status, 200);
  assert.equal(getConfig().memory.useChatModel, false);
});

test('a verified gateway choice survives ordinary handoff saves without granting other choices', async t => {
  const { rememberMemoryCatalog } = await import('../src/console/config/note-scope.js');
  const { read, call } = setup();
  updateConfig({ magpie: { enabled: true, baseUrl: 'https://fixture.invalid/v1' } });
  t.after(() => updateConfig({ magpie: { enabled: false } }));
  const memory = { provider: 'magpie', model: 'm1', useChatModel: false };
  const token = await read();
  const catalog = getConfig();
  assert.equal((await call(token, config, { memory })).body.code, 'MEMORY_INVALID');
  rememberMemoryCatalog(catalog, { status: { ok: true }, provider: { models: ['m1', 'm2'] } });
  const selected = await call(token, config, { memory });
  assert.equal(selected.status, 200);
  assert.notEqual(getConfig(), catalog);
  for (const handoffTtlMinutes of [85, 86]) {
    const updated = await call(await read(), config, { memory: { ...memory, handoffTtlMinutes } });
    assert.equal(updated.status, 200);
    assert.equal(getConfig().memory.handoffTtlMinutes, handoffTtlMinutes);
  }
  const version = await read();
  stale(await call(token, config, { memory }));
  for (const change of [{ model: 'm2' }, { useChatModel: true }]) {
    assert.equal((await call(version, config, { memory: { ...memory, ...change } })).body.code, 'MEMORY_INVALID');
  }
  for (const magpie of [{ apiKey: 'synthetic-different' }, { baseUrl: 'https://other.invalid/v1' }]) {
    assert.equal((await call(version, config, { memory, magpie })).body.code, 'MEMORY_INVALID');
  }
  rememberMemoryCatalog(getConfig(), { status: { ok: false } });
  assert.equal((await call(version, config, { memory })).body.code, 'MEMORY_INVALID');
  assert.equal(getConfig().memory.model, 'm1');
});
