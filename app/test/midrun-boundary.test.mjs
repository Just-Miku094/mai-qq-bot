import assert from 'node:assert/strict';
import { TINY_PNG64 } from './helpers/media-fixtures.mjs';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const root = mkdtempSync(join(tmpdir(), 'qq-inbox-'));
process.env.QQ_AGENT_DATA_DIR = root;
// Let outstanding session writes settle before removing the isolated store.
process.once('exit', () => rmSync(root, { recursive: true, force: true }));
const { DEFAULT_CONFIG, setRuntimeConfig } = await import('../src/core/config.js');
const { Orchestrator } = await import('../src/core/orchestrator.js');
const { SessionRegistry } = await import('../src/core/sessions.js');
const { ChatStore } = await import('../src/core/store.js');
const key = 'group:1';

const { createMidRunGuard } = await import('../src/llm/midrun-inbox.js');

function fixture(t, text = '@bot 在吗', past = 0) {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.runtime = { ...cfg.runtime, mode: 'active', paused: false };
  cfg.allow.groups = ['1'];
  cfg.api.model = 'mock';
  cfg.api.baseUrl = 'http://localhost';
  cfg.conversation.mode = 'legacy';
  cfg.conversation.replyGuardEnabled = false;
  cfg.memory.consolidateEnabled = false;
  cfg.sticker.enabled = false;
  setRuntimeConfig(cfg);
  const dataDir = mkdtempSync(join(root, 'store-'));
  const store = new ChatStore(0, { dataDir });
  const sessions = new SessionRegistry();
  const send = t.mock.fn(async () => ({ sent: [], failed: [] }));
  const runner = new Orchestrator({
    store, sessions,
    sender: { sendTextBatch: send },
    memory: { formatForPrompt: () => '', formatHandoffForPrompt: () => '' },
    onebot: { selfId: '888', selfNickname: 'bot', getGroupInfo: async () => ({ group_name: 'test' }) },
    stickers: {}
  });
  t.after(async () => { await runner.abortAll(); store.close(); });
  for (let i = 0; i < past; i++) {
    store.appendIncoming(key, { mid: i + 10, text: '历史片段' + i, senderName: 'test', senderId: '42' }, { recordOnly: true });
  }
  store.appendIncoming(key, { mid: 1, text, senderId: '42', senderName: 'test', mentionsSelf: true });
  return { cfg, runner, store, sessions, send, dataDir };
}

function add(store, mid, text = '换个话题', senderId = '42') {
  store.appendIncoming(key, { mid, text, senderId });
}

function begin(store, cfg, extra = {}) {
  const lease = store.claimUnread(key, { limit: 1 });
  const session = { sent: [] };
  const ctx = { triggerEntries: [] };
  const guard = createMidRunGuard({
    store, chatKey: key, leaseId: lease.id, nextIncomingId: lease.nextIncomingId,
    selfId: '888', cfg, triggerEntries: lease.messages, ctx, session, ...extra
  });
  guard.resetBatch();
  return { guard, ctx, session, lease };
}

test('首批放不下的旧消息和稍后恢复可领的重试均不算插话', async (t) => {
  const { store, cfg } = fixture(t);
  add(store, 2, '旧积压');
  add(store, 3, '旧重试');
  store.db.prepare('UPDATE messages SET available_at=? WHERE id=3').run(Date.now() + 60000);
  const { guard, lease } = begin(store, cfg);
  store.db.prepare('UPDATE messages SET available_at=0 WHERE id=3').run();
  assert.equal(await guard.beforeTool('send_message'), null);
  const messages = [];
  await guard.flushBatch(false, messages);
  assert.equal(messages.length, 0);
  add(store, 4, '新补充');
  assert.ok((await guard.beforeTool('send_message'))?.midRunStaleBlocked);
  await guard.flushBatch(false, messages);
  assert.match(messages[0].content, /新补充/);
  assert.doesNotMatch(messages[0].content, /旧积压|旧重试/);
  assert.equal(guard.commitPending(), true);
  assert.equal(store.ackLease(lease.id), 2);
  assert.deepEqual(store.peekUnread(key).map(m => m.text), ['旧积压', '旧重试']);
});

