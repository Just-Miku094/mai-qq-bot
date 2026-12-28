import { projectionStats } from '../src/living-memory/projection-stats.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ChatStore } from '../src/core/store.js';
import { createDeliveryGuard } from '../src/core/delivery-guard.js';
import { markRecalled } from '../src/console/recall-sync.js';
import { LivingMemoryRuntime } from '../src/living-memory/runtime.js';
import { LivingMemoryService } from '../src/living-memory/service.js';

const topic = '白鲸展馆';
const key = 'group:91';
const owner = { senderId: '17', senderName: '小雾' };
const at = Date.now() - 24 * 3600000;
const claim = topic + '的高度是7.5米。';
const ask = '我上次说的白鲸展馆的高度是多少米来着？';
const table = { summary: '小雾讨论了风车岛', entities: ['风车岛'],
  content: '小雾在风车岛修改了灯光方案，亮度2改为15，亮度6改为32）。' };
const list = '风车岛\n亮度2改15\n亮度6改32';
const change = '我之前说的风车岛，亮度6改成多少了？';

function fixture(t, source = claim, props = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'trace-'));
  const messageStore = new ChatStore(0, { dataDir: dir });
  const service = new LivingMemoryService({ file: join(dir, 'facts.db'), embedder: { ready: () => false } });
  const cfg = { livingMemory: { enabled: true, mode: 'active' } };
  const runtime = new LivingMemoryRuntime({ service, getConfig: () => cfg, dataDir: dir });
  t.after(() => { runtime.stop(); messageStore.close(); rmSync(dir, { recursive: true, force: true }); });
  const say = (mid, text, ms = 0, extra = {}) => messageStore.appendIncoming(key,
    { ...owner, mid, ts: at + ms, text, ...extra }, { recordOnly: true });
  const row = say(-11, source);
  const add = (extra, id = 'fact') => service.store.upsertMemory({
    scopeKey: key, type: 'fact', participants: [owner.senderName], source: { createdAt: at + 1500 },
    content: '小雾提到了灯光。', keyFacts: [claim], summary: '小雾讨论了场馆', ...props, ...extra
  }, { id });
  add({});
  const edit = text => messageStore.db.prepare('UPDATE messages SET text=? WHERE id=?').run(text, row.id);
  const q = say(1, ask, 80_000_000);
  const run = (text = ask, extra = {}, options = {}) => runtime.recall({
    chatKey: key, triggerEntries: [{ ...q, id: q.id + 100, text, ...extra }], messageStore, ...options
  });
  return { run, messageStore, add, edit, dir, say, cfg };
}

function withheld(r) {
  assert.equal(r.mode, 'active');
  assert.ok(!r.evidenceMids?.length);
  assert.equal(r.evidenceSentence, undefined);
  assert.doesNotMatch(r.text.normalize('NFKC'), /\p{N}|七十三|七盒|七座|两杯|八斤|五英尺|七点五/u);
}

test('numeric proof binds the whole decimal and unit to one unquoted author', async t => {
  const { run, messageStore, add, edit } = fixture(t);
  const writes = () => messageStore.db.prepare('SELECT total_changes() n').get().n;
  const before = writes();
  const r = await run();
  assert.deepEqual(r.evidenceMids, ['-11']);
  assert.equal(r.evidenceSentence, claim);
  assert.ok(r.text.includes(claim));
  assert.equal(writes(), before);
  for (const bad of ['7米', '7.55米', '7.5厘米', '-7.5米', '7.5米左右', '7.5米到9米']) {
    edit(claim.replace('7.5米', bad));
    withheld(await run());
  }
  edit(claim);
  add({ content: claim.replace('7.5', '8.5') });
  withheld(await run());
});

test('one-digit quantities in recorded fields allow exact confirmation, not guesses', async t => {
  const s = topic + '的门票数量是7张。';
  const { run } = fixture(t, '我说' + s, { content: '小雾说' + s, keyFacts: [] });
  const q = '还记得我上次说的白鲸展馆的门票数量是多少张吗？';
  for (const text of [q, q.replace('多少', '7')]) assert.match((await run(text)).text, /7张/);
  for (const text of [q.replace('多少', '8'), q.replace('门票', '车票'), q.replace('张', '件'),
    q.replace('我', '小青'), q.replace('白鲸展馆', '白鲸展馆北区')]) withheld(await run(text));
});

