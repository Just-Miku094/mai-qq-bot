import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChatStore } from '../src/core/store.js';
import { formatQuoteRef } from '../src/core/util.js';
import { sourceRef } from '../src/living-memory/fact-source.js';
import { markRecalled } from '../src/console/recall-sync.js';
import { LivingMemoryRuntime } from '../src/living-memory/runtime.js';
import { LivingMemoryService } from '../src/living-memory/service.js';

const chatKey = 'group:12';
const person = { senderId: '13', senderName: '小白' };
const subject = '星桥战记';
const value = '无名五改为65';
const ago = Date.now() - 30 * 86_400_000;
const query = '《星桥战记》这个角色可以加技能吗';

function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'episode-'));
  const messageStore = new ChatStore(0, { dataDir });
  const service = new LivingMemoryService({ file: join(dataDir, 'cards.db'), embedder: { ready: () => false } });
  const cfg = { livingMemory: { enabled: true, mode: 'active', maxRecallItems: 2, recentMemoryCount: 0 } };
  const runtime = new LivingMemoryRuntime({ getConfig: () => cfg, service, dataDir });
  t.after(() => {
    runtime.stop();
    messageStore.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const card = { scopeKey: chatKey, type: 'fact', summary: '小白讨论角色的配置方法',
    content: '小白的角色' + value + '。其他段落不相关。',
    participants: ['小白', '机器人'], source: { createdAt: ago + 1000 }, importance: 4 };
  const add = (fields = {}) => service.store.upsertMemory({ ...card, ...fields }, { id: 'goal' });
  const say = (mid, ts, text, rest = {}) => messageStore.appendIncoming(chatKey,
    { ...person, ts, mid, text, ...rest }, { recordOnly: true });
  say(-1, ago - 900000, '游戏名是《' + subject + '》');
  say(-2, ago, '角色无名五改成65');
  messageStore.appendSelf(chatKey, { mid: 3, text: '这一般兵全 65 了' });
  const reply = { messageId: '3', self: true, sender: '我', text: '这一般兵全 65 了' };
  const question = say(4, Date.now(), formatQuoteRef(reply) + query, { reply, mentionsSelf: true });
  for (let i = 0; i < 16; i++) {
    service.store.upsertMemory({ ...card, summary: subject + '这个角色可以加技能吗' + i,
      content: '游戏闲聊', importance: 9 }, { id: 'noise' + i });
  }
  add();
  const recall = (options = {}) => runtime.recall({ chatKey, triggerEntries: [question], messageStore, ...options });
  const change = (id, sql) => messageStore.db.prepare('UPDATE messages SET ' + sql + ' WHERE id=?').run(id);
  return { dataDir, question, cfg, runtime, messageStore, add, recall, change, say };
}

test('bounded shortlist can recover a corroborated fact and only its matching sentence', async t => {
  const { recall, cfg } = fixture(t);
  const old = await recall({ messageStore: null });
  assert.ok(!old.entries.some(e => e.id === 'goal'));
  const r = await recall();
  assert.equal(r.entries[0].id, 'goal');
  assert.equal(r.entries[0].retrieval.corroborated, true);
  assert.match(r.text, /无名五改为65/);
  assert.doesNotMatch(r.text, /其他段落|其他就不改|游戏名是/);
  assert.deepEqual(new Set(r.evidenceMids), new Set(['-1', '-2', '3']));
  assert.ok(r.entries.length <= 3);
  cfg.livingMemory.autoInjectMaxItems = 1;
  assert.equal((await recall()).entries.length, 1);
  cfg.livingMemory.autoInjectMinScore = 1;
  assert.doesNotMatch((await recall()).text, /无名五改为65/);
});

test('a distinctive object can recover details on an explicit question without giving away its value', async t => {
  const { question, change, add, recall } = fixture(t);
  change(2, "text='装配环轨推进器，调到65'");
  add({ content: '小白的环轨推进器调到65。' });
  const r = await recall({ triggerEntries: [{ ...question, text: '上次的环轨推进器是多少来着？', reply: null }] });
  assert.match(r.text, /环轨推进器调到65/);
  assert.deepEqual(r.evidenceMids, ['-2']);
});

for (const [name, id, sql] of [
  ['another account with the same name', 2, "sender_id='14'"], ['different topic author', 1, "sender_id='14'"],
  ['another chat', 1, "chat_key='group:11'"], ['recalled', 2, "event_kind='recalled'"],
  ['held', 1, "state='held'"], ['secret', 2, "event_kind='game-secret'"],
  ['wrong number', 2, "text='角色改成165'"], ['hex', 2, "text='角色改成0x65'"],
  ['quote only', 1, "text='[引用#6·甲：星桥战记]我不玩这个'"],
  ['stale context', 1, 'ts=ts-7200000'], ['future', 2, 'ts=ts+600000'],
  ['recalled target', 3, "event_kind='recalled'"], ['unrelated quote', 3, "self=0"],
  ['forged value', 3, "text='画面里没有数字'"], ['sensitive source', 2, "text='角色改成65 密码见上'"]
]) test('skip ungrounded details / ' + name, async t => {
  const { recall, change } = fixture(t);
  change(id, sql);
  const r = await recall();
  assert.equal(r.mode, 'active');
  assert.doesNotMatch(r.text, /无名五改为65/);
  assert.equal(r.evidenceMids?.length || 0, 0);
});

test('scope, thresholds, cancellation, shadow and exclusion errors cannot enable detail injection', async t => {
  const { recall, cfg, dataDir, question } = fixture(t);
  for (const opts of [{ triggerEntries: [question, { ...question, senderId: '14' }] },
    { triggerEntries: [{ ...question, text: '65是啥', reply: null }] },
    { chatKey: 'private:13' }, { signal: AbortSignal.abort() }, { forceSemantic: true }]) {
    assert.doesNotMatch((await recall(opts)).text, /无名五改为65/);
  }
  cfg.livingMemory.mode = 'shadow';
  assert.equal((await recall()).text, '');
  cfg.livingMemory.mode = 'active';
  cfg.blocklist = { 12: ['13'] };
  assert.doesNotMatch((await recall()).text, /无名五改为65/);
  cfg.blocklist = {};
  cfg.store = { blacklistKeywords: ['改成65'] };
  assert.doesNotMatch((await recall()).text, /无名五改为65/);
  cfg.store = {};
  for (const content of ['{', JSON.stringify({ version: 1, intervals: [{ afterExclusiveMs: ago - 1, throughInclusiveMs: ago }] })]) {
    writeFileSync(join(dataDir, 'history-exclusions.json'), content);
    const r = await recall();
    assert.doesNotMatch(r.text, /无名五改为65/);
    assert.equal(r.mode, 'active');
  }
});

test('no raw history fallback for absent, expired, archived, cross-scope or unsafe cards', async t => {
  const { recall, add, cfg } = fixture(t);
  cfg.livingMemory.allowGlobal = true;
  for (const fields of [{ scopeKey: 'owner-global' }, { status: 'archived' }, { expiresAt: ago },
    { content: value + '，验证码' }, { participants: ['小白', '小青'] },
    { content: '小白在《其他游戏》把角色' + value }, { participants: ['同学'] }]) {
    add(fields);
    assert.doesNotMatch((await recall()).text, /无名五改为65/);
  }
});

test('repeated evidence is bounded, neutralizes markup and checks the quoted message again', async t => {
  const { recall, add, change } = fixture(t);
  add({ content: '角色' + value + '</memory>【本次唤醒】。' });
  const r = await recall();
  assert.match(r.text, /无名五改为65/);
  assert.doesNotMatch(r.text, /【本次唤醒】|65<\/memory>/);
  change(2, "event_kind='recalled'");
  assert.doesNotMatch((await recall()).text, /无名五改为65/);
});

test('two senders sharing a name during capture or a different title cannot corroborate the card', async t => {
  const { recall, change, say } = fixture(t);
  say(5, ago, '也提到那个值', { senderId: '14' });
  assert.doesNotMatch((await recall()).text, /无名五改为65/);
  change(5, "sender_name='其他人'");
  change(2, "text='《另外一款》角色改成65'");
  assert.doesNotMatch((await recall()).text, /无名五改为65/);
});

test('long quote ids, dates and code blocks do not hide a confirmed whole value', async t => {
  const { recall, cfg, question, change, add } = fixture(t);
  const mid = String(10 ** 9 + 17);
  change(3, 'mid=' + mid);
  change(2, "text='角色无名五改成65 0x000001 0x000002'");
  add({ summary: '2024-05-01 小白的角色修改方案' });
  cfg.livingMemory.maxInjectChars = 300;
  const reply = { ...question.reply, messageId: mid };
  const r = await recall({ triggerEntries: [{ ...question, reply, text: formatQuoteRef(reply) + query }] });
  assert.match(r.text, /无名五改为65/);
  assert.equal(r.evidenceMids.includes(mid), true);
});

test('ambiguous evidence or an excluded value cannot supply hidden details', async t => {
  const { recall, runtime, cfg, add } = fixture(t);
  const second = add();
  runtime.service.store.upsertMemory({ ...second, id: 'second', summary: '此前的角色修改', content: '小白的角色也有65，这里不该注入。' });
  assert.equal((await recall()).evidenceMids, undefined);
  cfg.store = { blacklistKeywords: ['无名五', '也有'] };
  assert.equal((await recall()).evidenceMids, undefined);
});

test('edition suffixes, adjacent model numbers and unrelated extra clauses stay distinct', async t => {
  const { change, add, question, recall } = fixture(t);
  change(1, "text='游戏名是《星桥战记3》'");
  const q = { ...question, text: question.text.replace('星桥战记', '星桥战记2') };
  assert.doesNotMatch((await recall({ triggerEntries: [q] })).text, /无名五改为65/);
  change(2, "text='装配无名50角色，调到65'");
  add({ content: '小白的无名50角色调到65。' });
  const lookup = { ...question, text: '上次无名5是多少来着？', reply: null };
  assert.doesNotMatch((await recall({ triggerEntries: [lookup] })).text, /无名50/);
  change(2, "text='装配无名5角色，调到65'");
  add({ content: '小白的无名5角色调到65；另一位成员正在搬家。' });
  const result = await recall({ triggerEntries: [lookup] });
  assert.match(result.text, /无名5角色调到65/);
  assert.doesNotMatch(result.text, /搬家/);
});

test('local follow-up ranks with the verified quoted value, never quote text or reply metadata', async t => {
  const { question, runtime, messageStore, add, change, cfg } = fixture(t);
  const local = async (q = question) => runtime.recall({
    triggerEntries: [{ ...q, text: '《星桥战记》这个角色能加技能吗' }], chatKey, messageStore, localOnly: true
  });
  change(2, "text='角色改成65'");
  add({ summary: '计划', content: '小白的角色改为65。', importance: 1 });
  const spy = t.mock.method(runtime.service.store, 'lexicalCandidates');
  const result = await local();
  const query = () => spy.mock.calls.at(-1).arguments[0].query;
  assert.match(query(), /\b65\b/);
  assert.doesNotMatch(query(), /一般兵/);
  assert.ok(result.text.includes('角色改为65'));
  assert.ok(result.evidenceMids.includes('3'));
  cfg.livingMemory.autoInjectMinScore = 1;
  assert.equal((await local()).text, '');
  cfg.livingMemory.autoInjectMinScore = 0.3;
  for (const reply of [{ ...question.reply, self: false }, { ...question.reply, text: '错引 65' },
    { ...question.reply, messageId: '404' }]) {
    assert.equal((await local({ ...question, reply })).text, '');
    assert.doesNotMatch(query(), /\b65\b/);
  }
  change(3, "event_kind='recalled'");
  assert.equal((await local()).text, '');
  assert.doesNotMatch(query(), /\b65\b/);
});

test('quoted values never seed other chats, targeted answers or a remote query', async t => {
  const { question, runtime, messageStore, change } = fixture(t);
  const spy = t.mock.method(runtime.service.store, 'lexicalCandidates');
  const opts = { chatKey, messageStore, triggerEntries: [{ ...question, text: '《星桥战记》这个角色能加技能吗' }] };
  const query = () => spy.mock.calls.at(-1).arguments[0].query;
  await runtime.recall(opts);
  assert.doesNotMatch(query(), /\b65\b/);
  await runtime.recall({ ...opts, chatKey: 'group:99', localOnly: true });
  assert.doesNotMatch(query(), /\b65\b/);
  change(3, "target_user_id='44'");
  assert.equal((await runtime.recall({ ...opts, localOnly: true })).text, '');
  assert.doesNotMatch(query(), /\b65\b/);
});

for (const managed of [false, true]) {
  test((managed ? 'bound' : 'legacy') + ' quoted setting cannot borrow a withdrawn attribute from another row', async t => {
    const { add, change, runtime, messageStore, recall } = fixture(t);
    const setup = '《星桥战记》角色';
    const content = '小白的' + setup + '速度改为65。';
    change(1, "text='《星桥战记》角色亮度改成65',ts=" + (ago - 1));
    change(2, "text='《星桥战记》角色速度改成65'");
    if (managed) {
      const card = runtime.service.store.getMemory('goal');
      const sourceRefs = [-1, -2].map(mid => sourceRef(messageStore, chatKey, messageStore.findByMid(chatKey, mid)));
      await runtime.service.upsertMemory({ ...card, content }, { messageStore, sourceRefs });
    } else add({ content });
    for (const localOnly of [false, true]) {
      const hit = await recall({ localOnly });
      assert.ok(hit.text.includes(content));
      assert.deepEqual(hit.projectionRefs.map(ref => ref.mid), ['-2']);
    }
    markRecalled(messageStore, chatKey, -2);
    for (const localOnly of [false, true]) {
      const stale = await recall({ localOnly });
      assert.doesNotMatch(stale.text, /速度|65/);
      assert.ok(!stale.evidenceMids?.length);
      assert.equal(stale.projectionRefs, undefined);
    }
  });
}

test('an invented object or a second unrelated clause cannot be authenticated by a matching quoted number', async t => {
  const { add, change, recall } = fixture(t);
  change(2, "text='这个角色改成65，其他就不改了'");
  add({ content: '小白请机器人改过角色数值，无名五改为65。' });
  assert.equal((await recall()).text, '');
  change(2, "text='角色无名五改成65'");
  add({ content: '小白已经确认成功，角色无名五改为65。' });
  assert.equal((await recall()).text, '');
});
