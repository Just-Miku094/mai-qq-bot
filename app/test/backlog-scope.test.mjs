import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { ChatStore } from '../src/core/store.js';
import { backlogScope } from '../src/core/store-backlog.js';
import { markRecalled } from '../src/console/recall-sync.js';

const RESUME = 'resume-skip';
const ACTIVATE = 'activate-skip';
const G = 'group:1';
const P = 'private:2';
const noop = () => {};

function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'backlog-scope-'));
  const store = new ChatStore(0, { dataDir });
  t.after(() => {
    if (store.db.isOpen) store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return store;
}

function append(store, key, mid, opts) {
  return store.appendIncoming(key, { mid, ts: 100, text: 'fixture' }, opts).id;
}
function rows({ db }) {
  return db.prepare('SELECT chat_key,id,state,deferred_at,release_state,lease_id,available_at,attempts FROM messages ORDER BY chat_key,id').all();
}
function unchanged(store, action, scope) {
  const before = rows(store);
  let invoked = false;
  assert.throws(() => store.commitBacklog(action, scope, () => { invoked = true; }), { code: 'BACKLOG_STALE' });
  assert.equal(invoked, false);
  assert.deepEqual(rows(store), before);
  assert.equal(store.transactionDepth, 0);
  assert.equal(store.db.isTransaction, false);
}

for (const action of [RESUME, ACTIVATE]) {
  test(action + ' binds the action and both counts, even when empty', t => {
    const store = fixture(t);
    const scope = store.backlogScope(action);
    assert.deepEqual(scope, { pending: 0, deferred: 0, digest: scope.digest });
    assert.match(scope.digest, /^[a-f0-9]{64}$/);
    unchanged(store, action, null);
    unchanged(store, action, store.backlogScope(action === RESUME ? ACTIVATE : RESUME));
    unchanged(store, action, { ...scope, pending: 1 });
    unchanged(store, action, { ...scope, deferred: 1 });
    unchanged(store, action, { ...scope, digest: '' });
    let installed = 0;
    assert.deepEqual(store.commitBacklog(action, scope, () => { installed++; }), { pending: 0, deferred: 0 });
    assert.equal(installed, 1);
  });

  test(action + ' rejects equal-count swaps within one chat and across new chats', t => {
    const store = fixture(t);
    const a = append(store, G, 1);
    append(store, G, 2);
    const initial = store.backlogScope(action);
    store.markRead(G, [a]);
    const b = append(store, G, 3);
    const second = store.backlogScope(action);
    assert.equal(second.pending, initial.pending);
    unchanged(store, action, initial);
    store.markRead(G, [b]);
    append(store, P, 3);
    assert.equal(store.backlogScope(action).pending, initial.pending);
    unchanged(store, action, second);
  });

  test(action + ' rejects lease claim, release and same-id retry', t => {
    const store = fixture(t);
    append(store, G, 1);
    const before = store.backlogScope(action);
    const lease = store.claimUnread(G);
    const leased = store.backlogScope(action);
    assert.equal(leased.pending, 0);
    unchanged(store, action, before);
    store.failLease(lease.id, 'fixture', { delayMs: 0 });
    assert.equal(store.backlogScope(action).pending, 1);
    unchanged(store, action, leased);
    unchanged(store, action, before);
  });

  test(action + ' rejects a recalled row while preserving the same mid in another chat', t => {
    const store = fixture(t);
    append(store, G, 1, { deferred: action === ACTIVATE });
    append(store, P, 1);
    const scope = store.backlogScope(action);
    markRecalled(store, G, 1);
    unchanged(store, action, scope);
    assert.deepEqual(rows(store).map(r => r.state), ['acked', 'pending']);
  });

  test(action + ' changes exactly its own registered rows and installs under the same lock', t => {
    const store = fixture(t);
    const { db } = store;
    append(store, G, 1);
    const lease = store.claimUnread(G);
    store.beginSend(G, lease.id, {});
    append(store, G, 2);
    const delayed = append(store, G, 3);
    db.prepare('UPDATE messages SET available_at=? WHERE chat_key=? AND id=?').run(Date.now() + 90_000, G, delayed);
    const rich = append(store, G, 4, { deferred: true });
    append(store, G, 5, { deferred: true, recordOnly: true });
    append(store, P, 1);
    append(store, P, 2, { recordOnly: true });
    store.appendSelf(P, { mid: 3, ts: 120, text: 'fixture' });
    db.prepare("UPDATE messages SET state='pending' WHERE self=1").run();
    for (const state of ['held', 'failed']) {
      const id = append(store, P, 5 + (state === 'held' ? 1 : 0));
      db.prepare('UPDATE messages SET state=? WHERE chat_key=? AND id=?').run(state, P, id);
    }
    const before = rows(store);
    const outbox = store.outboxStats();
    const scope = store.backlogScope(action);
    assert.deepEqual(rows(store), before);
    assert.deepEqual(store.backlogScope(action), scope);
    const counts = action === RESUME ? { pending: 2, deferred: 0 } : { pending: 4, deferred: 2 };
    assert.deepEqual(scope, { ...counts, digest: scope.digest });
    let installed = 0;
    const result = store.commitBacklog(action, scope, () => {
      assert.equal(store.transactionDepth, 1);
      assert.equal(db.isTransaction, true);
      assert.deepEqual(rows(store).map(r => r.state), [
        'leased', 'acked', ...(action === RESUME ? ['pending', 'deferred', 'deferred'] : ['acked', 'acked', 'acked']),
        'acked', 'acked', action === RESUME ? 'pending' : 'acked', 'held', 'failed'
      ]);
      installed++;
    });
    assert.equal(installed, 1);
    assert.deepEqual(result, counts);
    assert.equal(store.hasLeasedRun(G), true);
    assert.deepEqual(store.outboxStats(), outbox);
    assert.deepEqual(rows(store)[0], before[0]);
    unchanged(store, action, scope);
    if (action === ACTIVATE) {
      for (const row of rows(store).slice(3, 5)) {
        assert.equal(row.deferred_at, 0);
        assert.equal(row.release_state, '');
      }
      assert.equal(store.updateDeferredMessage(G, rich, { text: 'late' }), 0);
      assert.equal(store.finalizeDeferred(G, rich), '');
    } else {
      assert.deepEqual(rows(store).slice(2, 5), before.slice(2, 5));
      assert.equal(store.finalizeDeferred(G, rich), 'pending');
    }
  });

  for (const fault of ['second chat', 'ignored update', 'install', 'commit']) {
    test(action + ' rolls back every chat on failure at ' + fault, t => {
      const store = fixture(t);
      append(store, G, 1);
      append(store, P, 1, { deferred: action === ACTIVATE });
      const before = rows(store);
      const scope = store.backlogScope(action);
      if (fault === 'second chat' || fault === 'ignored update') {
        const fail = fault === 'second chat' ? "RAISE(ABORT,'blocked update')" : 'RAISE(IGNORE)';
        store.db.exec("CREATE TEMP TRIGGER stop_update BEFORE UPDATE OF state ON main.messages WHEN OLD.chat_key='private:2' BEGIN SELECT "
          + fail + '; END;');
      }
      if (fault === 'commit') {
        store.db.exec('CREATE TEMP TABLE parents(id INTEGER PRIMARY KEY);'
          + 'CREATE TEMP TABLE children(id INTEGER REFERENCES parents(id) DEFERRABLE INITIALLY DEFERRED);'
          + 'CREATE TEMP TRIGGER fail_ack AFTER UPDATE OF state ON main.messages BEGIN INSERT INTO children VALUES (1); END;');
      }
      const expected = {
        'second chat': /blocked update/, 'ignored update': { code: 'BACKLOG_STALE' },
        'install': /cannot install/, 'commit': /FOREIGN KEY/
      };
      let installed = 0;
      assert.throws(() => store.commitBacklog(action, scope, () => {
        installed++;
        if (fault === 'install') throw new Error('cannot install');
      }), expected[fault]);
      assert.equal(installed, ['install', 'commit'].includes(fault) ? 1 : 0);
      assert.equal(store.db.isTransaction, false);
      assert.equal(store.transactionDepth, 0);
      assert.deepEqual(rows(store), before);
      assert.deepEqual(store.backlogScope(action), scope);
    });
  }
}

test('resume tests readiness at write lock acquisition, not before it', t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const store = fixture(t);
  append(store, G, 1);
  const due = append(store, G, 2);
  store.db.prepare('UPDATE messages SET available_at=? WHERE chat_key=? AND id=?').run(now + 1, G, due);
  const scope = store.backlogScope(RESUME);
  assert.equal(scope.pending, 1);
  const { exec } = store.db;
  t.mock.method(store.db, 'exec', function (sql) {
    const result = exec.call(this, sql);
    if (sql === 'BEGIN IMMEDIATE') now++;
    return result;
  });
  unchanged(store, RESUME, scope);
  assert.equal(store.backlogScope(RESUME).pending, 2);
});

