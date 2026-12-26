import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const root = mkdtempSync(join(tmpdir(), 'qq-delivery-'));
process.env.QQ_AGENT_DATA_DIR = root;
after(() => rmSync(root, { recursive: true, force: true }));
const { DEFAULT_CONFIG, setRuntimeConfig } = await import('../src/core/config.js');
const { Orchestrator } = await import('../src/core/orchestrator.js');
const { SessionRegistry } = await import('../src/core/sessions.js');
const { ChatStore } = await import('../src/core/store.js');
const key = 'group:1';

const { markRecalled } = await import('../src/console/recall-sync.js');
const { SendQueue } = await import('../src/onebot/sender.js');

function fixture(t) {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.runtime = { ...cfg.runtime, mode: 'active', paused: false };
  cfg.allow.groups = ['1'];
  cfg.api.model = 'mock';
  cfg.api.baseUrl = 'http://localhost';
  cfg.conversation.mode = 'legacy';
  cfg.conversation.replyGuardEnabled = true;
  cfg.humanize.enabled = false;
  cfg.send.minGapMs = cfg.send.maxGapMs = 200;
  cfg.memory.consolidateEnabled = false;
  cfg.sticker.enabled = false;
  setRuntimeConfig(cfg);
  const dataDir = mkdtempSync(join(root, 'store-'));
  const store = new ChatStore(0, { dataDir });
  const sessions = new SessionRegistry();
  const send = t.mock.fn(async () => ({ message_id: -7 }));
  const onebot = { selfId: '888', sendText: send };
  const sender = new SendQueue({ store, onebot });
  const runner = new Orchestrator({
    store, sessions,
    sender,
    memory: { formatForPrompt: () => '', formatHandoffForPrompt: () => '' },
    onebot: { selfId: '888', selfNickname: 'bot', getGroupInfo: async () => ({ group_name: 'test' }) },
    stickers: {}
  });
  t.after(async () => { await runner.abortAll(); store.close(); });
  store.appendIncoming(key, { mid: 41, text: '@bot 在吗', senderId: '42', senderName: 'test', mentionsSelf: true });
  return { cfg, runner, store, sessions, send, sender, onebot };
}

function add(store, mid, text = '换个话题', senderId = '42') {
  store.appendIncoming(key, { mid, text, senderId });
}

function choice(args, name = 'send_message') {
  const message = args ? { content: null, tool_calls: [{
    id: 'step', type: 'function', function: { name, arguments: JSON.stringify(args) }
  }] } : { content: '决定不发' };
  return Response.json({ choices: [{ message }], usage: { total_tokens: 12 } });
}
const draft = { messages: ['旧计划'], done: true };
const outbox = store => store.db.prepare('SELECT state,message_id FROM outbox ORDER BY rowid').all();

test('等待禁言查询时撤回，未发出、未计数、没有纠正或故障兜底', async t => {
  const { runner, onebot, store, send, sender } = fixture(t);
  onebot.getGroupInfo = async () => { markRecalled(store, key, 41); return {}; };
  const model = t.mock.method(globalThis, 'fetch', async () => choice(draft));
  const result = await runner.wake(key);
  assert.equal(send.mock.callCount(), 0);
  assert.equal(model.mock.callCount(), 1);
  assert.equal(sender.minuteTimes.get(key)?.length || 0, 0);
  assert.equal(result.status, 'aborted');
  assert.equal(store.findByMid(key, 41).state, 'acked');
  assert.deepEqual(outbox(store), []);
});

test('首条送达后撤回只停后续气泡，不重跑也不丢回执', async t => {
  const { runner, onebot, store } = fixture(t);
  const sent = [];
  onebot.sendText = async (kind, id, text) => {
    sent.push(text);
    markRecalled(store, key, 41);
    return { message_id: -sent.length };
  };
  const model = t.mock.method(globalThis, 'fetch', async () => choice({ messages: ['第一句', '第二句'], done: true }));
  const result = await runner.wake(key);
  assert.deepEqual(sent, ['第一句']);
  assert.equal(model.mock.callCount(), 1);
  assert.equal(result.sent.length, 1);
  assert.ok(store.findByMid(key, -1).self);
  assert.equal(store.findByMid(key, 41).state, 'acked');
  assert.equal(store.claimUnread(key), null);
});

test('同批有人撤回，未送达时只让其他仍然有效的输入重新排队', async t => {
  const { runner, store, send } = fixture(t);
  add(store, 42, '还有我的问题', '43');
  t.mock.method(globalThis, 'fetch', async () => {
    markRecalled(store, key, 41);
    return choice(draft);
  });
  await runner.wake(key);
  assert.equal(send.mock.callCount(), 0);
  assert.equal(store.findByMid(key, 41).state, 'acked');
  assert.equal(store.findByMid(key, 42).state, 'pending');
  assert.equal(store.hasLeasedRun(key), false);
});

test('运行中屏蔽发言人时不把旧草稿或纠正文字送出', async t => {
  const { runner, store, cfg, send } = fixture(t);
  t.mock.method(globalThis, 'fetch', async () => {
    setRuntimeConfig({ ...cfg, blocklist: { 1: ['42'] } });
    return choice(draft);
  });
  await runner.wake(key);
  assert.equal(send.mock.callCount(), 0);
  assert.equal(store.findByMid(key, 41).state, 'acked');
});

