import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sourceRef } from '../src/living-memory/fact-source.js';
import { formatQuoteRef } from '../src/core/util.js';
import { ChatStore } from '../src/core/store.js';
import { markRecalled } from '../src/console/recall-sync.js';
import { LivingMemoryRuntime } from '../src/living-memory/runtime.js';
import { LivingMemoryService } from '../src/living-memory/service.js';

const who = { senderId: '21', senderName: '清水' };
const claim = '纸船展改在南馆。';
const neighbor = '我去倒杯水。';
const before = Date.now() - 3600000;
function fixture(t, chatKey, hybrid = false) {
  const dataDir = mkdtempSync(join(tmpdir(), 'fact-projection-'));
  const messageStore = new ChatStore(0, { dataDir });
  const service = new LivingMemoryService({ file: join(dataDir, 'facts.db'),
    embeddingConfig: { enabled: hybrid, model: 'local', vectorScanLimit: 100, recallTimeoutMs: 1000 },
    embedder: { ready: () => hybrid, embed: async () => [[1, 0]] } });
  const cfg = { livingMemory: { enabled: true, mode: 'active', allowPrivate: true, recentMemoryCount: 2 } };
  const runtime = new LivingMemoryRuntime({ getConfig: () => cfg, dataDir, service, messageStore });
  t.after(() => { runtime.stop(); messageStore.close(); rmSync(dataDir, { recursive: true, force: true }); });
  const say = (mid, text, extra = {}) => messageStore.appendIncoming(chatKey,
    { ...who, ts: before + mid, mid, text, ...extra }, { recordOnly: true });
  let next = 55;
  const ask = (text = '还记得我上次说的纸船展改在哪里吗？', opts = {}) => {
    const q = say(next++, text, { ts: Date.now() });
    return runtime.recall({ chatKey, triggerEntries: [{ ...q, text }], messageStore, ...opts });
  };
  const add = (extra = {}, id = 'goal') => {
    service.store.upsertMemory({ scopeKey: chatKey, type: 'fact', participants: [who.senderName],
      summary: claim, content: claim, source: { createdAt: before + 500 }, ...extra }, { id });
    if (hybrid) service.store.setVectorState(id, { status: 'ready', model: 'local', vector: [1, 0] });
  };
  const withdraw = mid => markRecalled(messageStore, chatKey, mid);
  const save = (rows, extra = {}) => service.upsertMemory({
    scopeKey: chatKey, type: 'fact', participants: [who.senderName],
    summary: claim, content: claim, source: { createdAt: before + 500 }, ...extra
  }, { messageStore, sourceRefs: rows.map(row => sourceRef(messageStore, chatKey, row)) });
  return { service, messageStore, runtime, say, ask, add, save, withdraw, cfg };
}
for (const key of ['group:70', 'private:21']) {
  for (const mid of [1, 2]) test(key.split(':')[0] + ' withdrawal of ' + (mid === 1 ? 'claim' : 'neighbor'), async t => {
    const { say, add, ask, withdraw } = fixture(t, key);
    say(1, claim);
    say(2, neighbor);
    add();
    withdraw(mid);
    const r = await ask();
    assert.equal(r.mode, 'active');
    assert.equal(r.text.includes(claim), mid !== 1);
  });
}

const group = 'group:70';
const second = '纸船展入口在东侧。';

