import assert from 'node:assert/strict';
import { TINY_PNG64 } from './helpers/media-fixtures.mjs';
import { test } from 'node:test';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { ChatStore } from '../src/core/store.js';
import { createDeliveryGuard } from '../src/core/delivery-guard.js';
import { createMidRunGuard } from '../src/llm/midrun-inbox.js';
import { burstEvidence } from '../src/llm/supplemental-recall.js';
import { LivingMemoryRuntime } from '../src/living-memory/runtime.js';
import { LivingMemoryService } from '../src/living-memory/service.js';

const chatKey = 'group:12';
const person = { senderId: '13', senderName: '小白' };
const image = { kind: 'image', file: 'ab'.repeat(16) + '.jpg',
  url: 'base64://' + TINY_PNG64 };
const clue = '星桥战记用什么涂装来着？';
const hidden = '薄荷绿涂装';

function setup(t, intro = '上次我说', extra = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'mid-memory-'));
  const store = new ChatStore(0, { dataDir });
  const service = new LivingMemoryService({ file: join(dataDir, 'cards.db'), embedder: { ready: () => false } });
  const cfg = { livingMemory: { enabled: true, mode: 'active', allowGlobal: true }, api: { vision: true } };
  const livingMemory = new LivingMemoryRuntime({ getConfig: () => cfg, dataDir, service });
  const now = Date.now(), at = now - 20 * 86_400_000;
  t.after(() => { livingMemory.stop(); store.close(); rmSync(dataDir, { recursive: true, force: true }); });
  const add = (mid, text, props = {}, recordOnly = false) => store.appendIncoming(chatKey,
    { ...person, mid, text, ts: now - 3000 + mid * 100, ...props }, { recordOnly });
  add(1, '星桥战记用' + hidden, { ts: at }, true);
  add(2, '《星桥战记》[图片]', { ts: at - 100, media: [image] }, true);
  service.store.upsertMemory({ scopeKey: chatKey, type: 'fact', participants: ['小白'], summary: '组装计划',
    content: '小白说星桥战记用' + hidden + '。无关细节。', source: { createdAt: at + 1000 } }, { id: 'goal' });
  add(3, intro, { mentionsSelf: true });
  const lease = store.claimUnread(chatKey, { limit: 1 });
  const ctx = { mediaSources: new Set(), triggerEntries: [] };
  const session = { leaseId: lease.id, livingMemory: {} };
  const deps = { chatKey, store, ctx, session, triggerEntries: lease.messages, leaseId: lease.id, selfId: '22',
    nextIncomingId: lease.nextIncomingId, cfg, livingMemory, canSeeImages: true, queryAvailable: true, ...extra };
  const guard = createMidRunGuard(deps);
  const delivery = createDeliveryGuard({ ...deps, midRunGuard: guard, mediaSources: ctx.mediaSources });
  const calls = t.mock.method(livingMemory, 'recall');
  const messages = [];
  const flush = async () => { await guard.flushBatch(false, messages); return JSON.stringify(messages.at(-1)); };
  return { dataDir, cfg, calls, service, deps, livingMemory, guard, delivery, add, flush, session, ctx, store, messages };
}

test('one verified detail on new input, shared generation does not claim or duplicate it', async t => {
  const f = setup(t, '上次我说', { initialRecall: { text: '组装计划', entries: [{ id: 'goal' }] } });
  f.add(4, clue);
  const msg = await f.flush();
  assert.ok(msg.includes(hidden));
  assert.ok(!msg.includes('无关细节') && !msg.includes('组装计划'));
  assert.ok(f.calls.mock.calls[0].arguments[0].localOnly);
  assert.deepEqual([...f.ctx.mediaSources], ['1']);
  assert.ok(f.guard.readyForRequest());
  assert.ok(f.guard.commitPending(true));
  assert.equal(f.session.livingMemory.supplemental, undefined);
  assert.ok(f.guard.commitPending());
  assert.equal(f.session.livingMemory.supplemental.source, 'followup');
  assert.ok(f.delivery.current());
  f.add(5, clue);
  assert.ok(!(await f.flush()).includes(hidden));
  assert.equal(f.calls.mock.callCount(), 1);
  f.store.db.exec("UPDATE messages SET event_kind='recalled' WHERE id=1");
  assert.equal(f.delivery.current(), false);
});

