import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { ChatStore } from '../src/core/store.js';
import { openDatabase } from '../src/core/sqlite.js';
import { formatQuoteRef } from '../src/core/util.js';
import { markRecalled } from '../src/console/recall-sync.js';
import { LivingMemoryService } from '../src/living-memory/service.js';
import { sourceRef, sourceRetired, readSource, projectionValid, narrowRef, registerSourceContext }
  from '../src/living-memory/fact-source.js';
import { startFactMaintenance } from '../src/living-memory/fact-repair.js';

const group = 'group:51';
const claim = '纸船展改在南馆。';
function setup(t, cap = 0) {
  const dir = mkdtempSync(join(tmpdir(), 'source-check-'));
  const db = new ChatStore(cap, { dataDir: dir });
  const file = join(dir, 'test.sqlite');
  const settings = { dataDir: dir, getConfig: () => ({}) };
  const messages = [];
  const service = new LivingMemoryService({ file, embedder: { ready: () => false } });
  const stop = startFactMaintenance(db, service.store, { ...settings, log: m => messages.push(m) });
  const row = (mid, text = claim, extra, key = group, flags = { recordOnly: true }) =>
    db.appendIncoming(key, { mid, senderId: '9', senderName: '青豆', text, ...extra }, flags);
  t.after(() => {
    stop(); service.close();
    if (db.db.isOpen) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { row, file, db, dir, service, stop, settings, messages };
}

test('source locators bind the exact author, scope, row, time, nonquoted span and surrounding statement', t => {
  const { row, db } = setup(t);
  const reply = { sender: '小兰', messageId: '7', text: '邻居家的风铃。' };
  const own = claim + '我去倒杯水。';
  const item = row(-8, formatQuoteRef(reply) + ' ' + own, { reply });
  const ref = sourceRef(db, group, item);
  assert.equal(readSource(db, ref), own);
  const shorter = narrowRef(db, ref, 0, claim.length);
  assert.equal(readSource(db, shorter), claim);
  assert.equal(narrowRef(db, shorter, 0, own.length), null);
  assert.ok(!JSON.stringify(shorter).includes('纸船'));
  assert.equal(projectionValid(db, group, [ref, shorter]), true);
  for (const change of [{ senderId: '8' }, { mid: '7' }, { id: item.id + 1 }, { ts: item.ts + 1 },
    { digest: '' }, { chatKey: 'group:2' }, { end: 1 }, { start: 1 }]) {
    assert.equal(projectionValid(db, group, [{ ...ref, ...change }]), false);
  }
  assert.equal(projectionValid(db, 'private:9', [ref]), false);
  assert.equal(projectionValid(db, group, new Array(1)), false);
  assert.equal(projectionValid(db, group, {}), false);
  assert.equal(projectionValid(db, group, []), true);
  assert.equal(sourceRef(db, group, { ...item, mid: -7 }), null);
  assert.equal(sourceRef(db, group, { ...item, senderId: '6' }), null);
  db.updateByMid(group, item.mid, { text: claim + '上面说错了。' });
  assert.equal(readSource(db, shorter), '');
});

test('unsafe, unacknowledged, forwarded, recalled and assistant statements cannot stand as user evidence', t => {
  const { row, db } = setup(t);
  let mid = 0;
  for (const body of ['[合并转发 共两条]' + claim, '[引用小兰：风铃]' + claim,
    '[转发消息]' + claim, '[卡片聊天记录]' + claim, '口令是蓝色。', '编号' + '1234'.repeat(3)]) {
    assert.equal(sourceRef(db, group, row(++mid, body)), null);
  }
  for (const fields of [{ senderId: '' }, { eventKind: 'poke' }, { eventKind: 'game-secret' }, { senderId: '09' }]) {
    assert.equal(sourceRef(db, group, row(++mid, claim, fields)), null);
  }
  assert.equal(sourceRef(db, 'private:8', row(++mid, claim, {}, 'private:8')), null);
  assert.equal(sourceRef(db, group, db.appendSelf(group, { mid: ++mid, text: claim })), null);
  const queued = row(++mid, claim, {}, group, { deferred: true });
  const ref = sourceRef(db, group, queued);
  assert.equal(readSource(db, ref, { acked: false }), claim);
  assert.equal(readSource(db, ref), '');
  db.finalizeDeferred(group, queued.id, { state: 'acked' });
  assert.equal(readSource(db, ref), claim);
  markRecalled(db, group, queued.mid);
  assert.equal(readSource(db, ref), '');
  assert.equal(sourceRetired(db, ref), true);
});

test('temporary exclusion, policy changes and closed database deny reads without destructive repair', t => {
  const { row, db, dir } = setup(t);
  const item = row(7);
  const ref = sourceRef(db, group, item);
  const settings = {};
  registerSourceContext(db, { getConfig: () => settings, dataDir: dir });
  settings.blocklist = { 51: ['9'] };
  assert.equal(projectionValid(db, group, [ref]), false);
  delete settings.blocklist;
  settings.store = { blacklistKeywords: ['纸船'] };
  assert.equal(readSource(db, ref), '');
  delete settings.store;
  const path = join(dir, 'history-exclusions.json');
  for (const text of ['{', JSON.stringify({ version: 1, intervals: [
    { afterExclusiveMs: item.ts - 1, throughInclusiveMs: item.ts }] })]) {
    writeFileSync(path, text);
    assert.equal(projectionValid(db, group, [ref]), false);
    assert.equal(sourceRetired(db, ref), false);
  }
  writeFileSync(path, JSON.stringify({ version: 1, intervals: [] }));
  assert.equal(projectionValid(db, group, [ref]), true);
  db.close();
  assert.equal(projectionValid(db, group, [ref]), false);
  assert.equal(sourceRetired(db, ref), false);
});

test('retention cannot reopen an early withdrawal after restart, including private chats with the same mid', t => {
  const { row, db, dir } = setup(t, 1);
  for (const key of [group, 'private:9']) {
    row(-3, '[消息已撤回]', { eventKind: 'recalled', senderId: '', senderName: '' }, key);
    row(8, '另一条', {}, key);
    assert.equal(db.getMessage(key, 1), null);
  }
  db.close();
  const next = new ChatStore(1, { dataDir: dir });
  try {
    for (const key of [group, 'private:9']) {
      const late = next.appendIncoming(key, { mid: -3, text: claim }, { deferred: true });
      assert.equal(late.duplicate, true);
      assert.equal(next.findByMid(key, -3).eventKind, 'recalled');
      assert.equal(next.deliverySource(key, -3, true).eventKind, 'recalled');
      assert.equal(next.getChatMeta(key).total, 1);
      assert.equal(next.unreadCount(key), 0);
      assert.equal(next.updateByMid(key, -3, { text: claim }), false);
    }
    const other = next.appendIncoming('group:52', { mid: -3, text: claim });
    assert.ok(!other.duplicate);
    assert.equal(next.unreadCount('group:52'), 1);
    assert.deepEqual(next.db.prepare('PRAGMA table_info(recalled_messages)').all().map(v => v.name), ['chat_key', 'mid']);
  } finally { next.close(); }
});

test('message withdrawal wins while the fact index is busy, startup repair is idempotent', async t => {
  const { row, file, db, service, settings, messages, stop } = setup(t);
  const a = row(1);
  const ref = sourceRef(db, group, a);
  const card = await service.upsertMemory({ scopeKey: group, type: 'fact', participants: ['青豆'],
    summary: claim, content: claim, source: { createdAt: Date.now() } }, { messageStore: db, sourceRefs: [ref] });
  const store = service.store;
  const live = () => store.factBindings(card).length;
  assert.ok(live() > 0);
  await pause(30);
  const locked = openDatabase(file);
  try {
    locked.exec('BEGIN IMMEDIATE');
    markRecalled(db, group, a.mid);
    assert.equal(projectionValid(db, group, [ref]), false);
    assert.ok(live() > 0);
    assert.equal(store.db.prepare('PRAGMA busy_timeout').get().timeout, 5000);
    assert.equal(messages.length, 1);
    assert.doesNotMatch(JSON.stringify(messages), /纸船|group:51|青豆/);
    stop();
  } finally { locked.close(); }
  const repaired = startFactMaintenance(db, store, settings);
  try {
    for (let n = 0; n < 100 && live(); n++) await pause(5);
    assert.equal(live(), 0);
    assert.equal(store.repairFacts(db).invalidated, 0);
  } finally { repaired(); }
});

test('only an explicit self correction deauthorizes a claim, even if the correction later disappears', t => {
  const { db, row, dir } = setup(t);
  const source = row(10);
  const ref = sourceRef(db, group, source);
  const reply = { sender: '青豆', messageId: '10', text: claim };
  const post = formatQuoteRef(reply) + ' 我刚才说错了，是北馆。';
  row(11, post, { reply, senderId: '12' });
  row(12, formatQuoteRef(reply) + ' 我刚才说错了吗？', { reply });
  row(13, '先前说错了。');
  row(10, claim, {}, 'group:52');
  row(14, post, { reply }, 'group:52');
  assert.ok(projectionValid(db, group, [ref]));
  const next = row(15, post, { reply });
  assert.ok(!projectionValid(db, group, [ref]));
  assert.equal(db.findByMid(group, 10).text, claim);
  assert.equal(sourceRef(db, group, source), null);
  markRecalled(db, group, next.mid);
  db.close();
  const restored = new ChatStore(0, { dataDir: dir });
  try {
    assert.ok(!projectionValid(restored, group, [ref]));
    assert.equal(restored.findByMid(group, 10).text, claim);
    assert.equal(restored.db.prepare('SELECT count(*) n FROM corrected_sources').get().n, 2);
  } finally { restored.close(); }
});

test('a deferred correction only invalidates the cited message once released', t => {
  const { db, row } = setup(t);
  const source = row(21);
  const ref = sourceRef(db, group, source);
  const reply = { sender: '青豆', messageId: '21', text: claim };
  const next = row(22, '更正：北馆。', { reply }, group, { deferred: true });
  assert.ok(projectionValid(db, group, [ref]));
  db.finalizeDeferred(group, next.id, { state: 'pending' });
  assert.equal(projectionValid(db, group, [ref]), false);
});
