import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { ChatStore } from '../src/core/store.js';
import { openDatabase } from '../src/core/sqlite.js';
import { initializeSchema } from '../src/core/store-schema.js';
import { verifyBackupDatabases } from '../src/core/backup-verify.js';
import { IncidentPilotManager } from '../src/pilots/incident-pilot.js';
import { IdentityStore } from '../src/identity/identity-store.js';
import { RelationshipPilotStore } from '../src/pilots/relationship-pilot-store.js';
import { LivingMemoryStore } from '../src/living-memory/store.js';
import { MemorySearchIndex } from '../src/memory/memory-search.js';
import { fishBudget } from '../src/llm/fish-request.js';
import { createVideoTickets } from '../src/video/tickets.js';

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-verify-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const dataDir = path.join(base, 'data');
  const workDir = path.join(base, 'tmp');
  fs.mkdirSync(dataDir);
  fs.mkdirSync(workDir);
  const main = path.join(dataDir, 'messages.sqlite');
  function change(sql, name = main) {
    const db = openDatabase(name);
    try { db.exec(sql); } finally { db.close(); }
  }
  const db = openDatabase(main);
  try { initializeSchema({ db, transactionDepth: 0 }); } finally { db.close(); }
  function verify(opts = {}) {
    const result = verifyBackupDatabases(dataDir, { workDir, ...opts });
    assert.deepEqual(fs.readdirSync(workDir), []);
    return result;
  }
  return { dataDir, main, change, verify };
}

test('current empty schema, then all optional databases with synthetic data', async t => {
  const { dataDir, verify, change } = fixture(t);
  assert.deepEqual(verify(), { ok: true, count: 1, message: '' });
  assert.deepEqual(fs.readdirSync(dataDir), ['messages.sqlite']);
  new IdentityStore({ dataDir }).db.close();
  const pilot = new IncidentPilotManager({ dataDir, config: () => ({ incidentPilot: { enabled: true } }) });
  pilot.start();
  await pilot.stop();
  new RelationshipPilotStore({ dataDir }).db.close();
  assert.equal(verify().count, 4);
  const index = new MemorySearchIndex({ dataDir });
  assert.equal(index.stats([]).available, true);
  index.close();
  const file = path.join(dataDir, 'living-memory', 'living-memory.sqlite');
  new LivingMemoryStore({ file }).close();
  fishBudget(dataDir).start(100);
  assert.deepEqual(verify(), { ok: true, count: 7, message: '' });
  if (process.platform === 'linux') {
    const video = createVideoTickets({ dataDir });
    assert.equal(video.reserve({ chatKey: 'group:1', mid: '10' }), 'ok');
    video.close();
    assert.deepEqual(verify(), { ok: true, count: 8, message: '' });
    change('DELETE FROM keyring', path.join(dataDir, 'video-watch', 'tickets.sqlite'));
    assert.equal(verify().code, 'schema');
  }
  change('DROP TABLE memory_fact_refs', file);
  assert.equal(verify().code, 'schema');
});

test('known older schema before the recall and correction subsystem is read without migration', t => {
  const { main, change, verify } = fixture(t);
  change("DROP TRIGGER keep_recalled_message; DROP TABLE recalled_messages; DROP TABLE corrected_sources; DELETE FROM migrations WHERE name='corrected_sources'");
  const old = fs.readFileSync(main);
  assert.equal(verify().ok, true);
  assert.deepEqual(fs.readFileSync(main), old);
  change("INSERT INTO migrations VALUES('corrected_sources')");
  assert.equal(verify().code, 'schema');
});

