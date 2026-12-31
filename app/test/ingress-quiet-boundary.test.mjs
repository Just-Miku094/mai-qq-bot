import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as tick } from 'node:timers/promises';
import { after, test } from 'node:test';

const root = mkdtempSync(join(tmpdir(), 'quiet-boundary-'));
process.env.QQ_AGENT_DATA_DIR = root;
after(() => rmSync(root, { recursive: true, force: true }));
const { DEFAULT_CONFIG, setRuntimeConfig } = await import('../src/core/config.js');
const { ChatStore } = await import('../src/core/store.js');
const { createIngress } = await import('../src/console/ingress.js');
const { isTimeActive } = await import('../src/core/time-gate.js');

const chat = 'group:1';
const event = (type, mid = 41) => ({
  post_type: 'message', message_type: 'group', group_id: 1, self_id: 88,
  message_id: mid, user_id: 42, sender: { user_id: 42, nickname: 'user' },
  time: Math.floor(Date.now() / 1000),
  message: [
    ...(type === 'text' ? [] : [{ type, data: type === 'at' ? { qq: '31' } : { id: '21' } }]),
    { type: 'text', data: { text: 'body' } }
  ]
});
const observers = ['admin', 'identity', 'slang', 'plugin', 'sticker', 'capture', 'wake'];
function configure(active) {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.allow = { groups: ['1'], private: [] };
  cfg.runtime = { ...cfg.runtime, mode: 'active', paused: false };
  cfg.timeControl = { enabled: !active, schedule: { mode: 'custom', windows: [] }, overrides: {} };
  cfg.messageTypes.enrichTimeoutMs = 500;
  setRuntimeConfig(cfg);
  assert.equal(isTimeActive(chat), active);
}

function fixture(t, { active = false, held = false, notifyError = false } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.UTC(2026, 2, 2, 12) });
  configure(active);
  const calls = [], lookups = [], notices = [], logs = [];
  const spy = name => () => { calls.push(name); return false; };
  t.mock.method(globalThis, 'fetch', spy('transport'));
  const dataDir = mkdtempSync(join(root, 'store-'));
  const store = new ChatStore(0, { dataDir });
  store.db.exec(`
    CREATE TEMP TABLE states(mid TEXT, value TEXT);
    CREATE TEMP TRIGGER on_insert AFTER INSERT ON messages BEGIN
      INSERT INTO states VALUES (new.mid, new.state);
    END;
    CREATE TEMP TRIGGER on_state AFTER UPDATE OF state ON messages BEGIN
      INSERT INTO states VALUES (new.mid, new.state);
    END;
  `);
  const gate = Promise.withResolvers();
  const onebot = {
    connected: true, selfId: '88',
    async getGroupMemberInfo() {
      lookups.push('at');
      if (held) await gate.promise;
      return { card: 'member' };
    },
    async getMsg() {
      lookups.push('reply');
      if (held) await gate.promise;
      return { group_id: 1, user_id: 22, sender: { nickname: 'fixture' },
        message: 'quoted', time: Math.floor(Date.now() / 1000) };
    }
  };
  const input = createIngress({
    onebot, store, log: msg => logs.push(msg),
    emit(name, key) {
      if (name === 'chat-update' && key === chat) notices.push(store.findByMid(chat, 41)?.state);
      if (notifyError) throw new Error('refresh unavailable');
    },
    adminServices: { handleGroupMessage: spy('admin') },
    getIdentityPilot: () => ({ observeMessage: spy('identity') }),
    getSlangPilot: () => ({ observeMessage: spy('slang') }),
    pluginRegistry: { observe: spy('plugin') }, stickers: { autoCollect: spy('sticker') },
    livingMemory: { captureIncoming: spy('capture') }, orchestrator: { onIncoming: spy('wake') }
  });
  async function drain() {
    await Promise.all([...input.ingress.values(), ...input.deferredIngestTasks]);
    await tick();
    assert.equal(input.ingress.size + input.deferredIngestTasks.size, 0);
  }
  t.after(async () => {
    input.abortIngress();
    gate.resolve();
    await drain();
    if (store.db.isOpen) store.close();
  });
  const states = (mid = 41) => store.db.prepare('SELECT value FROM states WHERE mid=? ORDER BY rowid')
    .all(String(mid)).map(x => x.value);
  return { input, store, gate, calls, lookups, notices, logs, drain, states, dataDir };
}

