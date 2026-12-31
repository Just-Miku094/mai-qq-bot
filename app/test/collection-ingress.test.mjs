import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { after, test } from 'node:test';

const root = mkdtempSync(join(tmpdir(), 'reaction-'));
process.env.QQ_AGENT_DATA_DIR = root;
after(() => rmSync(root, { recursive: true, force: true }));
const { DEFAULT_CONFIG, setRuntimeConfig } = await import('../src/core/config.js');
const { ChatStore } = await import('../src/core/store.js');
const { createIngress } = await import('../src/console/ingress.js');
const chat = 'group:1';
const message = (mid, from = 42, group = 1) => ({
  post_type: from === 88 || from === 89 ? 'message_sent' : 'message',
  message_type: 'group', message_id: mid, group_id: group, user_id: from,
  sender: { user_id: from }, message: [{ type: 'text', data: { text: 'body' } }]
});
const recall = (mid = 701) => ({ post_type: 'notice', notice_type: 'group_recall', group_id: 1, message_id: mid });
const { drainApplication } = await import('../src/console/shutdown.js');
const { openMediaIntake } = await import('../src/core/media-lifecycle.js');
const noop = () => {};
function fixture(t, options = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.UTC(2026, 2, 2, 12) });
  const config = (active = true, change = () => {}) => {
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.runtime = { ...cfg.runtime, mode: 'active', paused: false };
    cfg.allow = { groups: ['1', '2'], private: ['42'] };
    cfg.blocklist = { 1: ['99'] };
    cfg.messageTypes.enrichTimeoutMs = 250;
    cfg.timeControl = { enabled: !active, schedule: { mode: 'custom', windows: [] }, overrides: {} };
    change(cfg);
    setRuntimeConfig(cfg);
  };
  config();
  const store = new ChatStore(0, { dataDir: mkdtempSync(join(root, 'data-')) });
  const wakes = [], views = [], logs = [], queries = [];
  const gate = Promise.withResolvers();
  const onebot = {
    connected: true, socket: {}, selfId: '88',
    async getGroupMemberInfo(id, uid, signal) {
      queries.push({ id, uid, signal });
      if (options.hold && queries.length === 1) return gate.promise;
      if (options.reject) throw new Error('fake');
      return { card: 'name' + this.selfId };
    }
  };
  const input = createIngress({
    onebot, store, log: msg => logs.push(msg), emit: name => views.push(name),
    adminServices: { handleGroupMessage: options.admin || (() => false), handlePrivateMessage: () => false },
    getIdentityPilot: () => null, getSlangPilot: () => null,
    pluginRegistry: { observe() {} }, stickers: { autoCollect: options.collect || (() => {}) },
    livingMemory: {}, orchestrator: { onIncoming: key => wakes.push(key) }, catchUpDelayMs: 60000
  });


  function status(account = '88', connected = true) {
    onebot.selfId = account;
    onebot.connected = connected;
    input.scheduleCatchUp({ connected });
  }
  t.after(async () => {
    input.abortIngress();
    gate.resolve();
    await Promise.allSettled([...input.ingress.values(), ...input.deferredIngestTasks]);
    await tick();
    if (!options.drained) store.close();
    openMediaIntake();
  });
  return { onebot, store, gate, queries, logs, wakes, views, config, input,
    send: input.handleOneBotEvent, status };
}
function stop(f, graceMs) {
  const drainer = { drain: noop };
  f.orchestrator = { beginShutdown: noop, beginDrain: noop, abortAll: noop, runTasks: new Set() };
  Object.assign(f.onebot, { beginDrain: noop, abortRequests: noop, close: noop });
  return drainApplication({
    ...f.input, graceMs, onebot: f.onebot, orchestrator: f.orchestrator,
    store: f.store, log: line => f.logs.push(line),
    stopProducers: () => [], stopPilots: () => [],
    dailyMoments: { abort: noop }, qzoneInteractions: { abort: noop },
    lifeFeed: drainer, groupGame: drainer, groupDigest: drainer, adminBriefing: drainer,
    styleDistiller: drainer, livingMemory: drainer, sender: drainer,
    pluginRegistry: { stop: noop }, autoUpdate: { stop: noop }, mcpManager: { close: noop },
    memory: { close: noop }, sessions: { pendingWrites: () => [] },
    server: { close: callback => callback() }, sseClients: [], httpTasks: new Set()
  });
}

for (const failure of ['sync', 'async']) {
  test('collection / isolated ' + failure + ' exception preserves dispatch', async t => {
    const f = fixture(t, { collect() {
      if (failure === 'sync') throw new Error('private fixture');
      return Promise.reject(new Error('private fixture'));
    } });
    await f.send(message(701));
    await tick();
    assert.deepEqual(f.wakes, [chat]);
    assert.equal(f.input.collectionTasks.size, 0);
    assert.equal(f.logs.length, 1);
    assert.doesNotMatch(f.logs[0], /private fixture/);
  });
}