test('an already merged burst can supply the same evidence without changing raw inputs', async t => {
  const f = setup(t);
  const triggerEntries = [...f.deps.triggerEntries, f.add(4, clue)];
  const evidenceTrigger = burstEvidence({ ...f.deps, triggerEntries });
  assert.equal(triggerEntries[1].text, clue);
  const hit = await f.livingMemory.recall({ chatKey, messageStore: f.store, triggerEntries, evidenceTrigger });
  assert.ok(hit.text.includes(hidden));
  assert.ok(hit.evidenceMids.length);
  assert.ok(!burstEvidence({ ...f.deps, triggerEntries: [...triggerEntries, f.add(5, clue, { senderId: '44' })] }));
});

test('an exact repeated photo can contribute a title without leaking the caption or changing the image', async t => {
  const f = setup(t, '上次我说用什么涂装来着？');
  f.add(4, '[图片]', { media: [image] });
  const msg = await f.flush();
  assert.ok(msg.includes('image_url') && msg.includes(hidden));
  assert.ok(!msg.includes('《星桥战记》[图片]'));
  assert.ok(f.guard.commitPending());
  assert.equal(f.session.livingMemory.supplemental.source, 'repeated-photo');
  assert.deepEqual(f.ctx.mediaSources, new Set(['1', '2']));
  f.store.db.exec("UPDATE messages SET event_kind='recalled' WHERE id=2");
  assert.equal(f.delivery.current(), false);
});

test('a new visible photo enables a single scoped lookup only after snapshot commit', async t => {
  const f = setup(t, '上次我说用什么涂装来着？');
  const args = { query: '星桥战记' };
  f.add(4, '[图片]', { media: [{ ...image, file: 'cd'.repeat(16) }] });
  const msg = await f.flush();
  assert.ok(msg.includes('memory_query') && !msg.includes(hidden));
  assert.equal(await f.guard.fromImageQuery(args), undefined);
  assert.ok(f.guard.commitPending());
  assert.ok((await f.guard.fromImageQuery(args))?.includes(hidden));
  assert.equal(await f.guard.fromImageQuery(args), undefined);
  assert.equal(f.session.livingMemory.supplemental.source, 'visual-query');
  assert.equal(f.livingMemory.lastRecall.size, 0);
});

for (const [name, args] of [['other account', { userId: '33' }], ['timeline', { timeline: true }], ['invented history', { query: '上次星桥战记' }],
  ['credentials', { query: '验证码' }], ['no clue', { query: '嗯' }]]) {
  test('picture query ignores ' + name, async t => {
    const f = setup(t, '上次用什么涂装来着？');
    f.add(4, '[图片]', { media: [{ ...image, file: '' }] });
    await f.flush();
    assert.ok(f.guard.commitPending());
    assert.equal(await f.guard.fromImageQuery({ query: '星桥战记', ...args }), undefined);
    assert.equal(f.calls.mock.callCount(), 0);
  });
}

for (const [name, change] of [
  ['different account', f => f.add(4, clue, { senderId: '44' })],
  ['mixed inputs', f => { f.add(4, '新消息', { senderId: '44' }); f.add(5, clue); }],
  ['shadow', f => { f.cfg.livingMemory.mode = 'shadow'; f.add(4, clue); }],
  ['not allowed', f => { f.cfg.livingMemory.groups = ['99']; f.add(4, clue); }],
  ['sensitive', f => f.add(4, '口令' + clue)],
  ['blocked', f => { f.cfg.blocklist = { 12: ['13'] }; f.add(4, clue); }],
  ['repeated', f => f.add(4, '上次我说')],
  ['too late', f => f.add(4, clue, { ts: Date.now() + 95_000 })],
  ['exclusion', f => { writeFileSync(join(f.dataDir, 'history-exclusions.json'), '{'); f.add(4, clue); }],
  ['bad quote', f => f.add(4, '[引用别人]' + clue)],
  ['budget', f => { f.cfg.livingMemory.maxInjectChars = 300; f.add(4, clue); }]
]) {
  test('supplement skipped for ' + name, async t => {
    const f = setup(t, '上次我说', { initialRecall: { text: '旧'.repeat(210) } });
    change(f);
    assert.ok(!(await f.flush()).includes(hidden));
    assert.equal(f.calls.mock.callCount(), 0);
    assert.equal(f.ctx.mediaSources.size, 0);
  });
}

