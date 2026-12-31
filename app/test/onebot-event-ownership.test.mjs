import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import {
  captureOwnership, invalidateSelfTarget, observeOwnership, ownsSelfTarget, recordSelfTarget, targetMessageId
} from '../src/onebot/event-ownership.js';

const root = mkdtempSync(join(tmpdir(), 'onebot-ownership-'));
process.env.QQ_AGENT_DATA_DIR = root;
after(() => rmSync(root, { recursive: true, force: true }));
const { DEFAULT_CONFIG, setRuntimeConfig } = await import('../src/core/config.js');
const { ChatStore } = await import('../src/core/store.js');
const { SendQueue } = await import('../src/onebot/sender.js');
const { OneBotClient } = await import('../src/onebot/onebot.js');
const { createIngress } = await import('../src/console/ingress.js');
const cfg = structuredClone(DEFAULT_CONFIG);
cfg.allow.groups = ['1', '2'];
cfg.runtime.mode = 'active';
cfg.humanize.enabled = false;
cfg.timeControl.enabled = false;
setRuntimeConfig(cfg);

const key = 'group:1';
const row = (id = 1) => ({ id, mid: String(-id), ts: id + 100, chatKey: key, self: true, senderId: 'self', eventKind: 'message' });

test('ownership / require a known connected account, reject malformed event and message IDs', () => {
  for (const bot of [null, {}, { connected: false, selfId: '81' }, { connected: true, selfId: '' },
    { selfId: '81', verifiedSelfId: '' }, { selfId: '81', verifiedSelfId: '82' }]) {
    assert.equal(captureOwnership(bot, { self_id: 81 }), null);
  }
  const bot = { selfId: '81' };
  const owner = captureOwnership(bot, {});
  assert.equal(owner.account, '81');
  for (const value of ['', true, [81], '081', 0, '0', ' 81', 8.1, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(captureOwnership(bot, { self_id: value }), null);
    assert.equal(targetMessageId(value), '');
  }
  assert.equal(captureOwnership(bot, { self_id: 82 }), null);
  assert.equal(captureOwnership(bot, { self_id: 81 }), owner);
  assert.equal(owner.current(), true);
  bot.selfId = '82';
  assert.equal(captureOwnership(bot).account, '82');
  bot.selfId = '81';
  assert.notEqual(captureOwnership(bot), owner);
  assert.equal(owner.signal.aborted, true);
  assert.equal(owner.current(), false);
});

test('ownership / repeated status, explicit disconnect, socket replacement, reentrant cancellation', () => {
  const bot = { connected: true, selfId: '81', socket: {} };
  const owner = captureOwnership(bot);
  for (let i = 0; i < 3; i++) assert.equal(observeOwnership(bot, { connected: true }), owner);
  let observed;
  owner.signal.addEventListener('abort', () => { observed = captureOwnership(bot); }, { once: true });
  observeOwnership(bot, { connected: false });
  assert.equal(observed, null);
  assert.equal(captureOwnership(bot), null);
  const next = observeOwnership(bot, { connected: true });
  assert.notEqual(next, owner);
  bot.socket = {};
  assert.equal(next.current(), false);
  assert.equal(next.signal.aborted, true);
  assert.equal(captureOwnership(bot).current(), true);
});

test('target / require the original client, author, chat, row, type and message', () => {
  const bot = { selfId: '81' };
  const owner = captureOwnership(bot);
  const item = row();
  const owns = stored => ownsSelfTarget(bot, captureOwnership(bot), key, stored);
  assert.equal(recordSelfTarget(bot, owner, key, { ...item, duplicate: true }), false);
  assert.equal(owns(item), false);
  assert.equal(recordSelfTarget(bot, owner, key, item), true);
  assert.equal(owns({ ...item }), true);
  for (const patch of [{ chatKey: 'group:2' }, { eventKind: 'recalled' }, { eventKind: 'poke' },
    { eventKind: 'face' }, { self: false }, { senderId: '82' }, { id: 2 }, { mid: '1' }, { ts: item.ts + 1 }, { crossChat: true }]) {
    assert.equal(owns({ ...item, ...patch }), false);
  }
  const cold = { selfId: '81' };
  assert.equal(ownsSelfTarget(cold, captureOwnership(cold), key, item), false);
  bot.selfId = '82';
  assert.equal(owns(item), false);
  bot.selfId = '81';
  assert.equal(owns(item), true);
  assert.equal(recordSelfTarget(bot, owner, key, row(2)), false);
  invalidateSelfTarget(bot, 'group:2', item.mid);
  assert.equal(owns(item), true);
  invalidateSelfTarget(bot, key, item.mid);
  assert.equal(owns(item), false);
});

test('target / reusing a message number for a new row invalidates both claims', () => {
  const bot = { selfId: '81' };
  const owner = captureOwnership(bot);
  const replacement = { ...row(), id: 2 };
  assert.equal(recordSelfTarget(bot, owner, key, row()), true);
  assert.equal(recordSelfTarget(bot, owner, key, replacement), false);
  assert.equal(ownsSelfTarget(bot, owner, key, row()), false);
  assert.equal(ownsSelfTarget(bot, owner, key, replacement), false);
});

test('target / bounded across accounts, evict oldest first', () => {
  const bot = { selfId: '81' };
  const owner = captureOwnership(bot);
  for (let id = 1; id <= 4096; id++) assert.equal(recordSelfTarget(bot, owner, key, row(id)), true);
  assert.equal(ownsSelfTarget(bot, owner, key, row(1)), true);
  bot.selfId = '82';
  assert.equal(recordSelfTarget(bot, captureOwnership(bot), key, row(4097)), true);
  bot.selfId = '81';
  assert.equal(ownsSelfTarget(bot, captureOwnership(bot), key, row(1)), false);
  assert.equal(ownsSelfTarget(bot, captureOwnership(bot), key, row(2)), true);
});

const echo = {
  post_type: 'message_sent', message_type: 'group', group_id: 1, user_id: 81,
  message_id: -11, message: [{ type: 'text', data: { text: 'test' } }]
};

for (const mode of ['valid', 'stale', 'ABA', 'replaced', 'cross-account', 'disconnected', 'duplicate-status',
  'receipt-first', 'echo-first', 'historical', 'cross-chat', 'wrong-author', 'wrong-chat', 'collision']) {
  test('receipt / ' + mode, async t => {
    let wakes = 0;
    const store = new ChatStore(0, { dataDir: mkdtempSync(join(root, 'db-')) });
    const gate = Promise.withResolvers();
    const start = Promise.withResolvers();
    const onebot = {
      connected: true, socket: {}, selfId: '81',
      async sendText() { start.resolve(); return gate.promise; },
      async getGroupMemberInfo() { return { nickname: 'fake' }; }
    };
    const input = createIngress({
      onebot, store, log() {}, emit() {}, orchestrator: { onIncoming() { wakes++; } }, catchUpDelayMs: 60000
    });
    t.after(() => { input.abortIngress(); store.close(); });
    const change = id => { onebot.selfId = id; input.scheduleCatchUp({ connected: true }); };
    if (mode === 'historical') store.appendSelf(key, { mid: -11, ts: Date.now() });
    if (mode === 'cross-chat') store.appendSelf('group:2', { mid: -11, ts: Date.now() });
    const sender = new SendQueue({ onebot, store });
    const task = sender.sendTextBatch(key, ['test']);
    await start.promise;
    if (mode === 'ABA' || mode === 'stale') change('82');
    if (mode === 'ABA') change('81');
    if (mode === 'replaced') { onebot.socket = {}; change('81'); }
    if (mode === 'disconnected') { input.scheduleCatchUp({ connected: false }); change('81'); }
    if (mode === 'duplicate-status') { change('81'); change('81'); }
    if (mode === 'echo-first') await input.handleOneBotEvent(echo);
    gate.resolve({
      message_id: -11, group_id: mode === 'wrong-chat' ? 2 : 1, self_id: mode === 'wrong-author' ? 82 : 81
    });
    const outcome = await task;
    assert.equal(outcome.sent.length, 1);
    if (mode === 'receipt-first') await input.handleOneBotEvent(echo);
    if (mode === 'cross-account') change('82');
    if (mode === 'collision') {
      change('82');
      onebot.sendText = async () => ({ message_id: -11 });
      await sender.sendTextBatch(key, ['collision']);
      change('81');
    }
    const stored = store.findByMid(key, -11);
    if (mode === 'cross-chat') assert.equal(stored, null);
    else assert.equal(stored.senderId, 'self');
    await input.handleOneBotEvent({
      post_type: 'notice', notice_type: 'group_msg_emoji_like', group_id: 1, user_id: 33,
      message_id: -11, sub_type: 'add', likes: [{ emoji_id: '1', count: 1 }]
    });
    const expected = Number(['valid', 'duplicate-status', 'receipt-first', 'echo-first'].includes(mode));
    t.diagnostic('wakes=' + wakes + ' pending=' + store.unreadCount(key));
    assert.deepEqual([wakes, store.unreadCount(key)], [expected, expected]);
  });
}

test('receipt / ordinary media and face use verified sends, unrelated actions cannot grant proof', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const store = new ChatStore(0, { dataDir: mkdtempSync(join(root, 'db-')) });
  t.after(() => store.close());
  let count = 0;
  const send = async () => ({ message_id: ++count });
  const onebot = {
    selfId: '81', sendImage: send, sendSticker: send, sendFace: send,
    sendRecord: send, sendPoke: send, call: send
  };
  const sender = new SendQueue({ onebot, store });
  const owner = captureOwnership(onebot);
  for (const [method, expected] of [['sendImage', true], ['sendSticker', true], ['sendFace', true],
    ['voice', true], ['aiVoice', true], ['poke', false], ['groupFile', false], ['albumPhoto', false]]) {
    const task = sender[method](key, method === 'poke' ? 22 : { id: 1 });
    await tick();
    t.mock.timers.tick(1500);
    const result = await task;
    assert.equal(result.message_id, count);
    assert.equal(ownsSelfTarget(onebot, owner, key, store.findByMid(key, count)), expected, method);
  }
});