for (const [label, sql] of [
  ['unknown version', 'PRAGMA user_version=32767'],
  ['new mandatory column', 'ALTER TABLE outbox ADD COLUMN mandatory TEXT NOT NULL'],
  ['removed receipt uniqueness', 'DROP INDEX effects_kind_idem'],
  ['partial receipt uniqueness', 'DROP INDEX effects_kind_idem; CREATE UNIQUE INDEX u ON effects(kind,idem_key) WHERE settled_at>0'],
  ['invalid lease constraint', "DROP INDEX one_lease_per_chat; CREATE UNIQUE INDEX one_lease_per_chat ON runs(chat_key) WHERE state='other'"],
  ['missing archive state', 'ALTER TABLE messages DROP COLUMN release_state'],
  ['missing recall marker', 'DROP TABLE recalled_messages'],
  ['wrong outbox', 'ALTER TABLE outbox RENAME COLUMN created_at TO other'],
  ['views are not tables', 'ALTER TABLE effects RENAME TO original; CREATE VIEW effects AS SELECT * FROM original'],
  ['wrong storage class', 'DROP TABLE runs; CREATE TABLE runs(id TEXT PRIMARY KEY,chat_key TEXT NOT NULL,state TEXT NOT NULL, expires_at BLOB NOT NULL,error TEXT); CREATE UNIQUE INDEX one_lease_per_chat ON runs(chat_key) WHERE state=\'leased\''],
  ['foreign key orphan', 'PRAGMA foreign_keys=OFF; CREATE TABLE child(k TEXT REFERENCES chats(chat_key)); INSERT INTO child VALUES(1)']
]) test('reject ' + label, t => {
  const { change, verify } = fixture(t);
  change(sql);
  assert.equal(verify().ok, false);
});

for (const name of ['messages.sqlite', 'fish-voice.sqlite', 'identity-pilot.sqlite', 'memory/search.sqlite',
  'living-memory/living-memory.sqlite', 'incident-pilot.sqlite', 'relationship-pilot.sqlite', 'video-watch/tickets.sqlite']) {
  test('wrong but physically healthy SQLite rejected at ' + name, t => {
    const { dataDir, change, verify } = fixture(t);
    const file = path.join(dataDir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.rmSync(file, { force: true });
    change('CREATE TABLE t(x)', file);
    assert.equal(verify().code, 'schema');
  });
}

test('pre-picture-note archive validates and starts once in a separate clone', t => {
  const { dataDir, main, verify, change } = fixture(t);
  change("DROP TRIGGER keep_recalled_message; DROP TABLE recalled_messages; DROP TABLE corrected_sources; DELETE FROM migrations WHERE name='corrected_sources'; DROP TRIGGER clear_changed_picture_notes; DROP TABLE picture_notes");
  const bytes = fs.readFileSync(main);
  assert.equal(verify().ok, true);
  const clone = path.join(dataDir, '..', 'legacy');
  fs.cpSync(dataDir, clone, { recursive: true });
  const store = new ChatStore(0, { dataDir: clone });
  store.appendIncoming('group:1', { text: 'fixture', mid: '1' });
  store.close();
  assert.equal(verifyBackupDatabases(clone).ok, true);
  assert.deepEqual(fs.readFileSync(main), bytes);
});

test('message primary key order and full unique mid index are mandatory', t => {
  const { change, main, verify } = fixture(t);
  const db = openDatabase(main);
  const sql = db.prepare("SELECT sql FROM sqlite_schema WHERE name='messages'").get().sql;
  db.close();
  for (const altered of [sql.replace('PRIMARY KEY (chat_key, id)', 'PRIMARY KEY (id, chat_key)'), sql.replace(', UNIQUE (chat_key, mid)', '')]) {
    assert.notEqual(altered, sql);
    change('PRAGMA foreign_keys=OFF; DROP TABLE messages; ' + altered);
    assert.equal(verify().ok, false);
  }
});

test('no mutation, no auxiliary files, no fallback to main when the committed WAL is corrupt', t => {
  const { main, dataDir, verify } = fixture(t);
  const db = openDatabase(main);
  const wal = main + '-wal';
  try {
    db.exec("PRAGMA wal_autocheckpoint=0; INSERT INTO migrations VALUES('group_1.json')");
    const file = path.join(dataDir, 'messages', 'group_1.json');
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, '{bad');
    const clone = path.join(path.dirname(main), '..', 'clone');
    fs.cpSync(dataDir, clone, { recursive: true });
    const snap = () => ['', '-wal', '-shm'].map(ext => fs.readFileSync(main + ext));
    const bytes = snap();
    assert.equal(verify().ok, true);
    assert.deepEqual(snap(), bytes);
    const copy = path.join(clone, 'messages.sqlite');
    fs.rmSync(copy + '-shm');
    assert.equal(verifyBackupDatabases(clone).ok, true);
    assert.equal(fs.existsSync(copy + '-shm'), false);
    const body = fs.readFileSync(wal);
    body[body.length - 1] ^= 1;
    fs.writeFileSync(copy + '-wal', body);
    assert.equal(verifyBackupDatabases(clone).ok, false);
    fs.truncateSync(copy + '-wal', body.length - 1);
    assert.equal(verifyBackupDatabases(clone).ok, false);
    fs.rmSync(copy + '-wal');
    assert.equal(verifyBackupDatabases(clone).code, 'legacy');
  } finally { db.close(); }
});