test('recall failure leaves incoming text intact and a changed snapshot cannot be claimed', async t => {
  const f = setup(t);
  f.calls.mock.mockImplementation(async () => { throw Error('unavailable'); });
  f.add(4, clue);
  assert.ok((await f.flush()).includes(clue));
  f.store.db.exec("UPDATE messages SET event_kind='recalled' WHERE id=4");
  assert.equal(f.guard.readyForRequest(), false);
  assert.ok(!f.guard.commitPending());
  assert.ok(f.guard.discardPending(f.messages));
  assert.deepEqual(f.messages, []);
  assert.equal(f.session.livingMemory.supplemental, undefined);
});

test('already shown detail is not repeated', async t => {
  const f = setup(t, '上次我说', { initialRecall: { text: '小白说星桥战记用' + hidden + '。' } });
  f.add(4, clue);
  assert.ok(!(await f.flush()).includes(hidden));
  assert.equal(f.calls.mock.callCount(), 1);
  assert.equal(f.ctx.mediaSources.size, 0);
});

test('the same title without book marks does not admit editions or other names', async t => {
  const f = setup(t, '上次我说用什么涂装来着？');
  for (const name of ['星桥战记外传', '星桥战记二', '星桥战记2', '小星桥战记']) {
    const body = name + '用' + hidden;
    f.store.db.prepare('UPDATE messages SET text=? WHERE id=1').run(body);
    f.service.store.db.prepare('UPDATE memories SET content=? WHERE id=?').run('小白说' + body + '。', 'goal');
    const entry = { ...f.deps.triggerEntries[0], text: '上次《星桥战记》用什么涂装？' };
    const hit = await f.livingMemory.recall({ chatKey, triggerEntries: [entry], messageStore: f.store, localOnly: true });
    assert.equal(hit.text, '');
  }
});

test('initial directly shown photo uses the same local gate, with no duplicate during a shared drain', async t => {
  const f = setup(t, '上次我说用什么涂装来着？');
  const message = { role: 'user', content: [{ type: 'text', text: '新消息' }] };
  f.deps.triggerEntries[0].media = [image];
  await f.guard.prepareInitialPhoto(message, { attachedCount: 1, attachedMids: ['3'] });
  assert.ok(message.content[0].text.includes(hidden));
  assert.ok(f.guard.commitPending(true));
  assert.equal(f.session.livingMemory.supplemental, undefined);
  assert.ok(f.guard.commitPending());
  assert.equal(f.session.livingMemory.supplemental.source, 'repeated-photo');
});

test('a plain introduction never supplies a guessed fact from a new picture', async t => {
  const f = setup(t, '我想问个事');
  f.add(4, '[图片]', { media: [{ ...image, file: 'cd'.repeat(16) }] });
  assert.ok((await f.flush()).includes('作品名和具体数值'));
  assert.ok(f.guard.commitPending());
  assert.equal(await f.guard.fromImageQuery({ query: '星桥战记' }), undefined);
  assert.equal(f.calls.mock.callCount(), 0);
});

test('a withdrawn, hidden or differently authored caption cannot identify a photo', async t => {
  for (const sql of ["event_kind='recalled'", "sender_id='44'", "text='《别的外传》[图片]'", "text='好像《星桥战记》[图片]？'"]) {
    const f = setup(t, '上次我说用什么涂装来着？');
    f.store.db.exec('UPDATE messages SET ' + sql + ' WHERE id=2');
    f.add(4, '[图片]', { media: [image] });
    assert.ok(!(await f.flush()).includes(hidden));
    assert.equal(f.ctx.mediaSources.size, 0);
  }
});

test('a numeric fact cannot satisfy a question about another attribute or edition', async t => {
  const f = setup(t);
  for (const [name, detail] of [['星桥战记', '用了65张券'], ['星桥战记外传', '用65号涂装']]) {
    const body = name + detail;
    f.store.db.prepare('UPDATE messages SET text=? WHERE id=1').run(body);
    f.service.store.db.prepare('UPDATE memories SET content=? WHERE id=?').run('小白说' + body + '。', 'goal');
    const entry = { ...f.deps.triggerEntries[0], text: '上次《星桥战记》用什么涂装？' };
    const hit = await f.livingMemory.recall({ chatKey, triggerEntries: [entry], messageStore: f.store, localOnly: true });
    assert.equal(hit.text, '');
  }
});
