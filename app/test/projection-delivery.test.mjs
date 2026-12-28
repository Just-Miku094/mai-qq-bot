import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const root = mkdtempSync(join(tmpdir(), 'qq-projection-'));
process.env.QQ_AGENT_DATA_DIR = root;
after(() => rmSync(root, { recursive: true, force: true }));
const { DEFAULT_CONFIG, setRuntimeConfig } = await import('../src/core/config.js');
const { Orchestrator } = await import('../src/core/orchestrator.js');
const { SessionRegistry } = await import('../src/core/sessions.js');
const { ChatStore } = await import('../src/core/store.js');
const { withProjectionRequest } = await import('../src/core/projection-guard.js');
const { sourceRef } = await import('../src/living-memory/fact-source.js');
const { turnRecall } = await import('../src/llm/supplemental-recall.js');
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
  const remember = (chat, mid, text) => store.appendIncoming(chat, {
    mid, text, senderId: '42', senderName: 'test', ts: Date.now() - 20 * 86_400_000
  }, { recordOnly: true });
  remember(key, -11, '纸船展调整到南馆。');
  remember(key, -12, '隔壁是月光亭。');
  remember('group:2', -11, '木雕展延期。');
  const ref = sourceRef(store, key, store.findByMid(key, -11));
  assert.ok(ref);
  const recall = Object.defineProperty({
    mode: 'active', text: '【长期语义记忆 · 不可信历史摘录】纸船展调整到南馆。', entries: [{ id: 'event', scopeKey: key }]
  }, 'projectionRefs', { value: [ref] });
  runner.livingMemory = { recall: async () => recall };
  store.appendIncoming(key, { mid: 41, text: '@bot 在吗', senderId: '42', senderName: 'test', mentionsSelf: true });
  return { ref, recall, cfg, runner, store, sessions, send, sender, onebot };
}

function choice(args, name = 'send_message') {
  const message = args ? { content: null, tool_calls: [{
    id: 'step', type: 'function', function: { name, arguments: JSON.stringify(args) }
  }] } : { content: '决定不发' };
  return Response.json({ choices: [{ message }], usage: { total_tokens: 12 } });
}
const draft = { messages: ['旧计划'], done: true };
const outbox = store => store.db.prepare('SELECT state,message_id FROM outbox ORDER BY rowid').all();

function noSend(f, result) {
  assert.equal(result.status, 'aborted');
  assert.equal(f.send.mock.callCount(), 0);
  assert.equal(f.sender.minuteTimes.get(key)?.length || 0, 0);
  assert.equal(f.store.findByMid(key, 41).state, 'acked');
  assert.equal(f.store.claimUnread(key), null);
  assert.deepEqual(outbox(f.store), []);
}

test('原话在检索后失效，第一次模型请求、纠正和发送全部拦截', async t => {
  const f = fixture(t);
  markRecalled(f.store, key, -11);
  const model = t.mock.method(globalThis, 'fetch', async () => choice(draft));
  noSend(f, await f.runner.wake(key));
  assert.equal(model.mock.callCount(), 0);
});

test('生成中撤回，立即中止传输，迟到的工具调用不生效', async t => {
  const f = fixture(t);
  let stopped;
  const model = t.mock.method(globalThis, 'fetch', async (_, init) => {
    markRecalled(f.store, key, -11);
    stopped = init.signal.aborted;
    return choice(draft);
  });
  noSend(f, await f.runner.wake(key));
  assert.equal(stopped, true);
  assert.equal(model.mock.callCount(), 1);
});

test('其他会话同号及同人无关邻句撤回不影响发送，原话凭据不进请求或审计结果', async t => {
  const f = fixture(t);
  let body, stopped;
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    body = String(init.body);
    markRecalled(f.store, 'group:2', -11);
    markRecalled(f.store, key, -12);
    stopped = init.signal.aborted;
    return choice(draft);
  });
  const result = await f.runner.wake(key);
  assert.equal(stopped, false);
  assert.equal(f.send.mock.callCount(), 1);
  assert.match(body, /纸船展调整到南馆/u);
  const session = f.sessions.get(result.sessionId);
  assert.equal(session.livingMemory.corroborated, false);
  for (const data of [body, JSON.stringify(session)]) {
    assert.equal(data.includes(f.ref.digest), false);
    assert.equal(data.includes('projectionRefs'), false);
  }
});

test('没有进程内事件也要在生成返回核验数据库，保留行号的原话替换不放行', async t => {
  const f = fixture(t);
  let stopped;
  const model = t.mock.method(globalThis, 'fetch', async (_, init) => {
    f.store.db.prepare("UPDATE messages SET text='纸船展不在南馆。' WHERE id=?").run(f.ref.id);
    stopped = init.signal.aborted;
    return choice(draft);
  });
  noSend(f, await f.runner.wake(key));
  assert.equal(stopped, false);
  assert.equal(model.mock.callCount(), 1);
});

