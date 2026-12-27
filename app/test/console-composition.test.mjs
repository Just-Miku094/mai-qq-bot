import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'console-composition-'));
process.env.QQ_AGENT_DATA_DIR = dir;
process.env.QQ_AGENT_SKIP_NETWORK_PROBES = '1';
process.env.QQ_AGENT_SKIP_INDEX_WARM = '1';
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const api = await import('../src/console/app.js');
const { installManualFriendReviewRoute } = await import('../src/console/manual-friend-review-route.js');
const { createConsoleEvents } = await import('../src/console/composition/events.js');
const { createConsoleMaintenance } = await import('../src/console/composition/maintenance.js');
const { createProtocolUpdates } = await import('../src/console/composition/protocol-updates.js');
const { createConsolePilots } = await import('../src/console/composition/pilots.js');
const log = () => {};

test('console facade keeps public member order, descriptors, arity and extension boundary', async () => {
  assert.deepEqual(Object.keys(api), ['createApp', 'sessionsDirSignature', 'usageCacheSignature']);
  const app = api.createApp({ log });
  try {
    const objects = 'server onebot store memory livingMemory stickers sender sessions orchestrator dailyMoments lifeFeed qzoneInteractions socialTopology assetObserver autoUpdate'.split(' ');
    const fields = {
      snowlumaUpdater: 'rw', incidentPilot: 'ro', incidentPilotStatus: 0, retentionPruneTargets: 0,
      snowlumaBaselineAlign: 0, captureIncident: 1, identityPilot: 'ro', identityPilotStatus: 0,
      slangPilot: 'ro', slangPilotStatus: 0, start: 0, stop: 0, emit: 2, getConfig: 0,
      updateConfig: 1, addRoute: 4, listRoutes: 0, auditWrite: 2
    };
    assert.deepEqual(Reflect.ownKeys(app), [...objects, ...Object.keys(fields)]);
    for (const [key, d] of Object.entries(Object.getOwnPropertyDescriptors(app))) {
      assert.ok(d.configurable && d.enumerable, key);
      if (typeof fields[key] === 'string') {
        assert.equal(typeof d.get, 'function', key);
        assert.equal(typeof d.set, fields[key] === 'rw' ? 'function' : 'undefined', key);
      } else {
        assert.equal(d.writable, true, key);
        assert.equal(typeof d.value, objects.includes(key) ? 'object' : 'function', key);
        if (typeof d.value === 'function') assert.equal(d.value.length, fields[key], key);
      }
    }
    const routes = JSON.parse(fs.readFileSync('test/fixtures/console-routes.snapshot.json', 'utf8'));
    assert.deepEqual(app.listRoutes(), routes.slice(0, -1));
    installManualFriendReviewRoute(app);
    assert.deepEqual(app.listRoutes(), routes);
    const replacement = { async status() { return { installed: false }; } };
    let seen = 0;
    app.snowlumaUpdater = { ...replacement, status() { seen++; return replacement.status(); } };
    await app.snowlumaBaselineAlign();
    assert.equal(seen, 1);
    assert.deepEqual(app.retentionPruneTargets().map(t => t.name), [
      '身份台账', '关系台账', '异常台账', '运行台账', '发送台账', '会话留档', '留档压缩',
      'SQLite 维护', '副作用账本', '人物记忆'
    ]);
  } finally {
    const stopping = app.stop();
    assert.equal(app.stop(), stopping);
    await stopping;
    assert.equal(await app.start(), null);
  }
});

test('retention callbacks consult the current instance even after the task list was built', () => {
  const pilots = { identityPilot: null, incidentPilot: null };
  const jobs = createConsoleMaintenance({ pilots, log });
  try {
    const [identity, relation, incident] = jobs.retentionPruneTargets();
    assert.equal(identity.run(), undefined);
    for (const code of ['first', 'replacement']) {
      pilots.identityPilot = { identityStore: { pruneLedgers: () => code }, pruneRelationshipHistory: () => code };
      pilots.incidentPilot = { pruneResolvedIncidents: () => code };
      for (const target of [identity, relation, incident]) assert.equal(target.run(), code);
    }
    pilots.incidentPilot = pilots.identityPilot = null;
    for (const target of [identity, relation, incident]) assert.equal(target.run(), undefined);
  } finally {
    jobs.clearTimeControlTimer();
    jobs.releaseTimeControl();
  }
});

test('event streams are instance-local, resolve sessions late and fall back when a view fails', () => {
  const writes = [];
  let lookup = 0;
  const make = () => createConsoleEvents({ log, sseBacklogLimit: 1024, sseHeartbeatMs: 60000,
    getSessions() { lookup++; throw new Error('no session'); }, getStore: () => null });
  const a = make(), b = make();
  try {
    a.sseClients.add({ write: line => writes.push(line) });
    b.emit('session-update', 'ignored');
    assert.equal(lookup, 0);
    a.emit('session-update', 'example');
    assert.equal(lookup, 1);
    assert.deepEqual(writes, ['event: session-update\ndata: "example"\n\n']);
  } finally {
    clearInterval(a.sseHeartbeat);
    clearInterval(b.sseHeartbeat);
  }
});

test('protocol update instances cannot share a replacement or reschedule after stop', async (t) => {
  const timers = [];
  const a = createProtocolUpdates({ log }), b = createProtocolUpdates({ log });
  const pending = Promise.withResolvers();
  const finished = Promise.withResolvers();
  const later = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, delay, ...args) => {
    if (delay !== 120000 && delay !== 6 * 3600000) return later(fn, delay, ...args);
    const token = { fn, delay, unref() {} };
    timers.push(token);
    return token;
  });
  a.updater = { status() { finished.resolve(); return pending.promise; } };
  assert.notEqual(a.updater, b.updater);
  a.scheduleFirstCheck();
  assert.equal(timers[0].delay, 120000);
  const oldRuntime = process.env.QQ_AGENT_RUNTIME;
  process.env.QQ_AGENT_RUNTIME = 'host';
  try {
    timers[0].fn();
    await finished.promise;
    a.stopChecks();
    pending.resolve({ installed: false });
    await new Promise(resolve => setImmediate(resolve));
  } finally {
    if (oldRuntime === undefined) delete process.env.QQ_AGENT_RUNTIME;
    else process.env.QQ_AGENT_RUNTIME = oldRuntime;
    a.stopChecks();
    b.stopChecks();
  }
  assert.equal(timers.length, 1);
});

test('optional managers remain inactive at construction, stop through the supplied barrier', async () => {
  const order = [];
  const p = createConsolePilots({ log, moduleLog: () => log, autoUpdateOptions: {},
    onebot: { connected: false }, emit: log });
  for (const k of ['identityPilot', 'incidentPilot', 'slangPilot']) assert.equal(p[k], null);
  await Promise.all(p.stopPilots((name, task) => { order.push(name); return task(); }));
  assert.deepEqual(order, ['identity', 'slang', 'incident']);
});
