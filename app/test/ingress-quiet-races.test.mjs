import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';

const root = mkdtempSync(join(tmpdir(), 'ingress-archive-'));
process.env.QQ_AGENT_DATA_DIR = root;
after(() => rmSync(root, { recursive: true, force: true }));
const { DEFAULT_CONFIG, setRuntimeConfig } = await import('../src/core/config.js');
const { ChatStore } = await import('../src/core/store.js');
const { createIngress } = await import('../src/console/ingress.js');
const { drainApplication } = await import('../src/console/shutdown.js');
const { openMediaIntake } = await import('../src/core/media-lifecycle.js');

const chat = 'group:1';
const noop = () => {};
const packet = (mid = 31) => ({
  post_type: 'message', message_type: 'group', group_id: 1, message_id: mid,
  sender: { user_id: 42, nickname: 'fixture' }, user_id: 42, self_id: 88,
  time: Math.floor(Date.now() / 1000),
  message: [{ type: 'at', data: { qq: String(mid + 100) } }, { type: 'text', data: { text: 'body' } }]
});

function fixture(t) {
  const now = Date.UTC(2026, 5, 15, 12);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  t.mock.method(performance, 'now', () => Date.now() - now);
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.allow = { groups: ['1'], private: [] };
  cfg.runtime = { ...cfg.runtime, mode: 'active', paused: false };
  cfg.timeControl = { enabled: true, schedule: { mode: 'custom', windows: [] }, overrides: {} };
  cfg.messageTypes.enrichTimeoutMs = 15000;
  cfg.store.blacklistKeywords = ['forbidden'];
  setRuntimeConfig(cfg);
  const dir = mkdtempSync(join(root, 'db-'));
  const store = new ChatStore(0, { dataDir: dir });
  const db = store.db;
  // Observe transient state changes too, including a possible pending→acked within one turn.
  db.exec(`
    CREATE TEMP TABLE trace(mid TEXT, status TEXT);
    CREATE TEMP TRIGGER track_insert AFTER INSERT ON messages BEGIN
      INSERT INTO trace VALUES (new.mid, new.state);
    END;
    CREATE TEMP TRIGGER track_state AFTER UPDATE OF state ON messages BEGIN
      INSERT INTO trace VALUES (new.mid, new.state);
    END;
    CREATE TEMP TRIGGER track_delete AFTER DELETE ON messages BEGIN
      INSERT INTO trace VALUES (old.mid, 'deleted');
    END;
  `);
  const trace = (mid = 31) => db.prepare('SELECT status FROM trace WHERE mid=? ORDER BY rowid')
    .all(String(mid)).map(row => row.status);
  const sideEffects = [];
  const spy = name => () => { sideEffects.push(name); return false; };
  t.mock.method(globalThis, 'fetch', spy('fetch'));
  const logs = [];
  const replies = Promise.withResolvers();
  const signals = [];
  const onebot = {
    connected: true, selfId: '88', beginDrain: noop, abortRequests: noop, close: noop,
    async getGroupMemberInfo(_group, _user, signal) {
      signals.push(signal);
      return replies.promise; // A transport may complete even after it was cancelled.
    }
  };
  const orchestrator = {
    onIncoming: spy('wake'), beginDrain: noop, beginShutdown: noop, abortAll: noop, runTasks: new Set()
  };
  const input = createIngress({
    onebot, store, log: line => logs.push(line), emit: noop, orchestrator,
    adminServices: { handleGroupMessage: spy('admin') }, groupGame: {},
    getIdentityPilot: () => ({ observeMessage: spy('identity') }),
    getSlangPilot: () => ({ observeMessage: spy('slang') }),
    pluginRegistry: { observe: spy('plugin') }, stickers: { autoCollect: spy('sticker') },
    livingMemory: { captureIncoming: spy('capture') }
  });
  let closed = false;
  const close = store.close.bind(store);
  const snapshots = [];
  store.close = () => {
    snapshots.push(db.prepare('SELECT mid,state,text FROM messages ORDER BY id').all());
    closed = true;
    close();
  };
  // Observe late SQL attempts even when the application swallows a closed-handle exception.
  const prepare = db.prepare.bind(db);
  t.mock.method(db, 'prepare', (...args) => {
    if (closed) sideEffects.push('SQL after close');
    return prepare(...args);
  });
  t.after(async () => {
    input.abortIngress();
    replies.resolve(null);
    await Promise.allSettled([...input.ingress.values(), ...input.deferredIngestTasks]);
    if (!closed) store.close();
    openMediaIntake();
  });
  const archived = (mid = 31) => {
    const row = store.findByMid(chat, mid);
    assert.deepEqual(trace(mid), ['deferred', 'acked']);
    assert.deepEqual([row.state, row.release_state, row.deferred_at], ['acked', '', 0]);
    assert.equal(store.unreadCount(chat), 0);
    return row;
  };
  async function start(mid = 31) {
    await input.handleOneBotEvent(packet(mid));
    await turn();
    const row = store.findByMid(chat, mid);
    assert.deepEqual([row.state, row.release_state], ['deferred', 'acked']);
    assert.deepEqual(trace(mid), ['deferred']);
    if (mid === 31) assert.equal(signals.length, 1);
    return row;
  }
  async function finish(card = 'enriched') {
    replies.resolve({ card });
    await turn();
    assert.equal(input.deferredIngestTasks.size, 0);
    assert.equal(input.ingress.size, 0);
    assert.deepEqual(sideEffects, []);
  }
  return { start, finish, store, trace, archived, input, signals, onebot, orchestrator, logs, snapshots };
}

