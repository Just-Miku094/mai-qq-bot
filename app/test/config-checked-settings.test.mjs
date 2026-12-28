// Exercise the form boundary with real atomic writes, fake timers and local dependencies.
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-checked-form-'));
process.env.QQ_AGENT_DATA_DIR = dir;
const { readConfigSnapshot, DEFAULT_CONFIG, getConfig, reloadConfig, updateConfig, getConfigConflict } =
  await import('../src/core/config.js');
const { registerConfigRoutes } = await import('../src/console/routes/config.js');
const { createRevisions } = await import('../src/console/config/revisions.js');
const { configEffects } = await import('../src/console/config/effects.js');
const sentinel = 'FIXTURE_NEVER_DISPLAY';
const file = path.join(dir, 'config.json');
const writeDisk = (cfg) => fs.writeFileSync(file, JSON.stringify(cfg));
beforeEach(() => {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.api.priceRemoteUrl = 'off';
  cfg.api.provider = 'a';
  cfg.api.baseUrl = 'https://alpha.invalid/v1';
  cfg.providers = [{ id: 'a', baseURL: cfg.api.baseUrl }, { id: 'b', baseURL: 'https://beta.invalid' }];
  cfg.providerKeys = { a: 'first', b: 'second' };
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
  const audits = [];
  const routes = new Map();
  const record = (name) => () => { calls.push(name); };
  const noop = () => {};
  const deps = {
    getConfig, updateConfig, getConfigConflict, dataDir: dir,
    readBody: async (req) => req.body, json: (_, status, body) => ({ status, body }),
    safeConfigWithAsrStatus: () => ({ safe: true }), getBoundServerHost: () => '127.0.0.1',
    stableJson: JSON.stringify, log: noop, configLog: noop, mcpLog: noop,
    auditWrite: (name, target, { req, ...payload }) => { audits.push({ name, target, payload }); }, emit: (name) => calls.push(name),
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
  async function revision() {
    let value;
    await routes.get('GET /api/config')({}, { setHeader(k,v) { if (k === 'X-Config-Revision') value = v; } });
    return value;
  }
  const send = (path, body, req = {}) => routes.get('POST ' + path)({ url: path, body, ...req }, {});
  const preview = body => send('/api/config/preview', body);
  const commit = (body, token, req) => send('/api/config/commit', { ...body, revision: token }, req);
  return { calls, revision, send, preview, commit, audits, routes };
}

async function draft(h, patch = { api: { temperature: 0 } }) {
  return { revision: await h.revision(), section: 'api', patch, keyIntent: { providerId: 'a', key: sentinel } };
}

function files() {
  return fs.readdirSync(dir).sort().map(n => [n, fs.readFileSync(path.join(dir, n), 'utf8')]);
}

test('no loading or disk mutation during invalid, cancelled and repeated previews through debounce', async t => {
  const h = harness();
  const body = await draft(h);
  const before = readConfigSnapshot();
  const listing = files();
  const conflict = getConfigConflict();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100 });
  const io = ['writeFileSync', 'mkdirSync', 'renameSync', 'copyFileSync', 'unlinkSync']
    .map(name => t.mock.method(fs, name));
  const net = t.mock.method(globalThis, 'fetch', () => { throw Error(sentinel); });
  for (let i = 0; i < 12; i++) {
    const result = await h.preview(body);
    assert.equal(result.status, 200);
    assert.equal(result.body.changed, true);
    assert.ok(result.body.impacts.includes('credentials'));
    assert.equal(JSON.stringify(result).includes(sentinel), false);
  }
  for (const invalid of [
    { patch: { [sentinel]: {} } }, { patch: { providers: [] } }, { patch: { providerKeys: { a: sentinel } } },
    { patch: { api: { __replace__: null } } }, { keyIntent: { providerId: sentinel, key: sentinel } },
    { force: true }, { section: sentinel }, { patch: { tts: {} } },
    { patch: { api: { fallback: { enabled: true, model: '', baseUrl: sentinel } } } }
  ]) {
    const r = await h.preview({ ...body, ...invalid });
    assert.equal(r.status, 400);
    assert.equal(JSON.stringify(r).includes(sentinel), false);
  }
  assert.equal((await h.send('/api/config/preview',body,{ aborted: true })).status,503);
  t.mock.timers.tick(2000);
  assert.deepEqual([...io, net].map(fn => fn.mock.callCount()), Array(6).fill(0));
  assert.deepEqual(files(), listing);
  assert.deepEqual(getConfigConflict(), conflict);
  assert.deepEqual(readConfigSnapshot(), before);
  assert.deepEqual(h.calls, []);
  assert.deepEqual(h.audits, []);
});