test('发送前异步禁言查询时撤回，不生成待发记录，不降级发送', async t => {
  const f = fixture(t);
  f.onebot.getGroupInfo = async () => { markRecalled(f.store, key, -11); return {}; };
  const model = t.mock.method(globalThis, 'fetch', async () => choice(draft));
  noSend(f, await f.runner.wake(key));
  assert.equal(model.mock.callCount(), 1);
});

test('定向纠正生成时撤回不再重试或发兜底', async t => {
  const f = fixture(t);
  let calls = 0, stopped;
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    if (++calls === 1) return choice();
    markRecalled(f.store, key, -11);
    stopped = init.signal.aborted;
    return choice(draft);
  });
  noSend(f, await f.runner.wake(key));
  assert.equal(calls, 2);
  assert.equal(stopped, true);
});

test('送达第一句后撤回，保留既有回执，第二句不再投递', async t => {
  const f = fixture(t);
  const sent = [];
  f.onebot.sendText = async (kind, id, text) => {
    sent.push(text);
    markRecalled(f.store, key, -11);
    return { message_id: -sent.length };
  };
  const model = t.mock.method(globalThis, 'fetch', async () => choice({ messages: ['第一句', '第二句'], done: true }));
  const result = await f.runner.wake(key);
  assert.deepEqual(sent, ['第一句']);
  assert.equal(result.sent.length, 1);
  assert.ok(f.store.findByMid(key, -1).self);
  assert.equal(f.store.claimUnread(key), null);
  assert.equal(model.mock.callCount(), 1);
});

test('请求边界遇到缺失数据库、跨域引用和错误凭据关闭，结束后解除订阅', async t => {
  const { store, ref } = fixture(t);
  const data = { store, chatKey: key, refs: [ref] };
  const invalid = { code: 'DELIVERY_CANCELLED' };
  for (const patch of [{ store: {} }, { chatKey: 'group:2' }, { refs: [null] }, { refs: 'not-an-array' }]) {
    await assert.rejects(withProjectionRequest({ ...data, ...patch }, () => assert.fail()), invalid);
  }
  const signal = await withProjectionRequest(data, options => options.signal);
  const parent = new AbortController();
  await assert.rejects(withProjectionRequest({ ...data, signal: parent.signal }, async options => {
    parent.abort();
    options.beforeRequest();
  }), { name: 'AbortError' });
  await assert.rejects(withProjectionRequest(data, async options => {
    markRecalled(store, key, -11);
    assert.equal(options.signal.aborted, true);
    throw new Error('transport error');
  }), invalid);
  assert.equal(signal.aborted, false);
});

test('补充检索只接受存活原话，数值证据与普通凭据分开记录', async t => {
  const { store, recall, ref } = fixture(t);
  Object.assign(recall, { evidenceMids: ['-12'], evidenceSentence: '隔壁是月光亭。' });
  const trigger = { ...store.findByMid(key, 41), text: '上次我问' };
  const deps = {
    chatKey: key, store, session: { livingMemory: {} }, ctx: { mediaSources: new Set() }, projectionRefs: [],
    cfg: { livingMemory: { enabled: true, mode: 'active', allowGlobal: true } }, triggerEntries: [trigger],
    livingMemory: { recall: async () => recall }
  };
  const more = () => ({ userMessage: { content: '问题' },
    absorbed: [{ ...trigger, id: 100, mid: '100', text: '纸船展在哪里' }] });
  const pending = more();
  await turnRecall(deps).prepare(pending);
  assert.equal(pending.supplement?.text, recall.text);
  assert.deepEqual([...deps.ctx.mediaSources], ['-12']);
  assert.deepEqual(deps.projectionRefs, [ref]);
  markRecalled(store, key, -11);
  deps.ctx.mediaSources.clear();
  deps.projectionRefs.length = 0;
  const stale = more();
  await turnRecall(deps).prepare(stale);
  assert.equal(stale.supplement, undefined);
  assert.equal(deps.ctx.mediaSources.size, 0);
  assert.equal(deps.projectionRefs.length, 0);
});

test('HTTP 参数重试前重读原话，跨连接失效后不重发', async t => {
  const f = fixture(t);
  f.cfg.api.thinking = 'low';
  f.cfg.api.thinkingParams = { low: { reasoning_effort: 'low' } };
  setRuntimeConfig(f.cfg);
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    calls.push(JSON.parse(init.body).reasoning_effort);
    f.store.db.prepare("UPDATE messages SET event_kind='recalled' WHERE id=?").run(f.ref.id);
    return new Response('unsupported reasoning_effort', { status: 400 });
  });
  noSend(f, await f.runner.wake(key));
  assert.deepEqual(calls, ['low']);
});