for (const key of [group, 'private:21']) {
  for (const managed of [false, true]) {
    const mode = [key.split(':')[0], managed ? 'bound' : 'legacy'].join(' ');

    test(mode + ' only the matching independent claim survives; receipts are not prompt or photo evidence', async t => {
      const { say, add, save, ask, withdraw, runtime } = fixture(t, key);
      const rows = [say(1, claim), say(2, second), say(3, neighbor)];
      const card = { summary: claim + second, content: '纸船展的原始札记。' };
      if (managed) await save(rows, card);
      else add(card);
      const both = await ask();
      assert.match(both.text, /南馆.*东侧/);
      assert.deepEqual(both.projectionRefs.map(r => r.mid).sort(), ['1', '2']);
      assert.equal(both.evidenceMids, undefined);
      assert.doesNotMatch(JSON.stringify(both), /projectionRefs|digest|senderId/);
      assert.doesNotMatch(both.text, /纸船展的原始札记|投影|projectionRefs|digest|senderId|倒杯水/);
      assert.ok(runtime.explainLastRecall(key));
      withdraw(1);
      assert.equal(runtime.explainLastRecall(key), null);
      const one = await ask();
      assert.match(one.text, /东侧/);
      assert.doesNotMatch(JSON.stringify(one), /南馆/);
      assert.deepEqual(one.projectionRefs.map(r => r.mid), ['2']);
      withdraw(2);
      assert.deepEqual((await ask()).entries, []);
    });

    test(mode + ' only a complete independently authored statement can follow a speaker prefix', async t => {
      const { say, add, save, ask, withdraw } = fixture(t, key);
      const rows = [say(1, '并没有' + claim), say(2, '听说' + claim), say(3, '小柳说：' + claim),
        say(4, '纸船展改在南馆北楼。'), say(5, claim)];
      const summary = who.senderName + '说：' + claim;
      if (managed) await save(rows, { summary, content: neighbor });
      else add({ summary, content: neighbor });
      const hit = await ask();
      assert.ok(hit.text.includes(summary));
      assert.deepEqual(hit.projectionRefs.map(r => r.mid), ['5']);
      withdraw(5);
      assert.equal((await ask()).text, '');
    });

    test(mode + ' one of two independent original messages can still support the same claim', async t => {
      const { say, add, save, ask, withdraw } = fixture(t, key);
      const rows = [say(1, claim), say(2, claim)];
      if (managed) await save(rows);
      else add();
      withdraw(1);
      assert.deepEqual((await ask()).projectionRefs.map(r => r.mid), ['2']);
      withdraw(2);
      assert.equal((await ask()).text, '');
    });

    test(mode + ' quoted, forwarded, same-name and cross-chat copies are not substitute sources', async t => {
      const { say, add, save, ask, withdraw, messageStore } = fixture(t, key);
      const reply = { messageId: '1', sender: '小雨', text: claim };
      const rows = [say(1, claim), say(2, formatQuoteRef(reply) + neighbor, { reply }),
        say(3, '[合并转发]' + claim), say(4, '他说：“' + claim + '”'), say(5, neighbor)];
      messageStore.appendSelf(key, { mid: 11, text: claim, ts: before + 11 });
      for (const other of ['group:71', key === group ? 'private:21' : group]) {
        messageStore.appendIncoming(other, { ...who, mid: 1, ts: before, text: claim }, { recordOnly: true });
      }
      if (managed) await save(rows);
      else add();
      withdraw(1);
      assert.equal((await ask()).text, '');
      say(9, claim, { senderId: '22' });
      assert.equal((await ask()).text, '');
    });
  }
}

test('a verified ordinary body excerpt carries only its own surviving credentials', async t => {
  const { save, say, ask, withdraw } = fixture(t, group);
  const detail = '风铃小屋的窗帘换成了雾紫色';
  await save([say(1, detail), say(2, neighbor)], { content: detail, summary: '谈到风铃装饰' });
  const q = '还记得我上次说的风铃小屋吗，窗帘是什么颜色？';
  const hit = await ask(q);
  assert.ok(hit.text.includes('卡片摘录：' + detail));
  assert.doesNotMatch(JSON.stringify(hit), /风铃装饰/);
  assert.equal(hit.evidenceMids, undefined);
  assert.deepEqual(hit.projectionRefs.map(r => r.mid), ['1']);
  withdraw(1);
  assert.equal((await ask(q)).text, '');
});

test('a managed label authorizes only the literal current name and never a number from its card', async t => {
  const { save, say, ask, withdraw, service } = fixture(t, group);
  const title = '风铃十二';
  const card = await save([say(1, title), say(2, neighbor)], {
    summary: '清水提到风铃十二的灯塔，票价是86元。', content: '清水介绍了风铃十二的灯塔。',
    keyFacts: ['风铃十二的灯塔是蓝色。'], tags: [title], entities: [title]
  });
  assert.deepEqual(service.store.factBindings(card).map(f => f.field), ['label']);
  assert.deepEqual(service.store.factCandidates(card, '票价是86元。'), []);
  const query = '还记得我之前说的风铃十二吗？';
  const hit = await ask(query);
  assert.match(hit.text, /「本轮点名：风铃十二」/);
  assert.doesNotMatch(hit.text, /灯塔|票价|蓝色|86/);
  assert.equal(hit.evidenceMids, undefined);
  assert.deepEqual(hit.projectionRefs.map(r => r.mid), ['1']);
  withdraw(1);
  assert.equal((await ask(query)).text, '');
});