test('同批文字被拦后，后续语音、表情、文件等不可穿过，查询仍放行', async (t) => {
  const { store, cfg } = fixture(t);
  const { guard, session, ctx } = begin(store, cfg);
  add(store, 2);
  for (const name of ['send_message', 'send_voice', 'send_qq_voice', 'send_sticker',
    'send_face', 'send_poke', 'send_memory_image', 'send_group_file', 'send_private_file', 'send_message']) {
    assert.equal((await guard.beforeTool(name))?.midRunStaleBlocked, true, name);
  }
  assert.equal(await guard.beforeTool('get_recent_messages'), null);
  assert.equal(session.midRunInterjections, 1);
  const messages = [];
  await guard.flushBatch(false, messages);
  assert.equal(messages.length, 1);
  assert.equal(ctx.triggerEntries.length, 0);
  assert.equal(store.unreadCount(key), 1);
  assert.equal(guard.commitPending(), true);
  assert.equal(ctx.triggerEntries.length, 1);
  guard.resetBatch();
  assert.equal(await guard.beforeTool('send_voice'), null);
});

test('首个动作就是语音，先排除回声和被屏蔽者，准备和领取都检查', async (t) => {
  const { store, cfg } = fixture(t);
  const { guard, ctx } = begin(store, cfg);
  setRuntimeConfig({ ...cfg, blocklist: { 1: ['33'] } });
  add(store, 2, '回声', '888');
  add(store, 3, '已屏蔽', '33');
  assert.equal(await guard.beforeTool('send_voice'), null);
  add(store, 4, '有效输入');
  add(store, 5, '末尾屏蔽', '33');
  assert.ok((await guard.beforeTool('send_voice'))?.midRunStaleBlocked);
  const messages = [];
  await guard.flushBatch(false, messages);
  assert.match(messages[0].content, /有效输入/);
  assert.doesNotMatch(messages[0].content, /回声|屏蔽/);
  setRuntimeConfig({ ...cfg, blocklist: { 1: ['33', '42'] } });
  assert.equal(guard.commitPending(), false);
  assert.equal(ctx.triggerEntries.length, 0);
  assert.equal(store.unreadCount(key), 3);
  assert.equal(store.findByMid(key, 2).state, 'acked');
});

test('准备过程中快照变化，不能偷换成下一条或附加过期输入', async (t) => {
  const { store, cfg } = fixture(t);
  const { guard, ctx } = begin(store, cfg);
  add(store, 2);
  const messages = [];
  await guard.flushBatch(false, messages);
  store.markRead(key, [2]);
  add(store, 3);
  assert.equal(guard.commitPending(), false);
  assert.equal(store.unreadCount(key), 1);
  assert.equal(ctx.triggerEntries.length, 0);
});

test('取消后的待处理补充不并入原租约', async (t) => {
  const { store, cfg } = fixture(t);
  const controller = new AbortController();
  const { guard, ctx, lease } = begin(store, cfg, { signal: controller.signal });
  add(store, 2);
  await guard.flushBatch(false, []);
  controller.abort();
  assert.throws(() => guard.commitPending(), { name: 'AbortError' });
  assert.equal(ctx.triggerEntries.length, 0);
  assert.equal(store.ackLease(lease.id), 1);
  assert.equal(store.unreadCount(key), 1);
});

function reply(names = [], tokens = 20) {
  return Response.json({
    choices: [{ message: { content: names.length ? null : '已查看', tool_calls: names.map((name, i) => ({
      id: 'tool-' + i, type: 'function', function: { name, arguments: JSON.stringify({ messages: ['过期草稿'] }) }
    })) } }], usage: { prompt_tokens: tokens, total_tokens: tokens + 5, completion_tokens: 5 }
  });
}

for (const bound of ['rounds', 'tokens']) {
  test('达到 ' + bound + ' 边界时不确认未提交的补充，不走纠正外发', async (t) => {
    const { runner, store, cfg, send } = fixture(t);
    cfg.api.maxRounds = bound === 'rounds' ? 1 : 3;
    cfg.api.maxRunTokens = 20000;
    cfg.conversation.replyGuardEnabled = true;
    setRuntimeConfig(cfg);
    const fetch = t.mock.method(globalThis, 'fetch', async () => {
      add(store, 2);
      return reply(['send_message'], bound === 'tokens' ? 30000 : 20);
    });
    await runner.wake(key);
    assert.equal(store.findByMid(key, 2).state, 'pending');
    assert.equal(store.findByMid(key, 1).state, 'acked');
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(send.mock.callCount(), 0);
  });
}

