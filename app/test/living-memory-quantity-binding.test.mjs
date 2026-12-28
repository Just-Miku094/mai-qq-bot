import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ChatStore } from '../src/core/store.js';
import { sourceRef } from '../src/living-memory/fact-source.js';
import { LivingMemoryRuntime } from '../src/living-memory/runtime.js';
import { LivingMemoryService } from '../src/living-memory/service.js';
import { markRecalled } from '../src/console/recall-sync.js';

function fixture(t, chatKey) {
  const dataDir = mkdtempSync(join(tmpdir(), 'quantity-proof-'));
  const messageStore = new ChatStore(0, { dataDir });
  const service = new LivingMemoryService({ file: join(dataDir, 'test.db'), embedder: { ready: () => false } });
  const runtime = new LivingMemoryRuntime({ messageStore, service, dataDir, getConfig: () => ({
    livingMemory: { enabled: true, mode: 'active', allowPrivate: true }
  }) });
  t.after(() => { runtime.stop(); messageStore.close(); rmSync(dataDir, { recursive: true, force: true }); });
  const at = Date.now() - 3600000;
  const say = (mid, text) => messageStore.appendIncoming(chatKey, {
    mid, ts: mid > 40 ? Date.now() : at + mid, text, senderName: '小雾', senderId: '17'
  }, { recordOnly: true });
  const save = (row, card) => service.upsertMemory({ type: 'fact', scopeKey: chatKey, participants: ['小雾'],
    source: { createdAt: at + 1000 }, ...card }, { messageStore, sourceRefs: [sourceRef(messageStore, chatKey, row)] });
  const run = (q, localOnly) => runtime.recall({ chatKey, triggerEntries: [q], localOnly });
  return { say, save, run, store: service.store, remove: mid => markRecalled(messageStore, chatKey, mid) };
}

for (const key of ['group:91', 'private:17']) {
  test(key.split(':')[0] + ' managed numeric binding needs the same object, attribute, before and after, including local-only', async t => {
    const { say, save, run, store, remove } = fixture(t, key);
    const original = say(11, '风车岛\n亮度2改15\n亮度6改32');
    const card = await save(original, { summary: '小雾讨论了风车岛', entities: ['风车岛'],
      content: '小雾在风车岛修改了灯光方案，亮度2改为15，亮度6改为32）。' });
    const expect = '风车岛的亮度6改为32。';
    assert.equal(store.factCandidates(card, expect).length, 1);
    for (const bad of ['风车岛的亮度32改为6。', '风车岛的高度6改为32。', '风铃岛的亮度6改为32。', '风车岛的亮度2改为32。']) {
      assert.deepEqual(store.factCandidates(card, bad), []);
    }
    const query = say(41, '我之前说的风车岛，亮度6改成多少了？');
    for (const local of [false, true]) {
      const r = await run(query, local);
      if (local && key.startsWith('private:')) {
        // Supplemental group image lookup must stay disabled for one-to-one chats.
        assert.equal(r.text, '');
        assert.deepEqual(r.evidenceMids, []);
        continue;
      }
      assert.ok(r.text.includes(expect));
      assert.deepEqual(r.evidenceMids, ['11']);
      assert.deepEqual(r.projectionRefs.map(ref => ref.mid), ['11']);
      assert.doesNotMatch(r.text, /亮度2|15|projectionRefs/);
    }
    remove(11);
    say(12, original.text);
    const next = await run(query, false);
    assert.doesNotMatch(next.text, /32|15/);
    assert.ok(!next.evidenceMids?.length);
  });
}