test('纠正请求中撤回引用目标，不降级成无引用的普通外发', async t => {
  const { runner, store, send } = fixture(t);
  store.appendIncoming(key, { mid: 57, senderId: '23', text: '历史' }, { recordOnly: true });
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    if (++calls === 1) return choice();
    markRecalled(store, key, 57);
    return choice({ ...draft, replyToMessageId: '#57' });
  });
  await runner.wake(key);
  assert.equal(calls, 2);
  assert.equal(send.mock.callCount(), 0);
  assert.equal(store.findByMid(key, 41).state, 'acked');
  assert.equal(store.claimUnread(key), null);
});

test('排队时的新补充交给下一轮，只有更新后的内容出队', async t => {
  const { runner, onebot, store, send } = fixture(t);
  onebot.getGroupInfo = async () => { add(store, 42, '新计划'); return {}; };
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => ++calls === 1 ? choice(draft) : choice({ messages: ['新计划'], done: true }));
  await runner.wake(key);
  assert.equal(calls, 2);
  assert.deepEqual(send.mock.calls.map(c => c.arguments[2]), ['新计划']);
  assert.equal(store.findByMid(key, 42).state, 'acked');
});

test('排队间普通群友插话不打断对原发言人的正常回复', async t => {
  const { runner, onebot, store, send } = fixture(t);
  onebot.getGroupInfo = async () => { add(store, 42, '旁聊', '56'); return {}; };
  t.mock.method(globalThis, 'fetch', async () => choice(draft));
  await runner.wake(key);
  assert.equal(send.mock.callCount(), 1);
  assert.equal(store.findByMid(key, 42).state, 'pending');
});

test('语音明确收尾且成功时不再请求另一轮', async t => {
  const { runner, cfg, store, send } = fixture(t);
  cfg.tts = { enabled: true, provider: 'fish', apiKey: 'fixture' };
  setRuntimeConfig(cfg);
  store.updateByMid(key, 41, { text: '@bot 发条语音说晚安' });
  const voice = t.mock.fn(async () => ({ message_id: -9 }));
  runner.sender = { voice, sendTextBatch: send };
  let models = 0;
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (!String(url).includes('localhost')) return new Response(Buffer.alloc(1024));
    return ++models === 1 ? choice({ text: 'おやすみ', done: true }, 'send_voice') : choice();
  });
  await runner.wake(key);
  assert.equal(voice.mock.callCount(), 1);
  assert.equal(send.mock.callCount(), 0);
  assert.equal(models, 1);
});

test('明确结果未知，即使错误含拒绝连接也不重试，不继续同批后半段', async t => {
  const { sender, onebot, store } = fixture(t);
  const tx = t.mock.fn(async () => { throw Object.assign(new Error('ECONNREFUSED'), { outcome: 'unknown' }); });
  onebot.sendText = tx;
  await assert.rejects(sender.sendTextBatch(key, ['一', '二']));
  assert.equal(tx.mock.callCount(), 1);
  assert.deepEqual(outbox(store).map(row => row.state), ['unknown']);
});

test('等待重试时撤回引用，第一笔明确失败不升级为未知', async t => {
  const { sender, onebot, store } = fixture(t);
  const tx = t.mock.fn(async () => {
    markRecalled(store, key, 41);
    throw new Error('ECONNREFUSED');
  });
  onebot.sendText = tx;
  await assert.rejects(sender.sendTextBatch(key, ['一'], { replyToMessageId: '41' }));
  assert.equal(tx.mock.callCount(), 1);
  assert.deepEqual(outbox(store).map(row => row.state), ['failed']);
});

test('发送中收到撤回且回执不明，核对优先，禁止重试与补发', async t => {
  const { runner, store, onebot } = fixture(t);
  const tx = t.mock.fn(async () => {
    markRecalled(store, key, 41);
    throw new Error('ECONNRESET');
  });
  onebot.sendText = tx;
  t.mock.method(globalThis, 'fetch', async () => choice(draft));
  await runner.wake(key);
  assert.equal(tx.mock.callCount(), 1);
  assert.deepEqual(outbox(store).map(row => row.state), ['unknown']);
  assert.equal(store.findByMid(key, 41).state, 'held');
  assert.equal(store.claimUnread(key), null);
});

test('空错误不算成功，迟到结果不能覆盖未知、人工核对或已确认的状态', t => {
  const { store } = fixture(t);
  const op = store.beginSend(key, 'run', {});
  store.finishSend(op, { error: '' });
  assert.equal(outbox(store)[0].state, 'unknown');
  store.finishSend(op, { messageId: 5 });
  assert.equal(outbox(store)[0].state, 'unknown');
  store.db.prepare("UPDATE outbox SET state='reconciled_failed' WHERE id=?").run(op);
  store.finishSend(op, { messageId: 7 });
  assert.equal(outbox(store)[0].state, 'reconciled_failed');
  const confirmed = store.beginSend(key, 'run', {});
  store.finishSend(confirmed, { messageId: -9 });
  store.finishSend(confirmed, { error: 'timeout' });
  assert.equal(outbox(store)[1].state, 'sent');
  assert.equal(outbox(store)[1].message_id, '-9');
  for (const outcome of ['unknown', 'failed']) {
    const next = store.beginSend(key, 'run', {});
    store.finishSend(next, { outcome });
    assert.equal(outbox(store).at(-1).state, outcome);
  }
});