test('hybrid recall skips an invalid first result without consuming a slot, and never trusts stale sources', async t => {
  const { add, say, ask, cfg, service, withdraw } = fixture(t, group, true);
  cfg.livingMemory.autoInjectMaxItems = 1;
  say(1, claim);
  say(2, neighbor);
  add({ importance: 1 }, 'good');
  add({ summary: '纸船展改在北馆。', importance: 10 }, 'bad');
  const query = '纸船展改在北馆';
  const hit = await ask(query);
  assert.match(hit.audit.mode, /hybrid/);
  assert.deepEqual(hit.entries.map(e => e.id), ['good']);
  assert.match(hit.text, /南馆/);
  assert.doesNotMatch(hit.text, /北馆/);
  service.embedder.embed = async () => { withdraw(1); return [[1, 0]]; };
  assert.equal((await ask(query)).text, '');
  assert.equal((await ask(query, { forceSemantic: true })).text, '');
  cfg.livingMemory.mode = 'shadow';
  assert.deepEqual((await ask(query)).entries, []);
});

test('a source-independent owner-global preview cannot project a chat card migrated from a turn', async t => {
  const { cfg, add, runtime } = fixture(t, group);
  cfg.livingMemory.allowGlobal = true;
  const scopeKey = 'owner-global';
  add({ scopeKey, participants: [], summary: '纸船展公开目录' }, 'safe');
  add({ scopeKey, participants: [], source: { turnIds: ['sample'] } }, 'turn');
  add({ scopeKey }, 'speaker');
  const view = await runtime.recallTest({ chatKey: scopeKey, query: '纸船展' });
  assert.deepEqual(view.entries.map(e => e.id), ['safe']);
  assert.doesNotMatch(JSON.stringify(view), /南馆/);
});

test('a shadow audit is revocable but never attaches a message dependency to an unrelated delivery', async t => {
  const { cfg, add, say, ask, withdraw, runtime } = fixture(t, group);
  cfg.livingMemory.mode = 'shadow';
  say(1, claim);
  add();
  const hit = await ask('纸船展改在南馆');
  assert.equal(hit.text, '');
  assert.equal(hit.projectionRefs, undefined);
  assert.equal(hit.evidenceMids, undefined);
  assert.equal(hit.entries.length, 1);
  assert.ok(runtime.explainLastRecall(group));
  withdraw(1);
  assert.equal(runtime.explainLastRecall(group), null);
});

test('a later retraction in the same authored post cannot be stripped off as a neighboring sentence', async t => {
  const { say, ask, save } = fixture(t, group);
  await save([say(1, claim + '刚才说错了，是假的。')]);
  assert.equal((await ask()).text, '');
});

test('a console-created background can be previewed but never assigns a personal claim to a speaker', async t => {
  const { runtime, ask } = fixture(t, group);
  await runtime.create({ type: 'project', scopeKey: group, summary: '纸船展迁移计划', content: '管理资料' });
  const view = await runtime.recallTest({ chatKey: group, query: '纸船展迁移计划' });
  assert.match(view.injectedText, /纸船展迁移计划/);
  assert.doesNotMatch(view.injectedText, /管理资料/);
  assert.equal((await ask('我上次说的纸船展迁移计划？')).text, '');
});

for (const managed of [true, false]) {
  test((managed ? 'managed' : 'legacy') + ' table heading cannot borrow a neighboring edition after withdrawal', async t => {
    const { say, ask, add, save, withdraw } = fixture(t, group);
    const original = say(1, '风车岛\n亮度6改32');
    const neighbors = ['风车岛A版', '风车岛北馆', '南风车岛', '风车岛原作', '风车岛剧场', '《风车岛》外传'];
    const rows = neighbors.map((head, i) => say(i + 2, head + '\n亮度6改32'));
    const card = { summary: '清水讨论了风车岛', entities: ['风车岛'], content: '清水在风车岛修改了灯光方案，亮度6改为32）。' };
    if (managed) await save([original, ...rows], card);
    else add(card);
    withdraw(1);
    for (const r of rows) {
      const result = await ask('我之前说的风车岛，亮度6改成多少了？');
      assert.equal(result.evidenceSentence, undefined);
      assert.doesNotMatch(result.text, /32/);
      withdraw(r.mid);
    }
  });
}