test('login / refresh retains a verified epoch on same account but rejects ABA and late responses', async t => {
  const client = new OneBotClient({});
  t.after(() => client.close());
  client.connected = true;
  client.selfInfo = { user_id: 81 };
  const owner = captureOwnership(client);
  const refresh = async user_id => {
    client.call = async () => ({ user_id });
    await client.refreshSelfInfo();
  };
  await refresh(81);
  assert.equal(captureOwnership(client), owner);
  const gate = Promise.withResolvers();
  client.call = () => gate.promise;
  const stale = client.refreshSelfInfo();
  await refresh(82);
  assert.equal(owner.signal.aborted, true);
  const other = captureOwnership(client);
  await refresh(81);
  assert.equal(other.signal.aborted, true);
  const latest = captureOwnership(client);
  gate.resolve({ user_id: 83 });
  await stale;
  assert.equal(captureOwnership(client), latest);
  assert.equal(latest.account, '81');
  client.beginDrain();
  assert.equal(latest.signal.aborted, false);
  client.close();
  assert.equal(latest.signal.aborted, true);
});

test('login / only a confirmed envelope can grant ownership, preserving legacy login data', async t => {
  const client = new OneBotClient({});
  client.connected = true;
  t.after(() => client.close());
  let envelope;
  t.mock.method(globalThis, 'fetch', async () => Response.json(envelope));
  for (const payload of [{ status: 'async', retcode: 1 }, { status: 'ok', retcode: 100 }, {}, { retcode: false }]) {
    envelope = { ...payload, data: { user_id: 81 } };
    assert.deepEqual(await client.refreshSelfInfo(), envelope.data);
    assert.equal(captureOwnership(client), null);
  }
  for (const payload of [{ status: 'ok' }, { status: 'ok', retcode: '0' }, { retcode: 0 }]) {
    envelope = { ...payload, data: { user_id: 81 } };
    await client.refreshSelfInfo();
    assert.equal(captureOwnership(client).account, '81');
  }
  envelope = { status: 'ok', data: { user_id: [81] } };
  await client.refreshSelfInfo();
  assert.equal(captureOwnership(client), null);
});

