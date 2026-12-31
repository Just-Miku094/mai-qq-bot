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
const like = (options = {}) => ({
  post_type: 'notice', notice_type: 'group_msg_emoji_like', group_id: 1, user_id: 42,
  message_id: 701, sub_type: 'add', likes: [{ emoji_id: '14', count: 1 }], ...options
});
const recall = (mid = 701) => ({ post_type: 'notice', notice_type: 'group_recall', group_id: 1, message_id: mid });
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
  store.db.exec(`CREATE TEMP TABLE changeset(op TEXT);
    CREATE TEMP TRIGGER ins AFTER INSERT ON messages WHEN new.event_kind='emoji-like' BEGIN
      INSERT INTO changeset VALUES(new.state); END;
    CREATE TEMP TRIGGER upd AFTER UPDATE OF state ON messages WHEN old.event_kind='emoji-like' BEGIN
      INSERT INTO changeset VALUES(new.state); END;`);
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
  const states = () => store.db.prepare('SELECT op FROM changeset ORDER BY rowid').all().map(r => r.op);
  const rows = () => store.recent(chat, { limit: 30 }).filter(r => r.eventKind === 'emoji-like');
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
    store.close();
  });
  return { onebot, store, gate, queries, logs, wakes, views, config, input, states, rows,
    send: input.handleOneBotEvent, status };
}

for (const kind of ['old self', 'recalled', 'other', 'missing', 'other group', 'remove', 'quiet start', 'quiet end',
  'active', 'implicit add', 'no time replay', 'different actor', 'same account reconnect', 'cross account',
  'stale echo', 'late recall', 'quiet throughout']) {
  test('reaction / ' + kind, async t => {
    const f = fixture(t, { hold: true });
    if (kind === 'old self' || kind === 'stale echo') {
      f.store.appendSelf(chat, { mid: 701, text: 'old', ts: Date.now() });
      if (kind === 'stale echo') await f.send(message(701, 88));
    } else if (kind !== 'missing') {
      await f.send(message(701, kind === 'other' ? 64 : 88, kind === 'other group' ? 2 : 1));
    }
    if (kind === 'recalled') await f.send(recall());
    if (kind.startsWith('quiet') && kind !== 'quiet end') f.config(false);
    f.wakes.length = 0;
    const event = like({ sub_type: kind === 'remove' ? 'remove' : kind === 'implicit add' ? undefined : 'add' });
    const task = f.send(event);
    await tick();
    if (kind === 'quiet start') f.config(true);
    if (kind === 'quiet end') f.config(false);
    if (kind === 'late recall') await f.send(recall());
    f.gate.resolve({ card: 'actor' });
    await task;
    if (kind === 'same account reconnect') { f.status('88', false); f.status(); }
    if (kind === 'cross account') f.status('89');
    await f.send(event);
    if (kind === 'different actor') await f.send(like({ user_id: 43 }));
    const live = ['active', 'implicit add', 'no time replay', 'different actor', 'same account reconnect', 'cross account'].includes(kind);
    const states = [live ? 'pending' : 'acked'];
    if (kind === 'cross account') states.push('acked');
    if (kind === 'different actor') states.push('pending');
    assert.deepEqual(f.states(), states);
    assert.equal(f.wakes.length, states.filter(x => x === 'pending').length);
  });
}