// Keep arrival, first insert, and completion distinct. Neither an idle arrival nor
// an idle insert can be promoted by a later change of the time window.
for (const [name, type, atArrival, atInsert, atEnd] of [
  ['quiet plain', 'text', false, false, false],
  ['quiet mention', 'at', false, false, false],
  ['quiet quote', 'reply', false, false, false],
  ['quiet fallback', 'reply', false, false, false],
  ['lookup resumes active', 'at', false, false, true],
  ['active plain', 'text', true, true, true],
  ['active quote', 'reply', true, true, true],
  ['active insert, quiet completion', 'at', true, true, false],
  ['quiet arrival only', 'reply', false, true, true],
  ['quiet insert only', 'reply', true, false, true],
  ['view failure', 'at', false, false, true]
]) {
  test('ingress decision and replay / ' + name, async t => {
    const f = fixture(t, { active: atArrival, held: true, notifyError: name === 'view failure' });
    const fallback = name === 'quiet fallback';
    if (fallback) t.mock.method(f.store, 'updateDeferredMessage', () => { throw new Error('write failed'); });
    const packet = event(type);
    const live = atArrival && atInsert;
    const state = live ? 'pending' : 'acked';
    const receive = f.input.handleOneBotEvent(packet);
    if (atArrival !== atInsert) configure(atInsert);
    await receive;
    await tick();
    if (type !== 'text') {
      assert.deepEqual(f.states(), ['deferred']);
      assert.equal(f.store.findByMid(chat, 41).release_state, state);
      assert.deepEqual(f.calls, []);
      assert.deepEqual(f.lookups, [type]);
    }
    configure(atEnd);
    f.gate.resolve();
    await f.drain();
    const row = f.store.findByMid(chat, 41);
    assert.equal(row.state, state);
    assert.equal(f.store.unreadCount(chat), Number(live));
    // An active insertion still goes to chat. New automatic collections cannot
    // start if enrichment ends in a quiet window.
    const expected = atEnd ? observers : observers.filter(name => name !== 'sticker');
    assert.deepEqual(f.calls, live ? expected : []);
    assert.deepEqual(f.states(), type === 'text' ? [state] : ['deferred', state]);
    assert.equal(f.notices.at(-1), state);
    if (type === 'at') assert.match(row.text, /member/);
    if (type === 'reply') assert.equal(row.reply?.text, fallback ? undefined : 'quoted');
    const before = [f.calls.slice(), f.lookups.slice(), f.notices.slice(), f.states()];
    configure(true);
    await f.input.handleOneBotEvent(packet);
    await f.drain();
    assert.deepEqual([f.calls, f.lookups, f.notices, f.states()], before);
    assert.deepEqual(f.store.findByMid(chat, 41), row);
  });
}

test('a stalled archive does not block an active reply in the same chat', async t => {
  const f = fixture(t, { held: true });
  await f.input.handleOneBotEvent(event('reply'));
  await tick();
  configure(true);
  await f.input.handleOneBotEvent(event('text', 42));
  assert.deepEqual(f.calls, observers);
  assert.deepEqual(f.states(42), ['pending']);
  t.mock.timers.tick(499);
  await tick();
  assert.deepEqual(f.states(), ['deferred']);
  t.mock.timers.tick(1);
  await f.drain();
  const row = f.store.findByMid(chat, 41);
  assert.deepEqual(f.states(), ['deferred', 'acked']);
  assert.equal(row.reply, null);
  f.gate.resolve();
  await tick();
  assert.deepEqual(f.store.findByMid(chat, 41), row);
  assert.deepEqual(f.calls, observers);
});

for (const stop of ['draining', 'aborted']) {
  test('quiet shutdown with an unrelated SQLite writer / ' + stop, async t => {
    const f = fixture(t, { held: true });
    await f.input.handleOneBotEvent(event('at'));
    await tick();
    const timeout = () => f.store.db.prepare('PRAGMA busy_timeout').get().timeout;
    f.store.db.exec('PRAGMA busy_timeout=240');
    const blocker = new DatabaseSync(join(f.dataDir, 'messages.sqlite'));
    try {
      blocker.exec('BEGIN IMMEDIATE');
      const waits = [];
      for (const key of ['updateDeferredMessage', 'finalizeDeferred']) {
        const fn = f.store[key].bind(f.store);
        t.mock.method(f.store, key, (...args) => { waits.push(timeout()); return fn(...args); });
      }
      if (stop === 'aborted') f.input.abortIngress();
      else f.input.stopIngress();
      f.gate.resolve();
      await f.drain();
      assert.ok(waits.length > 0);
      assert.deepEqual(new Set(waits), new Set([0]));
      assert.equal(timeout(), 240);
      assert.deepEqual(f.calls, []);
      assert.deepEqual(f.states(), ['deferred']);
      assert.equal(f.store.findByMid(chat, 41).release_state, 'acked');
    } finally { blocker.close(); }
    f.store.close();
    const reopened = new ChatStore(0, { dataDir: f.dataDir });
    try {
      reopened.db.exec(`CREATE TEMP TRIGGER never_pending BEFORE UPDATE OF state ON messages
        WHEN new.state='pending' BEGIN SELECT RAISE(ABORT, 'unexpected release'); END;`);
      assert.deepEqual(reopened.releaseStaleDeferred(), [chat]);
      assert.deepEqual(reopened.releaseStaleDeferred(), []);
      assert.equal(reopened.findByMid(chat, 41).state, 'acked');
      assert.equal(reopened.unreadCount(chat), 0);
    } finally { reopened.close(); }
  });
}
