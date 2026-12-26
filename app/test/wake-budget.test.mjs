import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const root = mkdtempSync(join(tmpdir(), 'wake-budget-'));
process.env.QQ_AGENT_DATA_DIR = root;
after(() => rmSync(root, { recursive: true, force: true }));

const { DEFAULT_CONFIG, setRuntimeConfig } = await import('../src/core/config.js');
const { Orchestrator } = await import('../src/core/orchestrator.js');
const { ChatStore } = await import('../src/core/store.js');
const { budgetHardBlock, budgetWouldDrop, predictTier, unreadScanLimit } = await import('../src/core/turn-decision.js');
const { wakeBudget, matchBudgetBatch } = await import('../src/core/wake-budget.js');
const { prepareWakeInput } = await import('../src/core/wake-input.js');
const key = 'group:1';

function fixture(t, { batchLimit = 100, batchMaxChars = 32000, blocklist = {} } = {}) {
  t.mock.method(globalThis, 'fetch', async () => assert.fail('unexpected network request'));
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.runtime.mode = 'active';
  cfg.runtime.paused = false;
  cfg.api.model = 'mock';
  cfg.api.budget = { enabled: true, dailyYuan: 1, onExceed: 'degrade', notify: false };
  cfg.allow.groups = ['1', '2'];
  cfg.store = { ...cfg.store, batchLimit, batchMaxChars, randomPercent: 0, keywords: [] };
  cfg.conversation.mode = 'legacy';
  cfg.blocklist = blocklist;
  setRuntimeConfig(cfg);
  const store = new ChatStore(0, { dataDir: mkdtempSync(join(root, 'store-')) });
  const sessions = { todayUsage: () => ({ estimatedYuan: 2 }) };
  const runner = new Orchestrator({ store, sessions, onebot: { selfId: '9' } });
  t.after(async () => { await runner.abortAll(); store.close(); });
  let mid = 0;
  const add = (extra, chatKey = key) => store.appendIncoming(chatKey, {
    mid: ++mid, senderId: '2', senderName: 'test', text: 'x', ...extra
  });
  // 实际领取并核对 SQLite 中的未读，截止在模型执行前。
  const claim = store.claimUnread.bind(store);
  const claims = [];
  store.claimUnread = (chatKey, options) => {
    const lease = claim(chatKey, options);
    assert.ok(lease);
    claims.push(lease.messages);
    store.ackLease(lease.id);
    return null;
  };
  return { cfg, store, runner, add, claims, claim };
}

test('降级预检不放行已屏蔽的旧 @，也不改未读', (t) => {
  const { runner, store, add } = fixture(t, { blocklist: { '1': ['4'] } });
  add({ senderId: '4', mentionsSelf: true });
  add({ mentionsSelf: true }, 'group:2');
  assert.equal(budgetWouldDrop(runner, key), true);
  assert.equal(budgetWouldDrop(runner, 'group:2'), false);
  const scheduled = t.mock.method(runner, 'scheduleWake', () => {});
  runner.drainBacklogAfterResume();
  assert.deepEqual(scheduled.mock.calls.map((call) => call.arguments[0]), ['group:2']);
  assert.equal(store.unreadCount(key), 1);
});

test('降级时窗口中有 @ 但前文耗尽字符数，从 @ 开始领取', async (t) => {
  const { runner, store, add, claims } = fixture(t, { batchMaxChars: 2000 });
  add({ text: 'x'.repeat(2000) });
  add({ mentionsSelf: true });
  assert.equal(budgetWouldDrop(runner, key), false);
  await runner.wake(key);
  assert.equal(claims.length, 1);
  assert.deepEqual(claims[0].map((entry) => entry.mentionsSelf), [true]);
  assert.equal(store.unreadCount(key), 1);
  assert.equal(store.peekUnread(key)[0].mentionsSelf, false);
});

test('预算豁免只给手动操作，私聊和主动发言只在停止策略下受限', (t) => {
  const { cfg, runner } = fixture(t);
  const decision = (chat, options) => {
    const { blocked, directOnly } = wakeBudget(runner, chat, options);
    return blocked ? 'block' : directOnly ? 'direct' : 'allow';
  };
  for (const mode of ['degrade', 'block']) {
    cfg.api.budget.onExceed = mode;
    setRuntimeConfig(cfg);
    const hard = mode === 'block';
    assert.equal(budgetHardBlock(runner), hard);
    assert.equal(decision(key), hard ? 'block' : 'direct');
    assert.equal(decision(key, { manual: true }), 'allow');
    assert.equal(decision(key, { manual: true, paced: true }), hard ? 'block' : 'direct');
    assert.equal(decision(key, { proactive: true }), hard ? 'block' : 'allow');
    assert.equal(decision('private:1'), hard ? 'block' : 'allow');
    assert.equal(budgetWouldDrop(runner, 'private:1'), hard);
  }
  runner.sessions.todayUsage = () => ({ estimatedYuan: 0 });
  assert.equal(decision(key), 'allow');
  assert.equal(budgetWouldDrop(runner, key), false);
});