for (const mode of ['disconnected', 'ABA', 'replaced', 'stop/resume', 'stop', 'blocked', 'disallowed', 'duplicate status']) {
  test('reaction / lookup interrupted / ' + mode, async t => {
    const f = fixture(t, { hold: true });
    await f.send(message(701, 88));
    f.views.length = 0;
    const first = f.send(like());
    const queued = f.send(like({ user_id: 43 }));
    await tick();
    if (mode === 'disconnected') { f.status('88', false); f.status(); }
    if (mode === 'ABA') { f.status('89'); f.status(); }
    if (mode === 'replaced') { f.onebot.socket = {}; f.status(); }
    if (mode === 'stop/resume' || mode === 'stop') f.input.stopIngress();
    if (mode === 'stop/resume') f.input.resumeIngress();
    if (mode === 'blocked') f.config(true, cfg => { cfg.blocklist[1] = ['42','43']; });
    if (mode === 'disallowed') f.config(true, cfg => { cfg.allow.groups = ['2']; });
    if (mode === 'duplicate status') { f.status(); f.status(); }
    const cancelled = !['blocked', 'disallowed', 'duplicate status'].includes(mode);
    await tick();
    if (cancelled) assert.equal(f.queries[0].signal?.aborted, true);
    f.gate.resolve({ card: 'stale' });
    await Promise.all([first, queued]);
    const keep = mode === 'duplicate status' ? 2 : 0;
    assert.deepEqual([f.wakes.length, f.views.length, f.states().length], [keep, keep, keep]);
    if (keep || mode === 'stop') return;
    f.config();
    await f.send(like());
    assert.equal(f.rows()[0].senderName, 'name88');
    assert.equal(f.wakes.length, 1);
  });
}

test('reaction / reject before lookup', async t => {
  const f = fixture(t);
  for (const event of [{ user_id: 88 }, { user_id: 99 }, { group_id: 7 }, { self_id: 89 },
    { user_id: '' }, { user_id: 0 }, { operator_id: 89 }]) await f.send(like(event));
  assert.deepEqual([f.queries, f.states(), f.views, f.wakes], [[], [], [], []]);
});

for (const ms of [1, 0, 18000]) {
  test('reaction / name budget and late cache / ' + ms, async t => {
    const f = fixture(t, { hold: true });
    f.config(true, cfg => { cfg.messageTypes.enrichTimeoutMs = ms; });
    const task = f.send(like());
    await tick();
    t.mock.timers.tick((ms === 1 ? 200 : ms === 0 ? 5000 : 15000) - 1);
    await tick();
    assert.deepEqual(f.states(), []);
    t.mock.timers.tick(1);
    await task;
    f.gate.resolve({ card: 'late' });
    await tick();
    await f.send(like({ time: 123 }));
    assert.deepEqual(f.rows().map(r => r.senderName), ['42', 'name88']);
    assert.equal(f.queries.length, 2);
  });
}
test('reaction / 10 minute inclusive dedup then expires', async t => {
  const f = fixture(t, { reject: true });
  await f.send(message(701, 88));
  await f.send(like({ time: 1 }));
  t.mock.timers.tick(600000);
  await f.send(like({ time: 1 }));
  assert.equal(f.wakes.length, 1);
  t.mock.timers.tick(1);
  await f.send(like({ time: 1 }));
  assert.equal(f.wakes.length, 2);
});

for (const mode of ['self duplicate', 'conflict', 'other account', 'prefixed', 'unknown action']) {
  test('reaction / target proof / ' + mode, async t => {
    const f = fixture(t);
    await f.send(message(701, 88));
    if (mode === 'other account') {
      f.status('89');
      await f.send(message(701, 89));
      f.status();
    }
    if (mode === 'conflict') await f.send(message(701, 43));
    if (mode === 'self duplicate') await f.send(message(701, 88));
    await f.send(like(mode === 'prefixed' ? { message_id: '#701' } :
      mode === 'unknown action' ? { sub_type: 'other' } : {}));
    assert.deepEqual(f.states(), [mode === 'self duplicate' ? 'pending' : 'acked']);
  });
}

for (const option of ['array', 'echo type', 'conflicting sender', 'unknown connection', 'no verified id']) {
  test('reaction / malformed or ambiguous evidence / ' + option, async t => {
    const f = fixture(t);
    await f.send(message(option === 'echo type' ? [701] : 701, 88));
    if (option === 'conflicting sender') await f.send({ ...message(701, 88), user_id: 47 });
    if (option === 'unknown connection') f.onebot.connected = false;
    if (option === 'no verified id') f.onebot.verifiedSelfId = '';
    await f.send(like({ message_id: option === 'array' ? [701] : 701 }));
    assert.deepEqual(f.wakes, []);
    assert.deepEqual(f.states(), ['unknown connection', 'no verified id'].includes(option) ? [] : ['acked']);
  });
}