// A loopback-only transport drives the actual frame listener. All OneBot calls,
// including login and face catalog lookups, are synthetic and controlled.
async function protocol(t) {
  t.mock.method(console, 'warn', () => {});
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const tickets = [], checks = [];
  const client = new OneBotClient({
    wsUrl: 'ws://127.0.0.1:' + server.address().port, heartbeat: 'off',
    onEvent: event => tickets.push(captureOwnership(client, event))
  });
  client.call = async (action, params, timeoutMs, signal) => {
    if (action === 'fetch_sys_faces') return [];
    assert.equal(action, 'get_login_info');
    const gate = Promise.withResolvers();
    checks.push({ ...gate, signal });
    return gate.promise;
  };
  t.after(async () => {
    client.close();
    for (const peer of server.clients) peer.terminate();
    await new Promise(resolve => server.close(resolve));
  });
  const ready = once(server, 'connection');
  await client.connect();
  const [peer] = await ready;
  if (!client.connected) await once(client.socket, 'open');
  async function frame(self_id) {
    const received = once(client.socket, 'message');
    peer.send(JSON.stringify({ post_type: 'notice', notice_type: 'group_msg_emoji_like', self_id }));
    await received;
    return tickets.at(-1);
  }
  return { client, checks, frame };
}

test('frame / changed identity cannot authenticate its own frame or earlier work', async t => {
  const { client, checks, frame } = await protocol(t);
  checks[0].resolve({ user_id: 81 });
  await tick();
  const owner = captureOwnership(client);
  assert.equal(await frame(81), owner);
  assert.equal(await frame(82), null);
  assert.equal(owner.signal.aborted, true);
  assert.equal(client.selfId, '82');
  assert.equal(await frame(), null);
  assert.equal(await frame(81), null);
  assert.equal(checks.length, 2);
  checks[1].resolve({ user_id: 82 });
  await tick();
  assert.equal(captureOwnership(client), null);
  assert.equal(checks.length, 3);
  checks[2].resolve({ user_id: 81 });
  await tick();
  const latest = await frame();
  assert.equal(latest.account, '81');
  assert.notEqual(latest, owner);
  assert.equal(await frame(82), null);
  checks[3].resolve({ user_id: 82 });
  await tick();
  assert.equal((await frame(82)).account, '82');
  assert.equal(await frame(81), null);
  client.beginDrain();
  assert.equal(checks[4].signal.aborted, true);
  checks[4].resolve({ user_id: 81 });
  await tick();
  assert.equal(captureOwnership(client), null);
});