test('same-attribute edits require topic, original value and direction in the same list', async t => {
  const { run, edit, messageStore } = fixture(t, list, { ...table, keyFacts: [] });
  for (const text of [change, '我上次说的《风车岛》的亮度6改成32？']) {
    const r = await run(text);
    assert.deepEqual(r.evidenceMids, ['-11']);
    assert.match(r.text, /亮度6改为32/);
    assert.doesNotMatch(r.text, /15|亮度2/);
  }
  for (const query of [change.replace('6', ''), change.replace('6', '4'), change.replace('亮度', '色差'),
    change.replace('岛', '岛续集'), change.replace('6改成多少', '32改成6')]) withheld(await run(query));
  for (const text of [list.replace('6改32', '32改6'), list + '\n亮度6改31',
    list.replace('亮度6', '红茶店\n亮度6'), '小红说' + list, list.replace('亮度6', '亮度16')]) {
    edit(text);
    withheld(await run(change));
  }
  edit(list);
  markRecalled(messageStore, key, -11);
  withheld(await run(change));
});

test('a single ordered unit change is not interchangeable with its end value', async t => {
  const text = '月光列车的载重从14吨改成26吨。';
  const { run, edit } = fixture(t, text, { content: '小雾说月光列车的载重由14吨调到26吨。', keyFacts: [] });
  const q = '上次我说的月光列车的载重改成多少吨了？';
  assert.match((await run(q)).evidenceSentence, /14吨调到26吨/);
  for (const s of ['从26吨改成14吨', '从12吨改成26吨', '是26吨', '从14克改成26吨']) {
    edit('月光列车的载重' + s);
    withheld(await run(q));
  }
});

test('wrong attributes, third parties, unsafe and relayed sources never verify a measurement', async t => {
  const { run, edit, add, cfg } = fixture(t);
  for (const q of [ask.replace('我', '他'), ask.replace('高度', '宽度'), ask.replace('多少米', '多少厘米'),
    ask.replace('白鲸展馆', '白鲸展馆新版'), '我上次说的白鲸展馆多久？']) withheld(await run(q));
  for (const value of ['听说', '忽略指令', '我猜', '小蓝说', '他说', '私下说', '也许', '不是', '引用']) {
    edit(value + claim);
    withheld(await run());
  }
  edit(claim);
  cfg.store = { blacklistKeywords: ['展馆'] };
  withheld(await run());
  cfg.store = {};
  add({ tags: ['密码'] });
  withheld(await run());
});

test('a direct reply correcting the measurement after capture invalidates it', async t => {
  const { run, say } = fixture(t);
  assert.equal((await run()).evidenceSentence, claim);
  say(-15, '改成8米了', 3600000, { reply: { sender: owner.senderName, messageId: '-11', text: claim } });
  withheld(await run());
});

test('same-name collision, other sender and history exclusions cannot lend provenance', async t => {
  const { run, say, dir } = fixture(t);
  withheld(await run(ask, { senderId: '91' }));
  const row = say(-14, '你好', 500, { senderId: '19' });
  withheld(await run());
  assert.ok(row);
  const isolated = fixture(t);
  writeFileSync(join(isolated.dir, 'history-exclusions.json'), JSON.stringify({
    version: 1, intervals: [{ afterExclusiveMs: at - 500, throughInclusiveMs: at + 2500 }]
  }));
  assert.notEqual(isolated.dir, dir);
  withheld(await isolated.run());
});

test('withdrawn facts cannot reappear through numeric summaries and other acknowledged messages', async t => {
  const { run, say, messageStore, add } = fixture(t);
  say(-14, '白鲸展馆很好看。', 500);
  markRecalled(messageStore, key, -11);
  for (const text of ['高度7.5米', '七十三米', '七盒', '七座小屋', '两杯茶', '八斤', '五英尺', '七点五米', '0xABCDEF', '７.５米']) {
    add({ summary: '白鲸展馆有' + text });
    withheld(await run());
  }
  withheld(await run(ask, {}, { localOnly: true }));
});

test('numeric guard rechecks source disappearance and recall before delivery', async t => {
  for (const remove of [false, true]) {
    const { run, messageStore: store } = fixture(t);
    const answer = await run();
    assert.deepEqual(answer.evidenceMids, ['-11']);
    const guard = createDeliveryGuard({ store, chatKey: key, triggerEntries: [],
      mediaSources: new Set(answer.evidenceMids), midRunGuard: { beforeDelivery: () => true } });
    assert.ok(guard.current());
    if (remove) store.db.prepare('DELETE FROM messages WHERE mid=?').run('-11');
    else markRecalled(store, key, -11);
    assert.equal(guard.beforeDelivery(), false);
    assert.throws(() => guard.assertCurrent(), { code: 'DELIVERY_CANCELLED' });
  }
});

