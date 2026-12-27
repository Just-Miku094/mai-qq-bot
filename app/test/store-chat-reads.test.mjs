import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ChatStore } from '../src/core/store.js';
import { createChatReads } from '../src/core/store-chat-reads.js';

function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-reads-'));
  const store = new ChatStore(0, { dataDir });
  t.after(() => {
    if (store.db.isOpen) store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return { store, dataDir };
}

test('overview is connection-local, handles empty chats and sees subsequent commits', (t) => {
  const { store, dataDir } = fixture(t);
  const key = "group:'?$chat";
  const empty = { chatKey: key, total: 0, unread: 0, failed: 0, held: 0, lastTs: 0, lastText: '', thread: null };
  assert.deepEqual(store.getChatMeta(key), empty);
  const other = fixture(t).store;
  const peer = new ChatStore(0, { dataDir });
  t.after(() => peer.close());
  peer.appendIncoming(key, { mid: 1, text: 'first', ts: 20 });
  peer.appendIncoming(key, { mid: 2, text: 'second', ts: 20 });
  peer.appendIncoming(key, { mid: 3, text: 'import', ts: 10 });
  peer.db.exec("UPDATE messages SET state=CASE id WHEN 1 THEN 'leased' WHEN 2 THEN 'failed' ELSE 'pending' END");
  assert.deepEqual(store.getChatMeta(key), {
    ...empty, total: 3, unread: 2, failed: 1, lastTs: 20, lastText: 'second'
  });
  assert.equal(store.unreadCount(key), 1);
  assert.deepEqual(other.getChatMeta(key), empty);
  peer.markRead(key, [3]);
  assert.equal(store.unreadCount(key), 0);
  assert.equal(store.getChatMeta(key).unread, 1);
});

test('blocking counts do not double count a run, join messages, or collapse null run IDs', (t) => {
  const { store } = fixture(t);
  const key = 'group:a';
  for (let i = 1; i <= 2; ++i) store.appendIncoming(key, { mid: i, text: 'held' });
  store.db.exec("UPDATE messages SET state='held'");
  const check = n => {
    assert.equal(store.heldCount(key), n);
    assert.equal(store.getChatMeta(key).held, n);
  };
  const first = store.beginSend(key, 'batch', {});
  store.finishSend(first, { outcome: 'unknown' });
  store.beginSend(key, 'batch', {});
  store.beginSend('group:b', 'other', {});
  check(2);
  const a = store.beginSend(key, null, {});
  const b = store.beginSend(key, null, {});
  check(3);
  store.finishSend(a, { outcome: 'failed' });
  store.finishSend(b, { messageId: 1 });
  store.db.exec("UPDATE messages SET state='acked'");
  check(1);
});

test('ordered pending index upgrades populated stores and skips deferred, future and self rows', (t) => {
  const { store, dataDir } = fixture(t);
  const key = 'private:a';
  store.appendIncoming(key, { mid: 1, text: 'late' }, { deferred: true });
  store.appendIncoming(key, { mid: 2, text: 'retry' });
  store.appendSelf(key, { mid: 3, text: 'self' });
  store.appendIncoming(key, { mid: 4, text: 'ready' });
  store.db.prepare('UPDATE messages SET available_at=? WHERE id=2').run(Date.now() + 60000);
  store.db.exec("UPDATE messages SET state='pending' WHERE id=3");
  store.db.exec('DROP INDEX messages_ready_by_id');
  store.close();
  const next = new ChatStore(0, { dataDir });
  t.after(() => next.close());
  const ids = () => next.peekUnread(key, 10).map(row => row.id);
  assert.deepEqual(ids(), [4]);
  assert.equal(next.findPending(key, { test: () => true }).id, 4);
  next.finalizeDeferred(key, 1);
  assert.deepEqual(ids(), [1, 4]);
  const reads = createChatReads(next.db);
  assert.equal(reads.ready(key, Date.now() + 90000), 3);
  assert.deepEqual(reads.peek(key, Date.now() + 90000, 2, 4).map(row => row.id), [2, 4]);
  next.markRead(key, [1, 4]);
  assert.deepEqual(ids(), []);
  assert.equal(next.findPending(key, { test: () => true }), null);
});

test('pending scan excludes previous page and claim includes the matched row', (t) => {
  const { store } = fixture(t);
  const key = 'group:page';
  store.appendIncoming(key, { mid: 1, text: 'start' });
  store.db.exec(`WITH RECURSIVE seq(id) AS (SELECT 2 UNION ALL SELECT id+1 FROM seq WHERE id<505)
    INSERT INTO messages(chat_key,id,ts,text,state,mentions_self,available_at)
      SELECT 'group:page',id,id,'queued','pending',id=501,505-id FROM seq`);
  const seen = [];
  const hit = store.findPending(key, { test: row => { seen.push(row.id); return row.mentionsSelf; } });
  assert.equal(hit.id, 501);
  assert.deepEqual(seen, Array.from({ length: 501 }, (_, i) => i + 1));
  const lease = store.claimUnread(key, { fromId: hit.id, limit: 3 });
  assert.deepEqual(lease.messages.map(row => row.id), [501, 502, 503]);
  assert.equal(store.getChatMeta(key).unread, 505);
  assert.equal(store.unreadCount(key), 502);
});

test('queue read plans stay ordered and bounded, without query cache growth per chat', (t) => {
  const { store } = fixture(t);
  const plans = [];
  const reads = createChatReads({ prepare(sql) {
    if (sql.includes('ORDER BY id')) {
      const steps = store.db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...Array(sql.split('?').length - 1).fill(1));
      plans.push(steps.map(step => step.detail).join(' '));
    }
    return store.db.prepare(sql);
  } });
  for (let i = 0; i < 100; i++) {
    reads.peek('empty' + i, 1, i, 10);
    reads.pendingPage('empty' + i, 1, i);
  }
  assert.equal(plans.length, 3);
  for (const plan of plans) {
    assert.match(plan, /SEARCH messages USING (?:COVERING )?INDEX messages_ready_by_id/);
    assert.doesNotMatch(plan, /TEMP B-TREE|SCAN messages/);
  }
});

test('overview expires idle threads only after the in-flight queue clears', (t) => {
  const { store } = fixture(t);
  const key = 'group:thread';
  store.appendIncoming(key, { mid: 1, text: 'wait' }, { deferred: true });
  const thread = store.upsertConversationThread(key, { participantIds: ['a', 'b'] });
  store.db.exec('UPDATE conversation_threads SET expires_at=1');
  const meta = store.getChatMeta(key);
  assert.equal(meta.thread.threadId, thread.threadId);
  assert.equal(meta.thread.participantCount, 2);
  assert.equal(meta.unread, 0);
  store.finalizeDeferred(key, 1);
  assert.ok(store.getChatMeta(key).thread);
  store.markRead(key, [1]);
  assert.equal(store.getChatMeta(key).thread, null);
  assert.equal(store.db.prepare('SELECT state FROM conversation_threads').get().state, 'closed');
});
