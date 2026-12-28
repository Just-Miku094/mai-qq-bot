import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { WebSocketServer } from 'ws';

const dir = mkdtempSync(join(tmpdir(), 'reconnect-'));
process.env.QQ_AGENT_DATA_DIR = dir;
process.env.QQ_AGENT_SKIP_INDEX_WARM = '1';
process.env.QQ_AGENT_SKIP_NETWORK_PROBES = '1';
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const { DEFAULT_CONFIG, updateConfig } = await import('../src/core/config.js');
const { ChatStore } = await import('../src/core/store.js');
const { createIngress } = await import('../src/console/ingress.js');
const { createReconnect } = await import('../src/console/reconnect.js');
const { OneBotClient } = await import('../src/onebot/onebot.js');

const cfg = structuredClone(DEFAULT_CONFIG);
cfg.runtime = { ...cfg.runtime, mode: 'active', paused: false };
cfg.allow = { groups: ['1', '2'], private: ['42'] };
cfg.allowAllWhenEmpty = false;
cfg.conversation = { ...cfg.conversation, recallSyncEnabled: true };
cfg.timeControl = { enabled: false };
cfg.server = { ...cfg.server, singleInstanceLock: false, token: 'fixture-only' };
cfg.api = { ...cfg.api, baseUrl: '', apiKey: '', model: 'mock' };
updateConfig(cfg);

async function until(check) {
  for (let i = 0; i < 600; i++) {
    if (check()) return;
    await wait(5);
  }
  assert.fail('timeout waiting for ' + check);
}
function message(mid, group = 1) {
  return {
    post_type: 'message', message_id: mid, self_id: 888, user_id: 42,
    ...(group ? { message_type: 'group', group_id: group } : { message_type: 'private' }),
    sender: { user_id: 42, nickname: 'guest' }, time: Math.floor(Date.now() / 1000),
    message: [{ type: 'text', data: { text: 'fixture' } }]
  };
}
function recall(mid, group = 1) {
  return {
    post_type: 'notice', message_id: mid, self_id: 888, user_id: 42,
    ...(group ? { notice_type: 'group_recall', group_id: group } : { notice_type: 'friend_recall' }),
    time: Math.floor(Date.now() / 1000)
  };
}
const online = { connected: true };
const offline = { connected: false };
function setup(t, dataDir = mkdtempSync(join(dir, 'db-'))) {
  const store = new ChatStore(0, { dataDir, filename: 'messages.sqlite' });
  const onebot = { ...online, selfId: '888', socket: {}, call: async () => ({ messages: [] }) };
  const wakes = [], logs = [];
  const adminServices = { handleGroupMessage: async () => false, handlePrivateMessage: async () => false };
  const input = createIngress({
    onebot, store, adminServices, catchUpDelayMs: 2, log: (...args) => logs.push(args), emit: () => {},
    getIdentityPilot: () => null, getSlangPilot: () => null, pluginRegistry: { observe: () => {} },
    groupGame: {}, stickers: {}, livingMemory: {},
    orchestrator: { onIncoming: (key, item) => wakes.push(key + '/' + item.mid) }
  });
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    input.abortIngress();
    await Promise.allSettled([...input.ingress.values(), ...input.deferredIngestTasks]);
    store.close();
  }
  t.after(close);
  return {
    ...input, send: input.handleOneBotEvent, store, onebot, adminServices, wakes, logs, close, dataDir,
    replay: async () => {
      const before = input.getReconnectStats();
      input.scheduleCatchUp(online);
      await until(() => {
        const after = input.getReconnectStats();
        return after.started > before.started && !after.running && !after.pending;
      });
    }
  };
}

test('cold login waits for account, repeated flaps coalesce to one strictly serial tail', async () => {
  const onebot = { ...online, socket: {}, selfId: '' };
  const rounds = [], tasks = new Set(), gate = Promise.withResolvers();
  const r = createReconnect({ onebot, tasks, delayMs: 1, pull: async round => {
    rounds.push(round);
    if (rounds.length === 1) await gate.promise;
  } });
  r.schedule(online);
  assert.equal(r.stats().pending, false);
  onebot.selfId = '888';
  r.schedule(online);
  await until(() => rounds.length);
  for (let i = 0; i < 50; i++) {
    r.schedule(offline);
    onebot.socket = {};
    r.schedule(online);
    r.schedule(online);
  }
  await wait(15);
  assert.equal(rounds[0].signal.aborted, true);
  assert.equal(rounds[0].current(), false);
  assert.equal(rounds.length, 1);
  assert.equal(tasks.size, 1);
  gate.resolve();
  await until(() => !tasks.size);
  assert.equal(rounds.length, 2);
  assert.equal(r.stats().completed, 1);
  assert.equal(r.stats().cancelled, 1);
  assert.equal(r.stats().pending, false);
  r.clear();
});