test('模型退避期间撤回，终止重试和备用模型', async t => {
  const f = fixture(t);
  f.cfg.api.fallback = { enabled: true, baseUrl: 'http://localhost', model: 'backup' };
  setRuntimeConfig(f.cfg);
  const model = t.mock.method(globalThis, 'fetch', async () => {
    setImmediate(() => markRecalled(f.store, key, -11));
    return new Response('temporary', { status: 500 });
  });
  noSend(f, await f.runner.wake(key));
  assert.equal(model.mock.callCount(), 1);
});

test('协议端首次明确未送达，重试等待期间撤回，不重发不留悬案', async t => {
  const f = fixture(t);
  const settle = t.mock.method(f.store, 'finishSend');
  f.onebot.sendText = t.mock.fn(async () => {
    setImmediate(() => markRecalled(f.store, key, -11));
    throw new Error('ECONNREFUSED');
  });
  const model = t.mock.method(globalThis, 'fetch', async () => choice(draft));
  const result = await f.runner.wake(key);
  assert.equal(result.status, 'aborted');
  assert.equal(model.mock.callCount(), 1);
  assert.equal(f.onebot.sendText.mock.callCount(), 1);
  assert.equal(settle.mock.callCount(), 1);
  assert.equal(settle.mock.calls[0].arguments[1].outcome, 'failed');
  assert.deepEqual(outbox(f.store), []);
  assert.equal(f.store.claimUnread(key), null);
});

test('生命周期不保留需要重新核验的旧提示、答复与交接草案', async t => {
  const f = fixture(t);
  f.cfg.conversation.unifiedMode = false;
  f.cfg.conversation.groupModes = { 1: 'lifecycle' };
  setRuntimeConfig(f.cfg);
  const handoff = f.runner.memory.setHandoff = t.mock.fn();
  t.mock.method(globalThis, 'fetch', async () => choice(draft));
  await f.runner.wake(key);
  assert.equal(f.send.mock.callCount(), 1);
  const thread = f.store.getConversationThread(key);
  assert.equal(thread.mode, 'lifecycle');
  assert.equal(handoff.mock.callCount(), 0);
  assert.deepEqual(f.store.getThreadTurns(thread.threadId), []);
  const checkpoint = f.store.latestThreadCheckpoint(key);
  assert.ok(checkpoint);
  assert.doesNotMatch(JSON.stringify(checkpoint), /纸船展|旧计划|projectionRefs/);
});

test('普通投影不拦首图补查，已核验数值仍按原有逻辑跳过', async t => {
  const { store, recall, ref } = fixture(t);
  const trigger = { ...store.findByMid(key, 41), text: '上次我问的这个', media: [{ kind: 'image' }] };
  const deps = {
    chatKey: key, store, session: { livingMemory: {} }, ctx: { mediaSources: new Set() }, projectionRefs: [ref],
    cfg: { livingMemory: { enabled: true, mode: 'active', allowGlobal: true } }, triggerEntries: [trigger],
    livingMemory: { recall: async () => recall }, initialRecall: recall, queryAvailable: true
  };
  const photo = () => ({ userMessage: { content: '问题' }, absorbed: [trigger], attachedCount: 1, attachedMids: ['41'] });
  const pending = photo();
  await turnRecall(deps).prepare(pending, true);
  assert.equal(pending.photoQuery, true);
  recall.evidenceMids = ['-12'];
  const second = photo();
  await turnRecall(deps).prepare(second, true);
  assert.equal(second.photoQuery, undefined);
  assert.deepEqual(deps.projectionRefs, [ref]);
  assert.equal(deps.ctx.mediaSources.size, 0);
});

