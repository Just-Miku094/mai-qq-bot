import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-poke-direction-'));
process.env.QQ_AGENT_DATA_DIR = root;
const { DEFAULT_CONFIG, setRuntimeConfig } = await import('../src/core/config.js');
const { pokeId, pokeDirection, pokeText } = await import('../src/core/poke.js');
const { isDirectedAtBot, mentionsOrPokesBot } = await import('../src/core/directed-at-bot.js');
const { buildDecisionSnapshot } = await import('../src/core/decision-explanation.js');
const { predictTier } = await import('../src/core/turn-decision.js');
const { buildTriggerBlock, buildPastState, resolveContextTier } = await import('../src/llm/prompt.js');
const { historyToolDefs } = await import('../src/tools/tool-history.js');
const { shouldInterjectBeforeSend, absorbMidRunInbox } = await import('../src/llm/midrun-inbox.js');
after(() => fs.rmSync(root, { recursive: true, force: true }));
const cfg = structuredClone(DEFAULT_CONFIG);
cfg.conversation.pokeReplyEnabled = true;
cfg.onebot.selfId = '';
setRuntimeConfig(cfg);

const chatKey = 'private:3', selfId = '9';
const entry = (targetUserId, extra = {}) => ({
  id: 51, eventKind: 'poke', ts: Date.now(), chatKey, senderId: '3', senderName: '同名',
  targetUserId, text: '[拍一拍] 旧通知 @同名 关键词 戳了你一下', ...extra
});
const ctx = { chatKey, selfId, kind: 'private', session: {}, persona: { botName: '同名' } };
const noise = [entry(3), entry('4'), entry(''), entry('9', { self: true }), entry('9', { senderId: '9' })];

test('方向由稳定身份决定，空值、零和昵称不能代替账号', () => {
  for (const value of ['', '0', 0, undefined, null, false, '9x', '09', -1, [], {}, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(pokeId(value), '');
    assert.equal(pokeDirection(entry(value), selfId), 'unknown');
    assert.equal(pokeDirection(entry(9), value), 'unknown');
  }
  assert.equal(pokeDirection(entry(9), '9'), 'bot');
  assert.deepEqual(noise.map(e => pokeDirection(e, selfId)), ['self', 'other', 'unknown', 'outgoing', 'outgoing']);
  assert.equal(pokeDirection(entry(9, { senderId: '' }), '9'), 'unknown');
  assert.equal(pokeDirection(entry(9, { eventKind: 'message' }), '9'), 'unknown');
  assert.match(pokeText(entry('3', { self: true }), selfId), /戳了这位聊天对象/);
});

test('旁观通知不靠同名、关键词、假引用、私聊、重试或概率触发，也不触发强制补救', () => {
  for (const kind of ['private', 'group']) for (const item of noise) {
    const key = kind + ':3';
    const row = { ...item, chatKey: key, mentionsSelf: true, reply: { senderId: selfId }, attempts: 1 };
    const opts = { ...ctx, kind, triggerEntries: [row], botName: '同名', cfg: { randomPercent: 100, keywords: ['关键词'] }, roll: 0 };
    assert.equal(resolveContextTier(opts).shouldRespond, false);
    assert.equal(predictTier({ onebot: { selfId } }, key, { entries: [row], roll: 0 }).shouldRespond, false);
    assert.equal(mentionsOrPokesBot(row, selfId), false);
    assert.equal(isDirectedAtBot(opts), false);
    const { hits } = buildDecisionSnapshot({ chatKey: key, selfId, pendingEntries: [row] });
    assert.equal(hits.atMe || hits.pokeMe || hits.replyToMe, false);
  }
});

test('真实拍到机器人仍直达，掺在消息里的模仿字样不会成为协议通知', () => {
  const actual = entry(9);
  const words = entry(9, { eventKind: 'message', text: '[拍一拍] 戳了你一下' });
  const opts = { ...ctx, kind: 'group', cfg: { randomPercent: 0 }, roll: 99 };
  assert.equal(resolveContextTier({ ...opts, triggerEntries: [...noise, actual] }).reason, '被拍一拍');
  assert.equal(mentionsOrPokesBot(actual, selfId), true);
  assert.equal(buildDecisionSnapshot({ selfId, pendingEntries: [actual] }).hits.pokeMe, true);
  assert.equal(isDirectedAtBot({ ...opts, triggerEntries: [words] }), false);
  assert.equal(isDirectedAtBot({ ...ctx, triggerEntries: [noise[0], words] }), true);
  assert.match(buildTriggerBlock([words], ctx), /聊天文字，非系统事件/);
  assert.equal(resolveContextTier({ ...opts, triggerEntries: [words] }).shouldRespond, false);
});

test('历史、翻页和触发块使用同一方向，不把旧文案或昵称当方向，也不改原记录', async () => {
  const rows = [entry('9'), ...noise].map((m, i) => ({ ...m, id: i + 1 }));
  const copy = structuredClone(rows);
  const store = { recent: () => rows };
  const past = buildPastState(store, chatKey, { selfId });
  const tool = historyToolDefs().find(t => t.name === 'get_recent_messages');
  const history = await tool.execute({ ...ctx, store }, {});
  const expected = rows.map(e => pokeText(e, selfId));
  assert.deepEqual(past.messages.map(m => m.text), expected);
  for (const text of [past.text, history.content, buildTriggerBlock(rows, ctx)]) {
    for (const label of expected) assert.ok(text.includes(label), label);
    assert.doesNotMatch(text, /旧通知/);
  }
  assert.deepEqual(rows, copy);
});

test('生成期间的旁观动作不打断发送，后续真正拍到机器人的通知能精确认领', async () => {
  const rows = noise.map((m, i) => ({ ...m, id: 51 + i }));
  const claims = [];
  const store = {
    peekUnread: () => rows,
    markRead: () => {},
    absorbPendingIntoLease(key, lease, claim) {
      claims.push([key, lease, claim.fromId, claim.limit]);
      return claim.expectedMessages;
    }
  };
  const deps = { ...ctx, cfg, leaseId: 'turn', store, nextIncomingId: 50, canSeeImages: false };
  assert.equal(shouldInterjectBeforeSend(deps).interject, false);
  assert.deepEqual((await absorbMidRunInbox(deps)).absorbed, []);
  assert.deepEqual(claims, []);
  rows.push(entry(9, { id: 56 }));
  assert.deepEqual(shouldInterjectBeforeSend(deps), { interject: true, count: 1 });
  const turn = await absorbMidRunInbox(deps);
  assert.deepEqual(turn.absorbed.map(m => m.id), [56]);
  assert.deepEqual(claims, [[chatKey, 'turn', 56, 1]]);
  assert.match(turn.summaryText, /戳了你（机器人）/);
  assert.doesNotMatch(turn.summaryText, /旧通知/);
});