test('late response after account switch cannot write to the new connection', async t => {
  const f = setup(t), gate = Promise.withResolvers();
  let first;
  f.onebot.call = async (_, params, ms, signal) => {
    if (!first) { first = signal; return gate.promise; }
    return { messages: params.group_id === 1 ? [{ ...message(2), self_id: 999 }] : [] };
  };
  f.scheduleCatchUp(online);
  await until(() => first);
  f.onebot.selfId = '999';
  f.scheduleCatchUp(online);
  assert.equal(first.aborted, true);
  gate.resolve({ messages: [message(1)] });
  await until(() => f.getReconnectStats().completed === 1);
  assert.equal(f.getReconnectStats().stale, 1);
  assert.ok(!f.store.findByMid('group:1', '1'));
  assert.deepEqual(f.wakes, ['group:1/2']);
});

test('duplicate batches and live copies share one wake per chat and message id across restart', async t => {
  const f = setup(t);
  const history = async (_, params) => {
    const item = message(5, params.group_id || 0);
    return { messages: [item, item] };
  };
  f.onebot.call = history;
  await Promise.all([f.replay(), ...Array.from({ length: 20 }, () => f.send(message(5)))]);
  await f.replay();
  assert.deepEqual(f.wakes.sort(), ['group:1/5', 'group:2/5', 'private:42/5']);
  await f.close();
  const g = setup(t, f.dataDir);
  g.onebot.call = history;
  await g.replay();
  assert.equal(g.getReconnectStats().duplicates, 6);
  assert.deepEqual(g.wakes, []);
});

test('explicit source conflicts never cross chat or login boundaries', async t => {
  const f = setup(t);
  f.onebot.call = async (_, p) => ({
    messages: p.group_id ? [message(1, 3), message(2, 0), { ...message(3, p.group_id), self_id: 666 }]
      : [message(4), { ...message(5, 0), user_id: 666 }, { ...message(6, 0), target_id: 666 }]
  });
  await f.replay();
  assert.deepEqual(f.wakes, []);
  assert.equal(f.getReconnectStats().stale, 9);
  assert.deepEqual(f.store.listChats(), []);
});

test('unavailable history is isolated per chat, untrusted timestamps archive without wake', async t => {
  const f = setup(t);
  f.onebot.call = async (_, p) => {
    if (p.group_id === 1) throw new Error('secret-fixture');
    if (p.group_id) return { messages: [{ ...message(1, 2), time: 0 }, { ...message(2, 2), time: 123 }] };
    return { messages: [message(3, 0)] };
  };
  await f.replay();
  const stats = f.getReconnectStats();
  assert.equal(stats.failed, 0);
  assert.equal(stats.partialFailed, 1);
  assert.equal(stats.lastResult, 'partial_failed');
  assert.equal(stats.succeededChats, 2);
  assert.equal(stats.failedChats, 1);
  assert.equal(stats.reasons.other, 1);
  assert.equal(f.store.findByMid('group:2', 1).state, 'acked');
  assert.equal(f.store.findByMid('group:2', 2).state, 'acked');
  assert.deepEqual(f.wakes, ['private:42/3']);
  assert.doesNotMatch(JSON.stringify([f.getReconnectStats(), f.logs]), /fixture|private:42|group:2|888/);
});

test('early group and private withdrawal survives restart, blocked chats create no row', async t => {
  const f = setup(t);
  for (const group of [1, 0, 3]) await f.send(recall(6, group));
  await f.close();
  const g = setup(t, f.dataDir);
  g.onebot.call = async (_, p) => ({ messages: p.group_id === 2 ? [] : [message(6, p.group_id || 0)] });
  await g.replay();
  for (const group of [1, 0, 3]) await g.send(message(6, group));
  for (const key of ['group:1', 'private:42']) {
    const row = g.store.findByMid(key, 6);
    assert.equal(row.state, 'acked');
    assert.equal(row.eventKind, 'recalled');
    assert.doesNotMatch(JSON.stringify(row), /fixture|guest/);
  }
  assert.ok(!g.store.findByMid('group:3', 6));
  assert.deepEqual(g.wakes, []);
});

test('consumed private commands have account-scoped receipts, no message body or phantom chats', async t => {
  const f = setup(t);
  let commands = 0;
  const consume = async () => { commands++; return true; };
  f.adminServices.handlePrivateMessage = consume;
  await Promise.all([f.send(message(7, 0)), f.send(message(7, 0))]);
  await f.close();
  const g = setup(t, f.dataDir);
  g.adminServices.handlePrivateMessage = consume;
  g.onebot.call = async (_, p) => ({ messages: p.group_id ? [] : [message(7, 0)] });
  await g.replay();
  await g.send(message(7, 0));
  assert.equal(commands, 1);
  g.onebot.selfId = '999';
  await g.send({ ...message(7, 0), self_id: 999 });
  assert.equal(commands, 2);
  assert.deepEqual(g.store.listChats(), []);
  assert.deepEqual(g.wakes, []);
});

