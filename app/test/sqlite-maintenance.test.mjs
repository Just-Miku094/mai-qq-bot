import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { openDatabase } from '../src/core/sqlite.js';
import { maintainSqlite } from '../src/core/sqlite-maintenance.js';

function fixture(t, wal = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-maintenance-'));
  const file = path.join(dir, 'test.sqlite');
  let db, peer;
  t.after(() => {
    if (peer?.isOpen) peer.close();
    if (db?.isOpen) db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  db = openDatabase(file);
  if (wal) db.exec('PRAGMA journal_mode=WAL');
  db.exec(`
    PRAGMA busy_timeout=4000;
    PRAGMA analysis_limit=37;
    CREATE TABLE t (id INTEGER PRIMARY KEY);
    INSERT INTO t VALUES (1);
  `);
  peer = openDatabase(file);
  return { db, peer, file };
}

function settings(db) {
  return ['busy_timeout', 'journal_mode', 'synchronous', 'foreign_keys', 'analysis_limit']
    .map(key => db.prepare(`PRAGMA ${key}`).get());
}

for (const lock of ['reader', 'writer']) {
  test(`WAL ${lock} contention returns immediately, preserves settings and recovers`, (t) => {
    const { db, peer, file } = fixture(t);
    const before = settings(db);
    if (lock === 'reader') {
      peer.exec('BEGIN; SELECT id FROM t');
      db.exec('INSERT INTO t VALUES (2)');
    } else {
      peer.exec('BEGIN IMMEDIATE; INSERT INTO t VALUES (2)');
    }
    const start = performance.now();
    const result = maintainSqlite(db);
    assert.ok(performance.now() - start < 2000, 'must not wait for the 4 second timeout');
    assert.equal(result.checkpointed, false);
    assert.equal(result.checkpointSkipped, undefined);
    assert.deepEqual(settings(db), before);
    assert.equal(peer.isTransaction, true);
    assert.ok(fs.statSync(file + '-wal').size > 0);
    peer.exec('COMMIT');
    assert.deepEqual(maintainSqlite(db), { checkpointed: true, optimized: true });
    assert.equal(fs.statSync(file + '-wal').size, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM t').get().n, 2);
    assert.deepEqual(settings(db), before);
  });
}

test('non-WAL skips checkpoint without changing journal mode or timeout', (t) => {
  const { db } = fixture(t, false);
  db.exec('PRAGMA busy_timeout=0');
  const before = settings(db);
  assert.deepEqual(maintainSqlite(db), {
    checkpointed: false, optimized: true, checkpointSkipped: true
  });
  assert.deepEqual(settings(db), before);
});

test('maintenance leaves a caller transaction untouched and tolerates closed handles', (t) => {
  const { db } = fixture(t);
  const before = settings(db);
  db.exec('BEGIN; INSERT INTO t VALUES (2)');
  const skipped = { checkpointed: false, optimized: false };
  assert.deepEqual(maintainSqlite(db), skipped);
  assert.deepEqual(settings(db), before);
  db.exec('ROLLBACK');
  assert.equal(db.prepare('SELECT count(*) AS n FROM t').get().n, 1);
  db.close();
  assert.deepEqual(maintainSqlite(db), skipped);
});

test('failure in either operation preserves the independent result and restores lock timeout', (t) => {
  const { db } = fixture(t);
  const before = settings(db);
  for (const failCheckpoint of [true, false]) {
    const handle = {
      prepare(sql) {
        if (failCheckpoint && sql.includes('wal_checkpoint')) throw new Error('checkpoint failed');
        return db.prepare(sql);
      },
      exec(sql) {
        if (!failCheckpoint && sql.includes('optimize')) throw new Error('optimize failed');
        db.exec(sql);
      }
    };
    assert.deepEqual(maintainSqlite(handle), {
      checkpointed: !failCheckpoint, optimized: failCheckpoint
    });
    assert.deepEqual(settings(db), before);
  }
});