test('完整执行器只在新一轮响应后领取一次，包含补充和每个工具的结果', async (t) => {
  const { runner, store, send } = fixture(t);
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    requests.push({ messages: JSON.parse(init.body).messages, state: store.findByMid(key, 2)?.state });
    if (requests.length === 1) {
      add(store, 2, '撤回计划');
      return reply(['send_message', 'send_message', 'finish']);
    }
    return reply();
  });
  await runner.wake(key);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].state, 'pending');
  assert.match(requests[1].messages.at(-1).content, /撤回计划/);
  assert.equal(requests[1].messages.filter(m => m.role === 'tool').length, 3);
  assert.equal(store.findByMid(key, 2).state, 'acked');
  assert.equal(send.mock.callCount(), 0);
});

test('停机先封住调度入口，重复停止或迟到的配置回调不能重新挂起定时器', async (t) => {
  const { runner, store } = fixture(t);
  runner.scheduleWake(key, 10000);
  assert.equal(runner.wakeQueue.size, 1);
  runner.beginShutdown();
  runner.beginShutdown();
  const recover = t.mock.method(store, 'recoverExpired');
  runner.startRecoveryLoop();
  runner.startProactiveLoop();
  runner.startReminderLoop();
  runner.startScheduledWakeTicker();
  runner.scheduleInitiativeWake(key, 60000);
  runner.scheduleWake(key);
  await runner.wake(key);
  assert.equal(runner.wakeQueue.size + runner.scheduledWakes.size + runner.proactiveTimers.size, 0);
  assert.ok(!runner.retryTimer && !runner.reminderTimer && !runner.scheduledWakeTicker);
  assert.equal(recover.mock.callCount(), 0);
  assert.equal(store.unreadCount(key), 1);
  const app = readFileSync(new URL('../src/console/composition/lifecycle.js', import.meta.url), 'utf8');
  const stop = app.slice(app.indexOf('function stop()'));
  assert.ok(stop.indexOf('drainApplication(') > 0);
  const drain = readFileSync(new URL('../src/console/shutdown.js', import.meta.url), 'utf8');
  const intake = drain.indexOf('stopIngress();');
  const block = drain.indexOf('orchestrator.beginDrain();');
  const wait = drain.indexOf('await ', intake);
  assert.ok(intake >= 0 && intake < block && block < wait);
  assert.ok(wait < drain.indexOf('orchestrator.beginShutdown();'));
});

test('正在请求时停机，重开数据库可领取无外发的输入和补充', async (t) => {
  const { runner, store, send, dataDir } = fixture(t);
  t.mock.method(globalThis, 'fetch', async () => {
    add(store, 2);
    runner.beginShutdown();
    return reply(['send_message']);
  });
  await runner.wake(key);
  await runner.abortAll();
  assert.equal(runner.runTasks.size + runner.liveLeases.size, 0);
  assert.equal(send.mock.callCount(), 0);
  const reopened = new ChatStore(0, { dataDir });
  try {
    assert.equal(reopened.hasLeasedRun(key), false);
    reopened.db.prepare('UPDATE messages SET available_at=0').run();
    const retry = reopened.claimUnread(key);
    assert.deepEqual(retry.messages.map(m => m.id), [1, 2]);
  } finally {
    reopened.close();
  }
});

test('同一条消息改写或撤回时丢弃整份旧草稿，不进入后续上下文', async (t) => {
  const { markRecalled } = await import('../src/console/recall-sync.js');
  const { store, cfg } = fixture(t);
  const { guard, ctx } = begin(store, cfg);
  const messages = [];
  add(store, 2, '改写前');
  await guard.flushBatch(false, messages);
  store.updateByMid(key, '2', { text: '改写后' });
  assert.equal(guard.commitPending(), false);
  assert.equal(guard.discardPending(messages), true);
  assert.deepEqual(messages, []);
  assert.equal(store.unreadCount(key), 1);
  await guard.flushBatch(false, messages);
  assert.match(messages[0].content, /改写后/);
  markRecalled(store, key, 2);
  assert.equal(guard.commitPending(), false);
  assert.equal(guard.discardPending(messages), true);
  assert.deepEqual(messages, []);
  assert.deepEqual(ctx.triggerEntries, []);
});

test('语音转写期间取消，准备中的补充未被领取', async (t) => {
  const { store, cfg } = fixture(t);
  const controller = new AbortController();
  const { guard, ctx } = begin(store, cfg, {
    signal: controller.signal, asrEnabled: true,
    transcribeFn: async () => { controller.abort(); return { text: '不应提交' }; }
  });
  store.appendIncoming(key, { mid: 2, senderId: '42', text: '[语音]', media: [{ kind: 'audio' }] });
  const messages = [];
  await assert.rejects(guard.flushBatch(false, messages), { name: 'AbortError' });
  assert.deepEqual(messages, []);
  assert.deepEqual(ctx.triggerEntries, []);
  assert.equal(store.unreadCount(key), 1);
});