test('frame / a login predating a frame switch cannot confirm it, disagreement stays unverified', async t => {
  const { client, checks, frame } = await protocol(t);
  assert.equal(await frame(81), null);
  assert.equal(await frame(82), null);
  assert.equal(await frame(81), null);
  checks[0].resolve({ user_id: 81 });
  await tick();
  assert.equal(captureOwnership(client), null);
  assert.equal(checks.length, 2);
  checks[1].resolve({ user_id: 82 });
  await tick();
  assert.equal(await frame(81), null);
  assert.equal(await frame(), null);
  assert.equal(checks.length, 2);
  const refresh = client.refreshSelfInfo();
  checks[2].resolve({ user_id: 82 });
  await refresh;
  assert.equal((await frame()).account, '82');
});

test('frame / one matching frame during initial login needs no second query', async t => {
  const { client, checks, frame } = await protocol(t);
  assert.equal(await frame(81), null);
  checks[0].resolve({ user_id: 81, nickname: 'test' });
  await tick();
  assert.equal((await frame()).account, '81');
  assert.equal(client.selfNickname, 'test');
  assert.equal(checks.length, 1);
});

test('frame / one trailing check per burst, no stale proof on timeout or after close', async t => {
  const { client, checks, frame } = await protocol(t);
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  checks[0].resolve({ user_id: 81 });
  await tick();
  assert.equal(await frame(82), null);
  assert.equal(await frame(81), null);
  checks[1].resolve({ user_id: 82 });
  await tick();
  assert.equal(await frame(82), null);
  checks[2].resolve({ user_id: 81 });
  await tick();
  assert.equal(await frame(), null);
  assert.equal(checks.length, 3);
  t.mock.timers.tick(15000);
  assert.equal(await frame(), null);
  checks[3].reject(new Error('timeout'));
  await tick();
  assert.equal(await frame(), null);
  assert.equal(checks.length, 4);
  t.mock.timers.tick(15000);
  assert.equal(await frame(), null);
  client.close();
  assert.equal(checks[4].signal.aborted, true);
  checks[4].resolve({ user_id: 82 });
  await tick();
  assert.equal(captureOwnership(client), null);
});