test('activation binds deferred bookkeeping while resume only sees newly released work', t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const store = fixture(t);
  const id = append(store, G, 1, { deferred: true });
  const resume = store.backlogScope(RESUME);
  const active = store.backlogScope(ACTIVATE);
  now++;
  store.touchDeferred(G, id);
  unchanged(store, ACTIVATE, active);
  assert.deepEqual(store.backlogScope(RESUME), resume);
  const current = store.backlogScope(ACTIVATE);
  store.finalizeDeferred(G, id);
  unchanged(store, ACTIVATE, current);
  unchanged(store, RESUME, resume);
});

test('only top-level synchronous installation is accepted', t => {
  const store = fixture(t);
  append(store, G, 1);
  const scope = store.backlogScope(RESUME);
  const before = rows(store);
  for (const action of ['', 'constructor', '__proto__', [RESUME], null]) {
    assert.throws(() => store.backlogScope(action), TypeError);
    assert.throws(() => store.commitBacklog(action, scope, noop), TypeError);
  }
  for (const fn of [null, async () => {}, () => Promise.resolve(), () => ({ then: noop })]) {
    assert.throws(() => store.commitBacklog(RESUME, scope, fn), TypeError);
    assert.deepEqual(rows(store), before);
  }
  assert.throws(() => store.commitBacklog(RESUME, scope, () => {
    store.commitBacklog(RESUME, store.backlogScope(RESUME), noop);
  }), TypeError);
  assert.deepEqual(rows(store), before);
});