test('第 101 条 @ 越过条数上限，预检、档位与实际领取对齐', async (t) => {
  const { runner, store, add, claims } = fixture(t, { batchLimit: 300 });
  for (let i = 0; i < 100; i++) add({});
  const mention = add({ mentionsSelf: true });
  assert.equal(unreadScanLimit(), 100);
  assert.equal(budgetWouldDrop(runner, key), false);
  const match = matchBudgetBatch(runner, key, store.peekUnread(key, unreadScanLimit()));
  assert.equal(match.fromId, mention.id);
  assert.equal(predictTier(runner, key, { entries: match.entries, roll: 99 }).tier, 1);
  await runner.wake(key);
  assert.equal(claims.length, 1);
  assert.deepEqual(claims[0].map((m) => m.id), [mention.id]);
  assert.equal(store.unreadCount(key), 100);
});

test('字符数恰好够时保留前文，裁剪不能切断 emoji 或把后面的引用挤出批次', async (t) => {
  // 首条 1999 + 100，第二条 1 + 100，恰好 2200。
  const { runner, add, claims } = fixture(t, { batchMaxChars: 2200 });
  add({ text: 'x'.repeat(1999) + '💬' });
  add({ reply: { senderId: '9' } });
  add({ text: 'later' });
  assert.equal(budgetWouldDrop(runner, key), false);
  await runner.wake(key);
  assert.equal(claims.length, 1);
  assert.equal(claims[0].length, 2);
  assert.equal(claims[0][0].text, 'x'.repeat(1999) + ' [truncated; use get_message_detail]');
  assert.equal(claims[0][1].reply.senderId, '9');
});

test('降级时仅允许启用的拍一拍，禁止把已移除的目标转给下一条消息', (t) => {
  const { runner, store, add, cfg } = fixture(t, { batchLimit: 1 });
  add({});
  const poke = add({ eventKind: 'poke', targetUserId: '9' });
  add({});
  cfg.conversation.pokeReplyEnabled = false;
  setRuntimeConfig(cfg);
  assert.equal(budgetWouldDrop(runner, key), true);
  cfg.conversation.pokeReplyEnabled = true;
  setRuntimeConfig(cfg);
  assert.equal(budgetWouldDrop(runner, key), false);
  const pending = store.peekUnread(key, 1);
  assert.equal(matchBudgetBatch(runner, key, pending).fromId, poke.id);
  store.markRead(key, [poke.id]);
  store.findPending = () => poke;
  assert.equal(matchBudgetBatch(runner, key, pending), null);
});

test('超限的群聊只有人工操作能直接领取普通消息，节奏唤醒保留未读', async (t) => {
  const { runner, store, add, claims, cfg } = fixture(t);
  for (const onExceed of ['block', 'degrade']) {
    cfg.api.budget.onExceed = onExceed;
    setRuntimeConfig(cfg);
    const message = add({});
    await runner.wake(key, { manual: true, paced: true });
    assert.equal(store.unreadCount(key), 1);
    assert.deepEqual(runner.requestManualWake(key), { ok: true, mode: 'unread' });
    await Promise.all(runner.runTasks);
    assert.equal(store.unreadCount(key), 0);
    assert.equal(claims.at(-1)[0].id, message.id);
  }
  assert.equal(claims.length, 2);
});

test('预判后旧重试刚变为可领，批次漂移时不创建租约或更改尝试次数', (t) => {
  const { store, add, claim, runner } = fixture(t, { batchLimit: 1 });
  const previous = add({});
  const setReady = store.db.prepare('UPDATE messages SET available_at=? WHERE id=?');
  setReady.run(Date.now() + 60000, previous.id);
  const mention = add({ mentionsSelf: true });
  const expectedIds = store.peekUnread(key, 1).map((entry) => entry.id);
  assert.deepEqual(expectedIds, [mention.id]);
  store.claimUnread = (chatKey, options) => {
    setReady.run(0, previous.id);
    return claim(chatKey, options);
  };
  const input = prepareWakeInput(runner, key, wakeBudget(runner, key));
  assert.equal(input.lease, null);
  assert.equal(claim(key, { limit: 2, expectedIds: [mention.id, previous.id] }), null);
  assert.equal(claim(key, { limit: 2, expectedIds: [previous.id] }), null);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM runs').get().n, 0);
  assert.deepEqual(store.peekUnread(key, 2).map((m) => m.attempts), [0, 0]);
  const lease = claim(key, { fromId: mention.id, expectedIds });
  assert.deepEqual(lease.messages.map((m) => m.id), expectedIds);
  store.ackLease(lease.id);
  assert.equal(claim(key).messages[0].id, previous.id);
});