test('中断的租约恢复时不重新领取已撤回的消息', t => {
  const { store } = fixture(t);
  const lease = store.claimUnread(key);
  markRecalled(store, key, 41);
  assert.equal(store.failLeasedRunsAtStartup(), 1);
  assert.equal(store.hasLeasedRun(key), false);
  assert.equal(store.findByMid(key, 41).state, 'acked');
  assert.equal(store.claimUnread(key), null);
  assert.equal(store.ackLease(lease.id), 0);
});

test('取消语音排队不中转、也不消耗 QQ 发送限额', async t => {
  const { sender, onebot } = fixture(t);
  onebot.sendRecord = t.mock.fn(async () => ({ message_id: 2 }));
  const controller = new AbortController();
  const pending = sender.voice(key, { file: 'fixture' }, { signal: controller.signal });
  await Promise.resolve();
  controller.abort();
  await assert.rejects(pending);
  assert.equal(onebot.sendRecord.mock.callCount(), 0);
  assert.equal(sender.hourTimes.get(key)?.length || 0, 0);
});

test('写前状态读取异常时不发消息、不消耗限额，原输入可重试', async t => {
  const { runner, store, onebot, send, sender } = fixture(t);
  onebot.getGroupInfo = async () => {
    store.deliverySource = () => { throw new Error('read error'); };
    return {};
  };
  const model = t.mock.method(globalThis, 'fetch', async () => choice(draft));
  const result = await runner.wake(key);
  assert.equal(send.mock.callCount(), 0);
  assert.equal(model.mock.callCount(), 1);
  assert.equal(sender.minuteTimes.get(key)?.length || 0, 0);
  assert.equal(result.status, 'aborted');
  assert.equal(store.findByMid(key, 41).state, 'pending');
  assert.deepEqual(outbox(store), []);
});

test('旧任务失去租约后不能再写入，也不能确认新任务持有的输入', async t => {
  const { runner, store, onebot, send } = fixture(t);
  let next;
  onebot.getGroupInfo = async () => {
    const row = store.findByMid(key, 41);
    store.failLease(row.lease_id, 'expired', { delayMs: 0 });
    next = store.claimUnread(key);
    return {};
  };
  t.mock.method(globalThis, 'fetch', async () => choice(draft));
  await runner.wake(key);
  assert.equal(send.mock.callCount(), 0);
  assert.ok(next?.id);
  assert.equal(store.findByMid(key, 41).lease_id, next.id);
  assert.deepEqual(outbox(store), []);
});

test('控制台试发区分完整回执、部分送达、结果未明和明确拒绝，不泄露正文', async t => {
  const { store, sender, onebot, cfg } = fixture(t);
  const { registerChatRoutes } = await import('../src/console/routes/chats.js');
  const noop = () => {};
  let route;
  const router = { add(method, path, fn) {
    if (method === 'POST' && path instanceof RegExp && path.test('/api/chats/group_1/test-send')) route = fn;
  } };
  const text = 'x'.repeat(123);
  cfg.send.hardSplitAt = 50;
  setRuntimeConfig(cfg);
  registerChatRoutes(router, {
    json: (_, status, data) => ({ status, ...data }), log: noop, readBody: async () => ({ text }), emit: noop,
    store, sender, orchestrator: {}, onebot, updateConfig: noop, groupDigest: {}, adminBriefing: {},
    getIncidentPilot: noop, getSlangPilot: noop
  });
  const post = () => route({}, {}, ['', 'group', '1']);
  let writes = 0;
  onebot.sendText = async () => {
    if (++writes === 1) return { message_id: 7 };
    throw Object.assign(new Error('timeout'), { outcome: 'unknown' });
  };
  const partial = await post();
  assert.equal(partial.status, 409);
  assert.equal(partial.code, 'PARTIAL_DELIVERY');
  assert.equal(partial.confirmed, 1);
  assert.equal(partial.total, 3);
  assert.equal(writes, 2);
  assert.match(partial.error, /核对/);
  assert.doesNotMatch(JSON.stringify(partial), /xxx/);
  const unknown = await post();
  assert.equal(unknown.status, 409);
  assert.equal(unknown.code, 'DELIVERY_UNCERTAIN');
  assert.equal(writes, 3);
  assert.doesNotMatch(JSON.stringify(unknown), /xxx/);
  cfg.send.hardSplitAt = 0;
  setRuntimeConfig(cfg);
  onebot.sendText = async () => { throw Object.assign(new Error('rejected'), { outcome: 'failed' }); };
  assert.equal((await post()).status, 502);
  onebot.sendText = async () => ({ message_id: -7 });
  assert.deepEqual(await post(), { status: 200, ok: true, messageId: -7 });
});