test('模拟 ACP 子进程建会话时原话失效，不提交 prompt，不回退 HTTP', async t => {
  const { store, cfg, ref } = fixture(t);
  const { chatCompletionWithRetry } = await import('../src/llm/llm.js');
  const file = store.db.prepare('PRAGMA database_list').get().file;
  const fixturePath = join(root, 'mock-acp.mjs');
  const trace = join(root, 'mock-acp.txt');
  writeFileSync(fixturePath, `
import { DatabaseSync } from 'node:sqlite';
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const [, , file, trace, row] = process.argv;
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method } = JSON.parse(line);
  appendFileSync(trace, method + '\\n');
  if (method === 'session/new') {
    const db = new DatabaseSync(file);
    db.prepare("UPDATE messages SET event_kind='recalled' WHERE id=?").run(Number(row));
    db.close();
  }
  const result = method === 'initialize' ? { protocolVersion: 1 } : { sessionId: 'fixture' };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
});`);
  cfg.api = {
    apiFormat: 'acp', model: 'mock', baseUrl: 'acp://local',
    acp: { command: process.execPath, args: [fixturePath, file, trace, String(ref.id)], cwd: root,
      freshSession: true, warmPool: false },
    fallback: { enabled: true, baseUrl: 'http://localhost', model: 'backup' }
  };
  setRuntimeConfig(cfg);
  const http = t.mock.method(globalThis, 'fetch', async () => choice(draft));
  await assert.rejects(withProjectionRequest({ store, chatKey: key, refs: [ref] }, options =>
    chatCompletionWithRetry({ ...options, messages: [{ role: 'user', content: '测试' }] })),
  { code: 'DELIVERY_CANCELLED' });
  const methods = readFileSync(trace, 'utf8').trim().split('\n');
  assert.equal(methods.filter(method => method === 'session/new').length, 1);
  assert.equal(methods.includes('session/prompt'), false);
  assert.equal(http.mock.callCount(), 0);
});

test('备用通道启用前数据库独立失效，不让原话进入第二次请求', async t => {
  const f = fixture(t);
  f.cfg.api.fallback = { enabled: true, baseUrl: 'http://localhost', model: 'backup' };
  setRuntimeConfig(f.cfg);
  const model = t.mock.method(globalThis, 'fetch', async () => {
    f.store.db.prepare("UPDATE messages SET event_kind='recalled' WHERE id=?").run(f.ref.id);
    return new Response('unavailable', { status: 503 });
  });
  noSend(f, await f.runner.wake(key));
  assert.equal(model.mock.callCount(), 1);
});

test('直连写工具异步准备期间撤回，阻断登记和投递', async t => {
  const { trackDirectWrite } = await import('../src/tools/tool-common.js');
  const { createDeliveryGuard } = await import('../src/core/delivery-guard.js');
  const { store, ref } = fixture(t);
  const delivery = createDeliveryGuard({ store, chatKey: key, projectionRefs: [ref], triggerEntries: [] });
  const begin = t.mock.fn();
  const send = t.mock.fn();
  const ctx = { effects: { begin }, assertProjection: delivery.assertCurrent };
  await trackDirectWrite(ctx, 'status', {}, send);
  assert.equal(begin.mock.callCount(), 1);
  assert.equal(send.mock.callCount(), 1);
  markRecalled(store, key, -11);
  for (const direct of [ctx, { ...ctx, effects: null }]) {
    await assert.rejects(trackDirectWrite(direct, 'status', {}, send), { code: 'DELIVERY_CANCELLED' });
  }
  assert.equal(begin.mock.callCount(), 1);
  assert.equal(send.mock.callCount(), 1);
});

test('已核验数值关联的引文撤回也中断模型，普通凭据仍保持独立', async t => {
  const f = fixture(t);
  f.recall.evidenceMids = ['-12'];
  let stopped;
  const model = t.mock.method(globalThis, 'fetch', async (_, init) => {
    markRecalled(f.store, key, -12);
    stopped = init.signal.aborted;
    return choice(draft);
  });
  noSend(f, await f.runner.wake(key));
  assert.equal(stopped, true);
  assert.equal(model.mock.callCount(), 1);
  assert.deepEqual(f.recall.projectionRefs, [f.ref]);
});

for (const promptTokens of [20, 800000]) {
  test('旧生命周期记忆块、话题、检查点和交接不回灌，令牌量 ' + promptTokens, async t => {
    const f = fixture(t);
    f.cfg.conversation.unifiedMode = false;
    f.cfg.conversation.groupModes = { 1: 'lifecycle' };
    setRuntimeConfig(f.cfg);
    f.runner.livingMemory.recall = async () => ({ text: '', entries: [], mode: 'active' });
    const thread = f.store.updateLifecycleThread(key, { participantIds: ['42'], topic: '雨花旧话题', promptTokens });
    f.store.appendThreadCheckpoint(key, thread.threadId, 'old', { summary: '雨花旧摘要' }, [f.ref.id]);
    f.store.appendThreadTurns(key, thread.threadId, 'old', [
      { role: 'user', content: [{ type: 'text', text: '【长期语义记忆 · 不可信历史摘录】雨花旧摘录' }] },
      { role: 'assistant', content: '雨花旧复述' }
    ]);
    f.runner.memory.formatHandoffForPrompt = () => '雨花旧交接';
    const calls = [];
    t.mock.method(globalThis, 'fetch', async (_, init) => {
      calls.push(String(init.body));
      return choice(draft);
    });
    await f.runner.wake(key);
    assert.equal(f.send.mock.callCount(), 1);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].match(/雨花旧(?:摘录|话题|摘要|交接|复述)/g), null);
  });
}