for (const mode of ['recalled', 'recall disabled', 'recalled elsewhere', 'removed', 'quiet', 'blocked', 'relogin', 'stop', 'duplicate status']) {
  test('collection / after admission / ' + mode, async t => {
    const gate = Promise.withResolvers();
    const starts = [];
    const f = fixture(t, {
      admin: () => gate.promise,
      collect: (...args) => starts.push(args)
    });
    const event = message(701);
    event.message.push({ type: 'image', data: { file: 'sticker.jpg', sub_type: 1 } });
    const work = f.send(event);
    await tick();
    if (mode === 'quiet') f.config(false);
    if (mode === 'blocked') f.config(true, cfg => { cfg.blocklist[1] = ['42']; });
    if (mode === 'recall disabled') f.config(true, cfg => { cfg.conversation.recallSyncEnabled = false; });
    if (mode.startsWith('recall')) await f.send({ ...recall(), group_id: mode === 'recalled elsewhere' ? 2 : 1 });
    if (mode === 'removed') f.store.db.exec('DELETE FROM messages');
    if (mode === 'relogin') { f.status('89'); f.status(); }
    if (mode === 'stop') { f.input.stopIngress(); f.input.resumeIngress(); }
    if (mode === 'duplicate status') { f.status(); f.status(); }
    gate.resolve(false);
    await work;
    await tick();
    assert.equal(starts.length, Number(['recall disabled', 'recalled elsewhere', 'duplicate status'].includes(mode)));
    if (starts.length) assert.equal(starts[0][2].account, '88');
  });
}

for (const mode of ['withdraw', 'other chat', 'disabled', 'disconnect', 'quiet', 'ABA', 'expired stop']) {
  test('collection / abort and source confirmation / ' + mode, async t => {
    const done = Promise.withResolvers();
    let scope;
    const f = fixture(t, { collect(key, row, ctx) {
      assert.equal(f.input.collectionTasks.size, 1);
      scope = ctx;
      return done.promise;
    } });
    await f.send(message(701));
    await tick();
    assert.ok(scope?.current());
    assert.deepEqual(f.wakes, [chat]);
    if (mode === 'withdraw') await f.send(recall());
    if (mode === 'other chat') await f.send({ ...recall(), group_id: 2 });
    if (mode === 'disabled') {
      f.config(true, cfg => { cfg.conversation.recallSyncEnabled = false; });
      await f.send(recall());
    }
    if (mode === 'disconnect') f.status('88', false);
    if (mode === 'quiet') f.config(false);
    if (mode === 'ABA') { f.status('89'); f.status(); }
    if (mode === 'expired stop') { f.input.stopIngress(); f.input.resumeIngress(); }
    assert.equal(scope.current(), ['other chat', 'disabled'].includes(mode));
    assert.equal(scope.signal.aborted, ['withdraw', 'disconnect', 'ABA', 'expired stop'].includes(mode));
    assert.equal(scope.deadlineSignal.aborted, ['disconnect', 'ABA'].includes(mode));
    done.resolve();
    await tick();
    assert.equal(f.input.collectionTasks.size, 0);
  });
}

for (const [name, grace, delay] of [['short',6000,850], ['hung',6000,null], ['immediate',0,null],
  ['clamped',50000,null], ['rejected',5000,300], ['two tasks',1000,700]]) {
  test('collection / shared shutdown / ' + name, async t => {
    const gates = [Promise.withResolvers(), Promise.withResolvers()];
    const started = [];
    const options = { collect(chatKey, entry, scope) {
      started.push(scope);
      return gates[started.length - 1].promise;
    } };
    const f = fixture(t, options);
    t.mock.method(performance, 'now', () => Date.now());
    await f.send(message(701));
    if (name === 'two tasks') await f.send(message(702));
    const limit = Math.min(12000, grace);
    assert.equal(f.input.collectionTasks?.size, started.length);
    const at = Date.now();
    let closedAt = null;
    const close = f.store.close.bind(f.store);
    f.store.close = () => { options.drained = true; closedAt = Date.now() - at; close(); };
    const stopping = stop(f, grace);
    await tick();
    assert.equal(started[0].signal.aborted, true);
    const advance = async ms => { t.mock.timers.tick(ms); await tick(); };
    if (limit) {
      assert.equal(started[0].deadlineSignal.aborted, false);
      await advance((delay ?? limit) - 1);
      assert.equal(closedAt, null);
      assert.equal(started[0].deadlineSignal.aborted, false);
      await advance(1);
    }
    if (delay !== null) {
      if (name === 'rejected') gates[0].reject(new Error('fake'));
      else gates[0].resolve();
      await tick();
    }
    if (name === 'two tasks') {
      assert.equal(closedAt, null);
      await advance(limit - delay);
    }
    for (let i = 0; i < 4; i++) await advance(0);
    await stopping;
    assert.equal(closedAt, name === 'two tasks' ? limit : delay ?? limit);
    assert.equal(f.input.collectionTasks.size, 0);
    for (const g of gates.slice(0, started.length)) g.reject(new Error('late'));
    await tick();
    assert.ok(started.every(task => !task.current()));
  });
}