test('only a preview of this exact draft can authorize one combined, redacted commit', async t => {
  const h = harness();
  const body = await draft(h);
  const second = await draft(h);
  assert.notEqual(second.revision, body.revision);
  const reply = await h.preview(body);
  const token = reply.body.revision;
  assert.equal((await h.commit(body, body.revision)).status, 409);
  assert.equal((await h.commit({ ...body, keyIntent: { ...body.keyIntent, key: 'other' } },token)).status,409);
  assert.equal((await h.commit({ ...body, patch: { api: { temperature: 1 } } },token)).status,409);
  assert.equal((await h.commit(body,token,{ url: '/api/config/commit?force=1' })).status,400);
  const renames = t.mock.method(fs, 'renameSync');
  const [first, other] = await Promise.all([h.commit(body, token), h.commit(body, token)]);
  assert.deepEqual([first.status, other.status], [200,409]);
  assert.equal(first.body.committed,true);
  assert.equal((await h.preview(second)).status,409);
  assert.equal(renames.mock.callCount(),1);
  assert.equal(h.audits.length,1);
  assert.equal(JSON.stringify([first, other, h.audits]).includes(sentinel),false);
  const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(disk.api.temperature,0);
  assert.deepEqual(disk.providerKeys,{ a: sentinel, b: 'second' });
  assert.deepEqual(h.calls, ['status']);
});

test('stale tabs and inflight uploads cannot overwrite a newer commit or an external editor', async () => {
  const slow = Promise.withResolvers();
  const waiting = Promise.withResolvers();
  const h = harness({ readBody: async req => {
    if (req.slow) { waiting.resolve(); await slow.promise; }
    return req.body;
  } });
  const body = await draft(h);
  const { revision } = (await h.preview(body)).body;
  const request = h.commit(body,revision,{ slow: true });
  await waiting.promise;
  assert.equal((await h.send('/api/config', { api: { temperature: 0.71 } })).status, 200);
  slow.resolve();
  assert.equal((await request).status, 409);
  assert.equal(getConfig().api.temperature, 0.71);
  const tab = await draft(h);
  const ticket = (await h.preview(tab)).body.revision;
  writeDisk({ ...getConfig(), outside: sentinel });
  const listing = files();
  assert.equal((await h.preview(tab)).status, 409);
  assert.equal((await h.commit(tab,ticket)).status, 409);
  assert.equal(await h.revision(), undefined);
  assert.deepEqual(files(),listing);
  assert.equal(getConfig().providerKeys.a, 'first');
});

test('commit rechecks revision after waiting for a previous runtime action', async () => {
  const entered = Promise.withResolvers();
  const wait = Promise.withResolvers();
  const h = harness({ mcpManager: { reload() { entered.resolve(); return wait.promise; } } });
  const first = h.send('/api/config', { mcp: { enabled: false } });
  await entered.promise;
  const form = await draft(h);
  const token = (await h.preview(form)).body.revision;
  const queued = h.commit(form,token);
  updateConfig({ api: { model: 'newer' } });
  wait.resolve();
  await first;
  assert.equal((await queued).status,409);
  assert.equal(getConfig().api.model,'newer');
  assert.equal(getConfig().providerKeys.a,'first');
});

test('generation, current memory, TTL and app instance are all checked independently', async () => {
  const h = harness();
  const b = await draft(h);
  assert.equal((await harness().preview(b)).status,409);
  const same = readConfigSnapshot();
  const again = createRevisions();
  let now = 10;
  const rev = createRevisions(() => now);
  const token = rev.issue(same);
  assert.equal(again.matches(token, same),false);
  assert.equal(rev.matches(token, { ...same, generation: same.generation + 1 }),false);
  assert.equal(rev.matches(token, { ...same, diskText: 'edited' }),false);
  assert.equal(rev.matches(token, { ...same, config: {} }),false);
  now += 599999;
  assert.equal(rev.matches(token, same),true);
  now++;
  assert.equal(rev.matches(token, same),false);
  reloadConfig();
  assert.equal((await h.preview(b)).status,409);
});