test('unregistered legacy JSON checked, imported once by actual startup only, then ignored', t => {
  const { dataDir, main, verify } = fixture(t);
  const file = path.join(dataDir, 'messages', 'private_1.json');
  fs.mkdirSync(path.dirname(file));
  for (const bad of ['{', '[]', '{"chatKey":"private:2","messages":[]}', '{"messages":[null]}',
    '{"messages":[{}]}', '{"messages":[{"text":7}]}', '{"messages":[{"text":"x","chatKey":"group:2"}]}']) {
    fs.writeFileSync(file, bad);
    assert.equal(verify().code, 'legacy');
  }
  fs.writeFileSync(file, '\uFEFF{"messages":[{"text":"ok","mid":1,"read":true}]}');
  const before = fs.readFileSync(main);
  assert.equal(verify().ok, true);
  assert.deepEqual(fs.readFileSync(main), before);
  for (let i = 0; i < 2; i++) {
    const store = new ChatStore(0, { dataDir });
    assert.equal(store.getChatMeta('private:1').total, 1);
    store.close();
    fs.writeFileSync(file, '{');
    assert.equal(verify().ok, true);
  }
});

test('strict file boundary, known maintenance marker, hidden files, optional paths and sidecars', t => {
  const { dataDir, main, verify } = fixture(t);
  fs.writeFileSync(path.join(dataDir, '.auto-update.guard.sqlite'), '');
  assert.equal(verify().count, 1);
  for (const name of ['.hidden/bad.sqlite', 'bad.sqlite-wal', 'bad.sqlite-shm', 'bad.sqlite-journal',
    'messages.sqlite-journal', 'messages.sqlite-shm', 'fish-voice.sqlite']) {
    const f = path.join(dataDir, name);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, '');
    assert.equal(verify().ok, false);
    fs.unlinkSync(f);
  }
  fs.mkdirSync(path.join(dataDir, 'video-watch'));
  assert.equal(verify().ok, false);
  fs.rmdirSync(path.join(dataDir, 'video-watch'));
  const bytes = fs.readFileSync(main);
  fs.appendFileSync(main, Buffer.alloc(4096));
  assert.equal(verify().ok, false);
  fs.writeFileSync(main, Buffer.concat([bytes, Buffer.alloc(1)]));
  assert.equal(verify().ok, false);
  fs.truncateSync(main);
  assert.equal(verify().ok, false);
});

test('inspection error and bounded cancellation cannot turn into a partial pass', t => {
  const { dataDir, verify } = fixture(t);
  for (const code of ['timeout', 'cancelled', 'ENOSPC']) {
    let checks = 0;
    const result = verify({ check() { if (++checks === 4) throw Object.assign(new Error('synthetic'), { code }); } });
    assert.equal(result.code, code === 'ENOSPC' ? 'space' : code);
    assert.equal(JSON.stringify(result).includes('synthetic'), false);
  }
  fs.mkdirSync(path.join(dataDir, ...Array(33).fill('sub')), { recursive: true });
  assert.equal(verify().ok, false);
});