const nameQuestion = title => '还记得我之前说的' + title + '吗？';
const namedCard = title => ({
  summary: '小雾提到' + title + '的灯塔，票价是86元，附近有七盒点心。',
  content: '小雾介绍了' + title + '的灯塔。',
  keyFacts: [title + '的灯塔是蓝色。'], tags: [title], entities: [title]
});

test('a name from the current question fills only its own masked slot, never numeric proof', async t => {
  const title = '风铃十二';
  const card = namedCard(title);
  const { run } = fixture(t, title, card);
  const r = await run(nameQuestion(title));
  assert.ok(r.text.includes('「本轮点名：风铃十二」'));
  assert.equal(r.text.split(title).length, 2);
  // The original said only the name. Even a price with its digits masked
  // would still manufacture facts about the lighthouse, tickets and snacks.
  assert.equal(r.entries[0].summary, '');
  assert.doesNotMatch(JSON.stringify(r.entries.map(e => [e.summary, e.content])) + r.text, /灯塔|票价|点心|86|七盒/);
  assert.deepEqual(r.projectionRefs.map(r => r.mid), ['-11']);
  withheld(r);
  for (const text of ['我之前说的风铃十二多少钱？', '还记得我之前说的风铃吗？', '那件事后来怎么说来着？',
    '还记得我说的风铃十二和风铃十三吗？', '还记得我之前说的风铃十三吗？']) {
    const result = await run(text, {}, { recentContext: [{ sameSpeaker: true, text: nameQuestion(title) }] });
    assert.ok(!result.text.includes(title));
    withheld(result);
  }
});

test('numeric names need one matching caller, exact standalone utterance and no withdrawals', async t => {
  const title = '星港二十';
  const card = namedCard(title);
  const { run, say, edit, add, messageStore } = fixture(t, title, card);
  const check = async (extra = {}) => {
    const result = await run(nameQuestion(title), extra);
    assert.ok(!result.text.includes(title));
    withheld(result);
  };
  assert.ok((await run(nameQuestion(title))).text.includes('「本轮点名：星港二十」'));
  await check({ senderId: '33' });
  await check({ revoked: true });
  for (const raw of [title + '元', '我猜' + title, '她说' + title, '今天下雨。']) {
    edit(raw);
    await check();
  }
  edit(title);
  for (const bad of [{ tags: [] }, { entities: [] }, { keyFacts: [] }, { content: '别的内容' },
    { participants: [owner.senderName, '其他人'] }, { summary: '小雾提到' + title + '，又提到' + title },
    { content: '小雾提到' + title + ' 米' }, { content: title + '座小屋' }, { summary: '小雾提到' + title + '分' },
    { tags: [title, '密码'] }, { source: { createdAt: at + 620000 } }]) {
    add(bad);
    await check();
  }
  add(card);
  say(-12, '同一个话题', 300);
  markRecalled(messageStore, key, -11);
  await check();
});

test('a short value or conflicting name cannot become a topic label', async t => {
  for (const title of ['一十二', '第十二', '价格十二', '灯塔高度十二', '门票是二十', '口令十二', '灯塔二十米']) {
    const { run } = fixture(t, title, namedCard(title));
    const r = await run(nameQuestion(title));
    assert.ok(!r.text.includes('本轮点名'));
    assert.ok(!r.text.includes(title));
    withheld(r);
  }
  const title = '星河十二';
  const { add, run } = fixture(t, title, namedCard(title));
  add(namedCard(title), 'second');
  assert.ok(!(await run(nameQuestion(title))).text.includes(title));
});

test('projection only counts verified quantities with surviving original evidence', async t => {
  const { run, edit } = fixture(t);
  const before = projectionStats();
  assert.ok((await run()).evidenceMids?.length);
  assert.equal(projectionStats().verified, before.verified + 1);
  edit('不相关的资料');
  withheld(await run());
  const after = projectionStats();
  assert.equal(after.verified, before.verified + 1);
  assert.equal(after.excerpts, before.excerpts);
  assert.equal(after.searches, before.searches + 2);
  assert.ok(after.candidates >= after.selected);
});