test('纠正请求期间到达的补充阻止旧草稿和固定兜底', async (t) => {
  const { store, runner, cfg, send } = fixture(t);
  cfg.conversation.replyGuardEnabled = true;
  setRuntimeConfig(cfg);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    if (++calls === 1) return reply();
    add(store, 2);
    return reply(['send_message']);
  });
  await runner.wake(key);
  assert.equal(calls, 2);
  assert.equal(store.unreadCount(key), 1);
  assert.equal(send.mock.callCount(), 0);
});

test('同一次生成的缓存片段仍受保护，真正的新轮次沿用 ACP 一次上限', async (t) => {
  const { store, cfg } = fixture(t);
  cfg.api.apiFormat = 'acp';
  const { guard, session } = begin(store, cfg);
  add(store, 2);
  assert.ok(guard.beforeTool('send_sticker')?.midRunStaleBlocked);
  await guard.flushBatch(false, []);
  assert.ok(guard.commitPending());
  guard.resetBatch(true);
  assert.ok(guard.beforeTool('send_voice')?.midRunStaleBlocked);
  guard.resetBatch(false);
  add(store, 3);
  assert.equal(guard.beforeTool('send_message'), null);
  assert.equal(session.midRunInterjections, 1);
});

test('已有可见回复时补充单独调度，不卷入旧发送的核对', async (t) => {
  const { store, cfg } = fixture(t);
  const { guard, session, lease } = begin(store, cfg);
  session.visibleReply = true;
  add(store, 2);
  assert.ok(guard.beforeTool('send_message')?.midRunStaleBlocked);
  assert.ok(guard.deferAfterDelivery());
  const messages = [];
  await guard.flushBatch(false, messages);
  assert.deepEqual(messages, []);
  assert.equal(store.ackLease(lease.id), 1);
  assert.equal(store.unreadCount(key), 1);
});

test('补图不会让插话误判为被改写，成功领取后仍能查到附件', async (t) => {
  const { store, cfg } = fixture(t);
  const url = 'base64://' + TINY_PNG64;
  const onebot = { getMsg: async () => ({ message: [{ type: 'image', data: { url } }] }) };
  const { guard } = begin(store, cfg, { canSeeImages: true, onebot });
  add(store, 2, '[图片]');
  const messages = [];
  await guard.flushBatch(false, messages);
  assert.ok(messages[0].content.some(part => part.type === 'image_url'));
  assert.equal(store.findByMid(key, 2).media.length, 0);
  assert.equal(guard.commitPending(), true);
  assert.equal(store.findByMid(key, 2).media[0].url, url);
});

test('补充包含引用时，引用被撤回后不再提交旧内容', async (t) => {
  const { markRecalled } = await import('../src/console/recall-sync.js');
  const { store, cfg } = fixture(t);
  const { guard } = begin(store, cfg, { canSeeImages: true });
  store.appendIncoming(key, { mid: 2, senderId: '42', text: '看看', reply: { messageId: '1' } });
  await guard.flushBatch(false, []);
  markRecalled(store, key, 1);
  assert.equal(guard.commitPending(), false);
  assert.equal(store.unreadCount(key), 1);
});

test('额外的媒体、分享和互动出口同样遵从同批拦截', (t) => {
  const { store, cfg } = fixture(t);
  const { guard } = begin(store, cfg);
  add(store, 2);
  for (const name of ['send_media_snapshot', 'react_to_message', 'share_bilibili', 'generate_image',
    'like_album_photo', 'comment_album_photo', 'upload_to_group_album']) {
    assert.ok(guard.beforeTool(name)?.midRunStaleBlocked, name);
  }
});

for (const tool of ['send_message', 'finish']) {
  test('只查询后来了补充，缓存的 ' + tool + ' 不能越过新一轮真实响应', async (t) => {
    const { store, runner, send } = fixture(t);
    const states = [];
    t.mock.method(globalThis, 'fetch', async (_, init) => {
      const messages = JSON.parse(init.body).messages;
      states.push([store.findByMid(key, 2)?.state, messages.filter(m =>
        m.role === 'user' && JSON.stringify(m.content).includes('新的指令')).length]);
      if (states.length === 1) {
        add(store, 2, '新的指令');
        return reply(['get_recent_messages']);
      }
      if (states.length === 2) {
        const body = await reply([tool]).json();
        body.usage = { prompt_tokens: 20, completion_tokens: 0, total_tokens: 20, cached_tokens: 20 };
        return Response.json(body);
      }
      return reply();
    });
    await runner.wake(key);
    assert.equal(send.mock.callCount(), 0);
    assert.deepEqual(states, [[undefined, 0], ['pending', 1], ['pending', 1]]);
    assert.equal(store.findByMid(key, 2).state, 'acked');
  });
}