for (const action of ['disconnect', 'stop', 'recall', 'live command']) {
  test('history enrichment cannot restore content after ' + action, async t => {
    const f = setup(t), gate = Promise.withResolvers();
    const item = message(8, 0);
    item.message.unshift({ type: 'reply', data: { id: '111' } });
    let pending;
    f.onebot.call = async (_, p) => ({ messages: p.group_id ? [] : [item] });
    f.onebot.getMsg = async (_, signal) => { pending = signal; return gate.promise; };
    f.scheduleCatchUp(online);
    await until(() => pending);
    if (action === 'disconnect') f.scheduleCatchUp(offline);
    if (action === 'stop') f.stopIngress();
    if (action === 'recall') await f.send(recall(8, 0));
    if (action === 'live command') {
      f.adminServices.handlePrivateMessage = async () => true;
      await f.send(item);
    }
    if (action === 'disconnect' || action === 'stop') assert.equal(pending.aborted, true);
    gate.resolve(null);
    await until(() => !f.getReconnectStats().running);
    const row = f.store.findByMid('private:42', 8);
    if (action === 'recall') assert.equal(row.eventKind, 'recalled');
    else assert.ok(!row);
    assert.deepEqual(f.wakes, []);
  });
}

test('loopback HTTP login cannot overwrite a newer WS identity, drain blocks later events', async t => {
  let reply, peer, loginDone = false;
  const server = createServer((req, res) => {
    const finish = data => res.end(JSON.stringify({ status: 'ok', retcode: 0, data }));
    if (req.url === '/get_login_info') reply = finish;
    else finish([]);
  });
  const wss = new WebSocketServer({ server });
  wss.on('connection', ws => { peer = ws; });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const received = [];
  const client = new OneBotClient({
    httpUrl: 'http://127.0.0.1:' + port, wsUrl: 'ws://127.0.0.1:' + port, heartbeat: 'off',
    onEvent: event => { if (event.message_id) received.push(event.message_id); }
  });
  t.after(async () => {
    client.close();
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const call = client.call.bind(client);
  client.call = async (...args) => {
    const data = await call(...args);
    if (args[0] === 'get_login_info') loginDone = true;
    return data;
  };
  await client.connect();
  await until(() => peer && reply);
  peer.send(JSON.stringify(message(1)));
  await until(() => client.selfId === '888');
  reply({ user_id: 777 });
  await until(() => loginDone);
  assert.equal(client.selfId, '888');
  client.beginDrain();
  peer.send(JSON.stringify({ ...message(2), self_id: 999 }));
  await new Promise(resolve => { peer.once('pong', resolve); peer.ping(); });
  assert.equal(client.selfId, '888');
  assert.deepEqual(received, [1]);
});

test('history UID resolution failure stays private and read-only across both adapter error fields', async t => {
  const f = setup(t);
  const calls = [];
  let field = 'wording';
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const params = JSON.parse(raw);
    calls.push([req.url, params]);
    const hidden = { messages: [message(91, 0)] };
    if (params.user_id) {
      res.end(JSON.stringify({
        status: 'failed', retcode: 100, data: hidden, [field]: 'failed to resolve UID for UIN 42'
      }));
    } else {
      res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { messages: [] } }));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const client = new OneBotClient({ httpUrl: 'http://127.0.0.1:' + server.address().port });
  f.onebot.call = client.call.bind(client);
  t.after(async () => {
    client.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  for (field of ['wording', 'message']) {
    calls.length = 0;
    await f.replay();
    const stats = f.getReconnectStats();
    assert.equal(stats.lastResult, 'partial_failed');
    assert.deepEqual([stats.succeededChats, stats.failedChats, stats.reasons.uid_unresolved], [2, 1, 1]);
    assert.equal(calls.length, 3);
    assert.deepEqual(calls.map(([url]) => url), ['/get_group_msg_history', '/get_group_msg_history', '/get_friend_msg_history']);
    assert.deepEqual(calls[2][1], { user_id: 42, count: cfg.onebot.catchupHistoryCount || 100 });
    assert.deepEqual(f.store.listChats(), []);
    assert.deepEqual(f.wakes, []);
    assert.doesNotMatch(JSON.stringify([stats, f.logs]), /UIN|42|888|private:|fixture|message_id/);
  }
});

test('a failed round, a partial round and an empty successful page have separate snapshots', async t => {
  const f = setup(t);
  assert.equal(f.getReconnectStats().lastResult, null);
  f.onebot.call = async (_, params) => {
    if (params.group_id === 1) throw new DOMException('private-fixture', 'TimeoutError');
    if (params.group_id === 2) throw new TypeError('private-fixture', { cause: { code: 'ECONNRESET' } });
    return { messages: {} };
  };
  await f.replay();
  const bad = f.getReconnectStats();
  assert.equal(bad.lastResult, 'failed');
  assert.deepEqual([bad.succeededChats, bad.failedChats], [0, 3]);
  assert.deepEqual(bad.reasons, {
    timeout: 1, transport: 1, uid_unresolved: 0, invalid_response: 1, protocol: 0, ingest: 0, other: 0
  });
  bad.reasons.timeout = -1;
  assert.equal(f.getReconnectStats().reasons.timeout, 1);
  f.onebot.call = async (_, params) => {
    if (params.group_id === 1) throw Object.assign(new Error('private-fixture'), { retcode: 100 });
    return { messages: params.group_id ? [null, {}, message(44, 2)] : [message(5, 0)] };
  };
  await f.replay();
  const mixed = f.getReconnectStats();
  assert.equal(mixed.lastResult, 'partial_failed');
  assert.deepEqual([mixed.succeededChats, mixed.failedChats, mixed.reasons.protocol, mixed.reasons.invalid_response], [1, 2, 1, 1]);
  assert.deepEqual(f.wakes, ['group:2/44', 'private:42/5']);
  f.onebot.call = async () => ({ messages: [] });
  await f.replay();
  const next = f.getReconnectStats();
  assert.equal(next.lastResult, 'ok');
  assert.deepEqual([next.started, next.completed, next.partialFailed, next.failed], [3, 1, 1, 1]);
  assert.deepEqual([next.succeededChats, next.failedChats], [3, 0]);
  assert.ok(Object.values(next.reasons).every(n => n === 0));
  assert.doesNotMatch(JSON.stringify([mixed, next, f.logs]), /private-fixture|private:42|group:2|888/);
});

test('a cancelled catch-up never publishes incomplete chat counters or its late rejection', async t => {
  const f = setup(t);
  await f.replay();
  const started = Promise.withResolvers(), gate = Promise.withResolvers();
  f.onebot.call = async (_, params) => {
    if (params.group_id === 1) throw new Error('private-fixture');
    started.resolve();
    return gate.promise;
  };
  f.scheduleCatchUp(online);
  await until(() => f.getReconnectStats().running);
  await started.promise;
  assert.equal(f.getReconnectStats().failedChats, 0);
  f.scheduleCatchUp(offline);
  gate.reject(new Error('late-fixture'));
  await until(() => !f.getReconnectStats().running);
  const stats = f.getReconnectStats();
  assert.equal(stats.lastResult, 'ok');
  assert.deepEqual([stats.cancelled, stats.succeededChats, stats.failedChats], [1, 3, 0]);
  assert.deepEqual([stats.failed, stats.partialFailed], [0, 0]);
  assert.doesNotMatch(JSON.stringify([stats, f.logs]), /fixture|private:42|group:2|888/);
});

test('pruned withdrawals survive restart and replay without blocking the same id in another group', async t => {
  const f = setup(t);
  f.store.setMaxPerChat(1);
  for (const group of [1, 0]) {
    const key = group ? 'group:1' : 'private:42';
    await f.send(recall(6, group));
    const retired = f.store.findByMid(key, '6');
    assert.equal(retired.eventKind, 'recalled');
    f.store.appendIncoming(key, { mid: 7, text: 'after' }, { recordOnly: true });
    assert.ok(!f.store.getMessage(key, retired.id));
  }
  await f.close();
  const g = setup(t, f.dataDir);
  g.onebot.call = async (_, p) => ({ messages: [message(6, p.group_id || 0)] });
  await g.replay();
  await g.replay();
  assert.deepEqual(g.wakes, ['group:2/6']);
  for (const key of ['group:1', 'private:42']) {
    assert.equal(g.store.findByMid(key, 6).eventKind, 'recalled');
    assert.equal(g.store.db.prepare("SELECT count(*) n FROM messages WHERE chat_key=? AND mid='6'").get(key).n, 0);
  }
});

test('withdrawal preempts an awaited group command before dispatch', { timeout: 3000 }, async t => {
  const f = setup(t), entered = Promise.withResolvers(), gate = Promise.withResolvers();
  f.adminServices.handleGroupMessage = async () => { entered.resolve(); await gate.promise; return false; };
  const pending = f.send(message(9));
  try {
    await entered.promise;
    await f.send(recall(9));
    assert.equal(f.store.findByMid('group:1', 9).eventKind, 'recalled');
  } finally { gate.resolve(); }
  await pending;
  assert.deepEqual(f.wakes, []);
});