test('writer-only edits keep the schedule, changed schedules report a post-write failure', async () => {
  const h = harness({ dailyMoments: { reconfigure() { throw Error(sentinel); } } });
  const writer = { mode: 'follow' };
  const w = { section: 'moments', patch: { dailyMoments: { writer } }, revision: await h.revision() };
  const p = await h.preview(w);
  assert.equal(p.status,200);
  assert.ok(p.body.impacts.includes('writer'));
  assert.ok(!p.body.impacts.includes('schedule'));
  assert.equal((await h.commit(w,p.body.revision)).status,200);
  const edit = { section: 'moments', revision: await h.revision(),
    patch: { dailyMoments: { enabled: !getConfig().dailyMoments.enabled } } };
  const plan = await h.preview(edit);
  assert.ok(plan.body.impacts.includes('schedule'));
  const r = await h.commit(edit, plan.body.revision);
  assert.equal(r.status,500);
  assert.equal(r.body.committed,true);
  assert.equal(r.body.code,'CONFIG_RUNTIME');
  assert.ok(!JSON.stringify(r).includes(sentinel));
  assert.equal(getConfig().dailyMoments.enabled, edit.patch.dailyMoments.enabled);
});

test('no-op, read failure, drain and remote binding are fail-safe', async () => {
  const h = harness();
  const empty = { section:'api', patch:{}, revision: await h.revision() };
  const plan = await h.preview(empty);
  assert.deepEqual(plan.body.changedSections, []);
  const noop = await h.commit(empty,plan.body.revision);
  assert.equal(noop.body.changed, false);
  assert.equal(h.audits.length, 0);
  const remote = harness({ getBoundServerHost: () => '0.0.0.0' });
  assert.equal((await remote.preview(await draft(remote))).body.code,'CONFIG_REMOTE');
  assert.equal((await harness({ isStopping: () => true }).preview(empty)).status,503);
  const malformed = harness({ readBody() { throw Object.assign(Error(sentinel),{httpStatus:413}); } });
  assert.equal((await malformed.preview(empty)).status,413);
  assert.ok(!JSON.stringify(await malformed.preview(empty)).includes(sentinel));
  const revised = readConfigSnapshot().config;
  const after = structuredClone(revised);
  after.server.port++;
  after.store.maxMessagesPerChat++;
  after.conversation.mode = 'changed';
  after.plugins = {};
  after.mcp = {};
  after.api.priceRemoteUrl = sentinel;
  after.allowAllWhenEmpty = !after.allowAllWhenEmpty;
  const effects = configEffects(revised, after);
  for (const item of ['restart','storage','threads','plugins','mcp','prices','indexes']) {
    assert.ok(effects.impacts.includes(item),item);
  }
  assert.ok(!JSON.stringify(effects).includes(sentinel));
});

test('loopback HTTP requires auth, same origin and the right method, returns no secrets on any protected call', async t => {
  const { createConsoleHttp } = await import('../src/console/http-server.js');
  let stopping = false;
  const pass = 'fixture-auth-only';
  updateConfig({ server:{ token: pass } });
  const web = createConsoleHttp({ sessions: {}, log: () => {}, isStopping: () => stopping, getIncidentPilot: () => null });
  const h = harness({ json: web.json, readBody: web.readBody });
  for (const [route, handler] of h.routes) {
    const [verb, url] = route.split(' ');
    web.router.add(verb,url,handler);
  }
  const server = web.server;
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const auth = { 'x-console-token': pass, origin:base };
  async function request(suffix, data, code, headers = auth, method = 'POST') {
    const r = await fetch(base + '/api/config' + suffix, { method, headers,
      body: method === 'POST' ? (typeof data === 'string' ? data : JSON.stringify(data)) : undefined });
    const text = await r.text();
    assert.equal(r.status, code, suffix);
    assert.ok(!text.includes(sentinel));
    assert.ok(!text.includes(pass));
    if (code !== 405) assert.equal(r.headers.get('cache-control'), 'no-store');
    return { revision:r.headers.get('x-config-revision'), data: JSON.parse(text) };
  }
  for (const path of ['/preview','/commit']) {
    await request(path,{},401,{});
    await request(path,{},401,{ ...auth,origin:'https://cross.invalid' });
    await request(path,{},405,auth,'GET');
    await request(path,'{"' + sentinel,400);
  }
  const revision = (await request('',null,200,auth,'GET')).revision;
  assert.ok(revision);
  const d = { section: 'api', patch: { api: { temperature: 0 } }, keyIntent: { providerId: 'a', key: sentinel }, revision };
  await request('/preview',{ ...d, patch:{ [sentinel]: {} } },400);
  const p = await request('/preview', d,200);
  const final = { ...d, revision: p.data.revision };
  await request('/commit', final,200);
  await request('/commit', final,409);
  assert.equal(h.audits.length,1);
  assert.ok(!JSON.stringify(h.audits).includes(sentinel));
  stopping = true;
  await request('/preview',d,503);
  await request('/commit',final,503);
});