test('resume refuses overflow per chat, not per process, without building a million-row database', () => {
  const row = { state: 'pending', chat_key: G, identity: '[1]' };
  const other = { ...row, chat_key: P, identity: '[2]' };
  const synthetic = last => ({
    prepare: () => ({
      *iterate() {
        for (let i = 0; i < 1_000_000; i++) yield row;
        yield last;
      }
    })
  });
  assert.equal(backlogScope(synthetic(other), RESUME).pending, 1_000_001);
  assert.throws(() => backlogScope(synthetic(row), RESUME), { code: 'BACKLOG_LIMIT' });
});


test('the second connection sees the pre-commit snapshot but cannot replace the confirmed set', t => {
  const store = fixture(t);
  append(store, G, 1);
  append(store, P, 1, { deferred: true });
  const peer = new DatabaseSync(store.db.prepare('PRAGMA database_list').get().file);
  try {
    peer.exec('PRAGMA busy_timeout=0');
    const scope = store.backlogScope(ACTIVATE);
    const original = rows({ db: peer });
    store.commitBacklog(ACTIVATE, scope, () => {
      assert.deepEqual(rows({ db: peer }), original);
      assert.throws(() => peer.exec('BEGIN IMMEDIATE'), /locked/);
    });
    assert.deepEqual(rows({ db: peer }).map(r => r.state), ['acked', 'acked']);
  } finally {
    peer.close();
  }
});

test('the two previews use queue indices without sorting, and ignore unregistered chats and message content', t => {
  const store = fixture(t);
  append(store, G, 1);
  append(store, P, 1);
  store.db.prepare('DELETE FROM chats WHERE chat_key=?').run(P);
  const { prepare } = store.db;
  let preview;
  t.mock.method(store.db, 'prepare', function (sql) {
    preview = sql;
    return prepare.call(this, sql);
  });
  for (const [action, index] of [[RESUME, 'messages_ready_by_id'], [ACTIVATE, 'messages_queue_stats']]) {
    const scope = store.backlogScope(action);
    const plans = prepare.call(store.db, 'EXPLAIN QUERY PLAN ' + preview).all(...(action === RESUME ? [Date.now()] : []));
    assert.ok(plans.some(row => row.detail.includes(index)));
    assert.ok(plans.every(row => !row.detail.includes('TEMP B-TREE')));
    assert.equal(scope.pending, 1);
    store.db.prepare("UPDATE messages SET text=text || '!'").run();
    assert.deepEqual(store.backlogScope(action), scope);
  }
  store.commitBacklog(ACTIVATE, store.backlogScope(ACTIVATE), noop);
  assert.deepEqual(rows(store).map(r => r.state), ['acked', 'pending']);
});

test('binding preserves integer precision even for SQLite values above Number.MAX_SAFE_INTEGER', t => {
  const store = fixture(t);
  append(store, G, 1);
  const update = store.db.prepare('UPDATE messages SET ts=?');
  const wide = BigInt(Number.MAX_SAFE_INTEGER) + 1n;
  update.run(wide);
  const scope = store.backlogScope(RESUME);
  update.run(wide + 1n);
  unchanged(store, RESUME, scope);
});
