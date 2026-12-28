import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChatStore } from '../src/core/store.js';
import { LivingMemoryRuntime } from '../src/living-memory/runtime.js';
import { LivingMemoryService } from '../src/living-memory/service.js';
import { recentContextFor } from '../src/living-memory/util.js';

const chatKey = 'group:12';
const user = { senderName: '阿白', senderId: '13' };
const ago = Date.now() - 3 * 3600000;
const fact = { scopeKey: chatKey, type: 'fact', participants: ['阿白', '机器人'], summary: '阿白的装配记录',
  content: '阿白讨论了自己的装配方案。', keyFacts: ['环轨推进器调到65。'], source: { createdAt: ago + 1000 } };

function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'focus-'));
  const messageStore = new ChatStore(0, { dataDir });
  const service = new LivingMemoryService({ file: join(dataDir, 'cards.db'), embedder: { ready: () => false } });
  const { store } = service;
  const cfg = { livingMemory: { enabled: true, mode: 'active', allowGlobal: true, recentMemoryCount: 2 } };
  const runtime = new LivingMemoryRuntime({ getConfig: () => cfg, service, dataDir });
  t.after(() => {
    runtime.stop();
    messageStore.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const say = (mid, ts, text, props) => messageStore.appendIncoming(chatKey,
    { ...user, mid, ts, text, ...props }, { recordOnly: true });
  say(-1, ago, '在研究装配方案。' + fact.summary);
  const q = say(2, Date.now(), '还记得我上次提到的环轨推进器吗？', { mentionsSelf: true });
  const add = (data = {}, id = 'target') => store.upsertMemory({ ...fact, ...data }, { id });
  const recall = (text = q.text, opts = {}) =>
    runtime.recall({ chatKey, triggerEntries: [{ ...q, text }], messageStore, ...opts });
  return { add, q, say, cfg, recall, store, service, dataDir, messageStore };
}

test('a related topic alone cannot prove the stored summary', async t => {
  const { add, recall, messageStore } = fixture(t);
  add();
  messageStore.db.exec("UPDATE messages SET text='在研究装配方案' WHERE id=1");
  assert.deepEqual((await recall()).entries, []);
});

test('one lexical window: a hidden key fact beats context noise without injecting the value', async t => {
  const { add, recall, store, messageStore } = fixture(t);
  add();
  const recentContext = [{ text: '夜航天气预报' }, { text: '观测云层高度' }, { text: '飞行资料说明' }];
  for (let i = 0; i < 20; i++) add({ summary: '夜航天气预报观测云层高度飞行资料说明' + i, importance: 10, keyFacts: [] }, 'other' + i);
  const writes = () => [store, messageStore].map(s => s.db.prepare('SELECT total_changes() AS n').get().n);
  const before = writes();
  const spy = t.mock.method(store, 'lexicalCandidates');
  const result = await recall(undefined, { recentContext });
  assert.deepEqual(result.entries.map(e => e.id), ['target']);
  assert.match(result.text, /阿白的装配记录/);
  assert.doesNotMatch(result.text, /夜航|调到65/);
  assert.equal(result.evidenceMids, undefined);
  assert.equal(spy.mock.callCount(), 1);
  assert.deepEqual(writes(), before);
});

test('keep a complete short entity within a long sentence, but discard a context-only miss', async t => {
  const { add, recall } = fixture(t);
  add({ entities: ['松风谷'], content: '松风谷有一条环线' });
  const result = await recall('经过这么些弯弯绕绕总算来到松风谷准备休整再去买点吃喝的东西');
  assert.equal(result.entries[0].id, 'target');
  assert.equal((await recall('还记得我之前说的雾雪抛光轮吗？', { recentContext: [{ text: '松风谷' }] })).text, '');
});

test('personal queries reject a shared name, missing origin or other participants', async t => {
  const { q, say, add, recall, messageStore } = fixture(t);
  add({ participants: ['阿白', '阿绿'] }, 'pair');
  add({ participants: ['阿绿', '机器人'] }, 'other');
  add({ scopeKey: 'owner-global' }, 'global');
  add({ scopeKey: 'group:34' }, 'elsewhere');
  add();
  assert.deepEqual((await recall()).entries.map(e => e.id), ['target']);
  assert.equal((await recall(undefined, { messageStore: null })).text, '');
  say(-3, ago, '装配', { senderId: '14' });
  assert.equal((await recall()).text, '');
  messageStore.db.exec("UPDATE messages SET state='held' WHERE sender_id='14'");
  for (const ask of ['我聊过的环轨推进器', '我当时用的环轨推进器', '我问过环轨推进器']) {
    assert.equal((await recall(ask)).text, '');
  }
  messageStore.db.exec('DELETE FROM messages WHERE id<>' + q.id);
  assert.equal((await recall()).text, '');
});

test('self continuation remains local across an interruption without adding identifiers', async t => {
  const { q, add, cfg, recall } = fixture(t);
  add();
  const prior = { ...q, read: true, id: q.id - 1, ts: q.ts - 3000 };
  const next = '那我上次说的那个呢？';
  const context = (changes = {}) => recentContextFor({ recent: () => [{ ...prior, ...changes },
    { ...prior, id: q.id - 2, senderId: '77', text: '无关话题' }, q] }, chatKey, [q]);
  const recentContext = context();
  assert.deepEqual(Object.keys(recentContext[0]).sort(), ['sameSpeaker', 'text', 'ts']);
  const r = await recall(next, { recentContext });
  assert.equal(r.entries[0].id, 'target');
  assert.doesNotMatch(r.audit.query, /sameSpeaker|senderId|阿白/);
  for (const change of [{ senderId: '14' }, { senderName: '小蓝' }, { chatKey: 'group:34' },
    { ts: q.ts - 90001 }, { ts: q.ts + 1 }, { reply: {} }, { eventKind: 'recalled' },
    { self: true }, { read: false }, { revoked: true }, { text: '环轨推进器 密码' }]) {
    assert.equal((await recall(next, { recentContext: context(change) })).text, '');
  }
  cfg.livingMemory.autoInjectRecentContext = false;
  assert.equal((await recall(next, { recentContext })).text, '');
});

test('exact whole number needs a shared clause and cannot become evidence by ranking', async t => {
  const { add, recall } = fixture(t);
  for (const [id, text] of ['环轨推进器调到165', '环轨推进器。飞行高度65', '环轨推进器调到65.5',
    '环轨推进器不是65', '环轨推进器要65还是67', '环轨推进器编号X65', '环轨推进器从65年起'].entries()) {
    add({ keyFacts: [text] }, 'other' + id);
  }
  add();
  const r = await recall('我之前说的环轨推进器65吗？');
  assert.equal(r.entries[0].id, 'target');
  assert.equal(r.entries[0].retrieval.valueMatch, true);
  assert.equal(r.entries.filter(e => e.retrieval.valueMatch).length, 1);
  assert.equal(r.evidenceSentence, undefined);
  assert.doesNotMatch(r.text, /65/);
  assert.equal((await recall('之前65吗？')).text, '');
});

test('a later message correcting the value prevents a hidden answer even on a second fetch', async t => {
  const { q, add, messageStore, recall } = fixture(t);
  add({ keyFacts: ['阿白的环轨推进器调到65。'] });
  messageStore.db.exec("UPDATE messages SET text='环轨推进器调到65' WHERE id=1");
  const ask = () => recall('', { triggerEntries: [{ ...q, id: q.id + 10, text: '上次的环轨推进器是多少来着？' }] });
  assert.deepEqual((await ask()).evidenceMids, ['-1']);
  messageStore.appendIncoming(chatKey, { ...user, mid: -4, ts: ago + 500, text: '环轨推进器改成5' }, { recordOnly: true });
  assert.equal((await ask()).evidenceMids, undefined);
});

test('matching values remain distinct from incomplete Latin identifiers', async t => {
  const { add, recall } = fixture(t);
  add({ keyFacts: ['AcornMini 设置为65。'] }, 'long');
  add({ keyFacts: ['Acorn 设置为65。'] });
  assert.deepEqual((await recall('我说的 ACORN 65 吗？')).entries.map(e => e.id), ['target']);
});

test('changed, archived, expired and excluded cards cannot linger in a lookup', async t => {
  const { add, recall, dataDir, cfg } = fixture(t);
  add();
  assert.ok((await recall()).text);
  for (const fields of [{ keyFacts: ['更换了风扇'] }, { status: 'archived' },
    { expiresAt: ago + 3000 }, { keyFacts: ['环轨推进器 密码'] }, { tags: ['验证码'] }, { entities: ['密码'] }]) {
    add(fields);
    assert.equal((await recall()).text, '');
  }
  add();
  cfg.livingMemory.autoInjectMinScore = 1;
  assert.equal((await recall()).text, '');
  cfg.livingMemory.autoInjectMinScore = 0.3;
  writeFileSync(join(dataDir, 'history-exclusions.json'),
    JSON.stringify({ version: 1, intervals: [{ afterExclusiveMs: ago - 1, throughInclusiveMs: ago + 2000 }] }));
  assert.equal((await recall()).text, '');
});

test('a later correction at capture time vetoes an inferred value in body and key facts', async t => {
  const { add, messageStore, recall } = fixture(t);
  messageStore.db.exec("UPDATE messages SET text='环轨推进器调到65' WHERE id=1");
  const ask = () => recall('上次的环轨推进器是多少来着？');
  for (const fields of [{ content: '阿白的环轨推进器调到65。', keyFacts: [] }, {}]) {
    add(fields);
    messageStore.db.exec("UPDATE messages SET text='环轨推进器调到65' WHERE id=1");
    assert.deepEqual((await ask()).evidenceMids, ['-1']);
    for (const text of ['环轨推进器调到65或者67', '环轨推进器调到65。环轨推进器改成67',
      '环轨推进器调到65。环轨推进器改成5', '环轨推进器调到65。环轨推进器改成65.5',
      '环轨推进器到货了。今天的零件一共65']) {
      messageStore.db.prepare('UPDATE messages SET text=? WHERE id=1').run(text);
      assert.equal((await ask()).evidenceMids, undefined);
    }
  }
});

for (const [label, changes] of [
  ['different people with the same bot', { participants: ['阿青', '机器人'] }],
  ['only a partial participant overlap', { participants: ['阿青', '阿白', '机器人'] }],
  ['an anonymous author', { participants: [] }],
  ['bot only', { participants: ['机器人'] }],
  ['different value', { keyFacts: ['环轨推进器调到66。'] }],
  ['missing numeric detail', { keyFacts: [] }],
  ['a disjoint entity', { entities: ['新对象'] }]
]) test('neither exact nor approximate duplicate overwrites ' + label, async t => {
  const { service, store } = fixture(t);
  const input = { ...fact, content: '在山顶观测平台进行了多次试验并记录装配结果和点火曲线。', entities: ['原对象'] };
  const first = await service.upsertMemory(input);
  for (const summary of [input.summary, input.summary + '表']) {
    const next = await service.upsertMemory({ ...input, ...changes, summary });
    assert.notEqual(first.id, next.id);
  }
  assert.deepEqual(store.getMemory(first.id).participants, input.participants);
  assert.deepEqual(store.getMemory(first.id).keyFacts, input.keyFacts);
});

test('same person and equivalent value still update the original with bot participation optional', async t => {
  const { service } = fixture(t);
  const original = await service.upsertMemory(fact);
  const next = await service.upsertMemory({ ...fact, participants: ['阿白'], keyFacts: ['环轨推进器调到６５。'] });
  assert.equal(next.id, original.id);
});