test('请求返回前撤回补充时，作废该响应并保留后来到达的输入', async (t) => {
  const { markRecalled } = await import('../src/console/recall-sync.js');
  const { store, runner, send } = fixture(t);
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    if (++requests === 1) {
      add(store, 2);
      return reply(['send_message']);
    }
    if (requests === 2) {
      markRecalled(store, key, 2);
      add(store, 3);
      return reply(['send_message']);
    }
    return reply();
  });
  await runner.wake(key);
  assert.equal(requests, 2);
  assert.equal(send.mock.callCount(), 0);
  assert.equal(store.findByMid(key, 3).state, 'pending');
});

function lookup(offset = 0) {
  return Response.json({
    choices: [{ message: { content: null, tool_calls: [{
      id: 'read-' + offset, type: 'function',
      function: { name: 'get_recent_messages', arguments: JSON.stringify({ limit: 3, offset }) }
    }] } }], usage: { total_tokens: 20 }
  });
}

test('只读查证后另附短答提示，真实回执保留 JSON，仍可继续翻页', async t => {
  const { store, runner, send, cfg } = fixture(t, '@bot 帮我查查手帐，只回四个字。', 150);
  cfg.api.maxRounds = 3;
  cfg.api.maxRunTokens = 100000;
  setRuntimeConfig(cfg);
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    requests.push(JSON.parse(init.body).messages);
    if (requests.length <= 2) return lookup((requests.length - 1) * 3);
    return reply();
  });
  await runner.wake(key);
  assert.equal(requests.length, 3);
  const [initial, next, last] = requests;
  assert.match(initial.at(-1).content, /本轮回复：.*四个字/);
  assert.equal(next.at(-1).role, 'user');
  assert.match(next.at(-1).content, /本轮查证.*\n本轮回复：.*四个字/);
  assert.doesNotMatch(next.at(-1).content, /历史片段/);
  const pages = last.filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
  assert.deepEqual(pages.map(p => p.count), [3, 3]);
  assert.equal(new Set(pages.flatMap(p => p.messages.map(m => m.messageId))).size, 6);
  assert.match(last.at(-1).content, /轮次即将用尽.*\n本轮回复：.*四个字/);
  assert.doesNotMatch(last.at(-1).content, /重试|本轮查证/);
  assert.equal(send.mock.callCount(), 0);
  assert.equal(store.unreadCount(key), 0);
});

for (const [intent, initial, update, sender, expected] of [
  ['补充', '@bot 记得我的相册吗', '只回名字。', '42', /本轮回复：.*名字/],
  ['改口', '@bot 只回名字。', '算了，展开讲讲理由。', '42', /按现在的意思/],
  ['插话', '@bot 记得我的相册吗', '只回名字。', '43', /只回名字/]
]) {
  test('短答要求随未读输入更新，不强加给其他人或越过领取边界：' + intent, async t => {
    const { runner, store, send } = fixture(t, initial, 150);
    const requests = [];
    t.mock.method(globalThis, 'fetch', async (_, init) => {
      requests.push({ messages: JSON.parse(init.body).messages, state: store.findByMid(key, 2)?.state });
      if (requests.length === 1) {
        add(store, 2, update, sender);
        return lookup();
      }
      return reply();
    });
    await runner.wake(key);
    assert.equal(requests.length, 2);
    assert.equal(requests[1].state, 'pending');
    const after = requests[1].messages.slice(requests[0].messages.length);
    assert.equal(after.filter(m => m.role === 'user').length, 1);
    assert.equal(JSON.parse(after.find(m => m.role === 'tool').content).count, 3);
    assert.match(after.at(-1).content, expected);
    assert.doesNotMatch(after.at(-1).content, /本轮查证/);
    if (intent !== '补充') assert.doesNotMatch(after.at(-1).content, /本轮回复：/);
    assert.equal(store.findByMid(key, 2).state, 'acked');
    assert.equal(send.mock.callCount(), 0);
  });
}