for (const action of ['recall', 'sweep', 'settled', 'deleted']) {
  test('archive late lookup leaves an earlier decision untouched: ' + action, async t => {
    const f = fixture(t);
    const row = await f.start();
    const { store, input } = f;
    await input.handleOneBotEvent(packet());
    assert.equal(input.deferredIngestTasks.size, 1);
    if (action === 'recall') {
      await input.handleOneBotEvent({
        post_type: 'notice', notice_type: 'group_recall', group_id: 1,
        message_id: 31, operator_id: 42, user_id: 42, self_id: 88
      });
      assert.equal(f.archived().eventKind, 'recalled');
    } else if (action === 'sweep') {
      t.mock.timers.tick(250);
      assert.deepEqual(store.releaseStaleDeferred({ olderThanMs: 200 }), [chat]);
    } else if (action === 'settled') {
      assert.equal(store.updateDeferredMessage(chat, row.id, { text: 'finished elsewhere' }), 1);
      assert.equal(store.finalizeDeferred(chat, row.id), 'acked');
    } else {
      assert.ok(store.dropDeferredMessage(chat, row.id));
      assert.equal(store.findByMid(chat, 31), null);
    }
    const before = store.getMessage(chat, row.id);
    await f.finish();
    if (action === 'deleted') {
      assert.deepEqual(f.trace(), ['deferred', 'deleted']);
      assert.equal(store.getChatMeta(chat).total, 0);
    } else {
      await input.handleOneBotEvent(packet());
      await f.finish();
      assert.deepEqual(f.archived(), before);
    }
    assert.deepEqual(store.getMessage(chat, row.id), before);
    assert.equal(f.signals.length, 1);
    assert.equal(store.heldCount(chat), 0);
  });
}

function failOnce(t, store, name, afterWrite) {
  const original = store[name].bind(store);
  let injected = false;
  t.mock.method(store, name, (...args) => {
    if (injected) return original(...args);
    injected = true;
    if (afterWrite) original(...args);
    throw new Error('simulated write failure');
  });
  return () => assert.equal(injected, true);
}

for (const [name, update, finalize] of [
  ['update before', 'before'], ['update after', 'after'],
  ['release before', null, 'before'], ['release after', null, 'after'],
  ['failed update and release before', 'before', 'before'],
  ['failed update and release after', 'before', 'after']
]) {
  test('archive keeps a single release despite failure: ' + name, async t => {
    const f = fixture(t);
    const placeholder = await f.start();
    const checks = [];
    if (update) checks.push(failOnce(t, f.store, 'updateDeferredMessage', update === 'after'));
    if (finalize) checks.push(failOnce(t, f.store, 'finalizeDeferred', finalize === 'after'));
    await f.finish();
    checks.forEach(check => check());
    const row = f.archived();
    if (update === 'before') assert.equal(row.text, placeholder.text);
    else assert.match(row.text, /enriched/);
    await f.input.handleOneBotEvent(packet());
    await f.finish();
    assert.deepEqual(f.archived(), row);
    assert.equal(f.signals.length, 1);
  });
}

for (const failure of ['delete', 'delete and release']) {
  test('archive erases a blocked body despite failed ' + failure, async t => {
    const f = fixture(t);
    await f.start();
    f.store.db.exec(`CREATE TEMP TRIGGER fail_delete BEFORE DELETE ON messages
      BEGIN SELECT RAISE(ABORT, 'blocked delete'); END;`);
    const verify = failure === 'delete' ? noop : failOnce(t, f.store, 'finalizeDeferred', false);
    await f.finish('forbidden');
    verify();
    const row = f.archived();
    assert.equal(row.text, '[内容已拦截]');
    assert.deepEqual([row.reply, row.media], [null, []]);
    assert.deepEqual(f.store.releaseStaleDeferred(), []);
    await f.input.handleOneBotEvent(packet());
    await f.finish();
    assert.deepEqual(f.archived(), row);
    assert.equal(f.signals.length, 1);
  });
}

function stop(f, graceMs) {
  const drainer = { drain: noop };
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

for (const grace of [0, 6000]) {
  test('archive shutdown abandons an unresponsive lookup before storage closes, grace=' + grace, async t => {
    const f = fixture(t);
    const first = await f.start();
    const second = await f.start(32);
    assert.equal(f.signals.length, 1);
    assert.equal(f.input.deferredIngestTasks.size, 2);
    const beforeClose = [];
    const close = f.store.close;
    f.store.close = () => {
      beforeClose.push(f.trace(), f.trace(32));
      close();
    };
    let completed = false;
    const task = stop(f, grace).then(() => { completed = true; });
    await f.input.handleOneBotEvent(packet(33));
    await turn();
    if (grace) {
      t.mock.timers.tick(599);
      await turn();
      assert.equal(f.signals[0].aborted, false);
      assert.equal(f.snapshots.length, 0);
      t.mock.timers.tick(1);
    } else t.mock.timers.tick(0);
    await turn();
    assert.equal(f.signals[0].aborted, true);
    assert.equal(completed, true, 'the lookup cannot extend the shutdown grace period');
    await task;
    assert.deepEqual(beforeClose, [['deferred', 'acked'], ['deferred', 'acked']]);
    assert.equal(f.snapshots.length, 1);
    assert.deepEqual(f.snapshots[0].map(r => [r.mid, r.state, r.text]), [
      ['31', 'acked', first.text], ['32', 'acked', second.text]
    ]);
    assert.equal(f.input.deferredIngestTasks.size, 0);
    assert.equal(f.signals.length, 1);
    const logCount = f.logs.length;
    assert.ok(!f.logs.some(line => line.includes('[shutdown]')));
    await f.finish();
    assert.equal(f.logs.length, logCount);
  });
}
