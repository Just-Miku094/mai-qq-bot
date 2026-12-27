import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { ChatStore } from '../src/core/store.js';

function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'store-contract-'));
  const store = new ChatStore(0, { dataDir });
  t.after(() => {
    if (store.db.isOpen) store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return store;
}

// Existing callers also wrap methods on the prototype. Group by required arguments,
// allowing new methods without letting an existing one disappear or change shape.
test('ChatStore retains callable prototype contracts and default argument boundaries', () => {
  const methods = [
    `releaseStaleDeferred listChats outboxStats queueStats close recoverExpired failLeasedRunsAtStartup
     pruneRuns pruneOutbox maintain autoReleaseResolvedHeld unknownSummaryAll markStaleSendingUnknown
     ageStaleSending expireConversationThreads commitLifecycleRun personChatIndex ensureIdentityLookupIndex identityActivityRows`,
    `setMaxPerChat setSynchronous getChatMeta heldCount unreadCount peekUnread markAllRead keepLatestPending
     drainUnread hasLeasedRun claimUnread ackLease completeRun hasEffects hasUncertainEffects retryFailed resolveHeld
     listUnknownOperations unknownSummary reconcileUnknownRows finishSend getConversationThread upsertConversationThread
     updateLifecycleThread armLifecycleRollover closeConversationThread getThreadTurns latestThreadCheckpoint
     lastSelfMessageAt recent firstMessageId activeMembers memberNames memberNameHistory`,
    `appendIncoming appendSelf getMessage updateDeferredMessage touchDeferred finalizeDeferred dropDeferredMessage
     somePending findPending markRead absorbPendingIntoLease failLease reconcileUnknownOperation autoReleaseStaleUnknown
     recentBySender hasSelfSince deliverySource findByMid findByLocalId updateByMid memberByName hasParticipant
     friendEligibilityMetrics friendReviewHistory`,
    'beginSend appendThreadTurns',
    'appendThreadCheckpoint'
  ];
  assert.equal(ChatStore.length, 0);
  methods.forEach((group, arity) => {
    for (const name of group.split(/\s+/)) {
      const d = Object.getOwnPropertyDescriptor(ChatStore.prototype, name);
      assert.equal(typeof d?.value, 'function', name);
      assert.equal(d.value.name, name);
      assert.equal(d.value.length, arity, name);
      assert.ok(!d.enumerable && d.writable && d.configurable, name);
    }
  });
});

test('ChatStore shares one connection across bootstrap, queues, history and optional identity indices', t => {
  const handles = new Set();
  for (const key of ['exec', 'prepare', 'close']) {
    const original = DatabaseSync.prototype[key];
    t.mock.method(DatabaseSync.prototype, key, function (...args) {
      handles.add(this);
      return Reflect.apply(original, this, args);
    });
  }
  const store = fixture(t);
  const { db } = store;
  const key = 'group:7';
  const indices = () => db.prepare(`SELECT name FROM sqlite_schema WHERE type='index'
    AND name IN ('messages_sender_time','messages_chat_sender_time','messages_chat_target_time')`).all();
  assert.equal(indices().length, 0);
  const msg = store.appendIncoming(key, { mid: 1, senderId: '2', text: 'first' }, { deferred: true });
  store.finalizeDeferred(key, msg.id);
  assert.equal(store.getChatMeta(key).unread, 1);
  assert.equal(store.recent(key)[0].id, msg.id);
  assert.ok(store.hasParticipant(key, '2'));
  store.ensureIdentityLookupIndex();
  store.ensureIdentityLookupIndex();
  assert.equal(indices().length, 3);
  const lease = store.claimUnread(key);
  const op = store.beginSend(key, lease.id, {});
  store.finishSend(op, { outcome: 'unknown' });
  assert.equal(store.heldCount(key), 1);
  store.close();
  assert.equal(db.isOpen, false);
  assert.equal(handles.size, 1);
  assert.ok(handles.has(db));
});

test('a deferred COMMIT failure restores the lease, sent evidence, thread and checkpoint together', t => {
  const store = fixture(t);
  const { db } = store;
  const chatKey = 'group:9';
  store.appendIncoming(chatKey, { mid: 1, text: 'first' });
  const { id } = store.claimUnread(chatKey);
  const sent = store.beginSend(chatKey, id, {});
  store.finishSend(sent, { messageId: 2 });
  // SQLite checks this reference only after nested store operations have returned.
  db.exec(`CREATE TEMP TABLE parents(id INTEGER PRIMARY KEY);
    CREATE TEMP TABLE children(id INTEGER REFERENCES parents(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TEMP TRIGGER reject_checkpoint AFTER INSERT ON main.thread_checkpoints
    BEGIN INSERT INTO children VALUES (1); END;`);
  const commit = () => store.commitLifecycleRun({ chatKey, leaseId: id, runId: id,
    checkpointState: { marker: 'fixture' }, sourceMessageIds: [1] });
  assert.throws(commit, /FOREIGN KEY constraint failed/);
  assert.equal(store.transactionDepth, 0);
  assert.equal(db.isTransaction, false);
  assert.equal(store.getMessage(chatKey, 1).state, 'leased');
  assert.ok(store.hasLeasedRun(chatKey));
  assert.equal(db.prepare('SELECT state FROM outbox WHERE id=?').get(sent).state, 'sent');
  assert.equal(store.getConversationThread(chatKey), null);
  assert.equal(store.latestThreadCheckpoint(chatKey), null);
  db.exec('DROP TRIGGER reject_checkpoint');
  assert.equal(commit().acknowledged, 1);
  assert.equal(store.getMessage(chatKey, 1).state, 'acked');
  assert.equal(store.latestThreadCheckpoint(chatKey).runId, id);
  assert.equal(db.prepare('SELECT 1 FROM outbox WHERE id=?').get(sent), undefined);
});

test('an automatic SQLite rollback keeps the primary error and leaves the next append usable', t => {
  const store = fixture(t);
  store.db.exec(`CREATE TEMP TRIGGER refuse_release BEFORE UPDATE OF release_state ON main.messages
    BEGIN SELECT RAISE(ROLLBACK, 'fixture rollback'); END;`);
  const append = () => store.appendIncoming('private:4', { mid: 1, text: 'sample' }, { deferred: true });
  assert.throws(append, err => err.message.includes('fixture rollback') && err.cause instanceof Error);
  assert.equal(store.transactionDepth, 0);
  assert.deepEqual(store.listChats(), []);
  store.db.exec('DROP TRIGGER refuse_release');
  assert.equal(append().id, 1);
});

test('blocked deferred content stays redacted when deletion fails and recovery releases it', t => {
  const store = fixture(t);
  const key = 'group:3';
  const { id } = store.appendIncoming(key, {
    mid: 9, text: 'blocked', reply: { id: 2 }, media: [{ type: 'image' }]
  }, { deferred: true });
  store.db.exec(`CREATE TEMP TRIGGER refuse_delete BEFORE DELETE ON main.messages
    BEGIN SELECT RAISE(ABORT, 'fixture delete'); END;`);
  assert.throws(() => store.dropDeferredMessage(key, id), /fixture delete/);
  assert.equal(store.getChatMeta(key).total, 1);
  store.releaseStaleDeferred();
  const row = store.getMessage(key, id);
  assert.equal(row.text, '[内容已拦截]');
  assert.equal(row.reply, null);
  assert.deepEqual(row.media, []);
  assert.equal(row.state, 'acked');
  assert.equal(store.unreadCount(key), 0);
});

test('the ChatStore entry and its storage modules stay within 600 lines each', () => {
  const core = new URL('../src/core/', import.meta.url);
  const modules = fs.readdirSync(core).filter(name => /^store(?:-.+)?\.js$/.test(name));
  assert.ok(modules.includes('store.js'));
  for (const name of modules) {
    const source = fs.readFileSync(new URL(name, core), 'utf8');
    const lines = source.split('\n').length - Number(source.endsWith('\n'));
    assert.ok(lines <= 600, name + ' has ' + lines + ' lines');
  }
});
