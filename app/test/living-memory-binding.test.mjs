import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = mkdtempSync(join(tmpdir(), 'fact-bind-'));
process.env.QQ_AGENT_DATA_DIR = root;
after(() => rmSync(root, { recursive: true, force: true }));
const { ChatStore } = await import('../src/core/store.js');
const { openDatabase } = await import('../src/core/sqlite.js');
const { formatQuoteRef } = await import('../src/core/util.js');
const { DEFAULT_CONFIG, setRuntimeConfig } = await import('../src/core/config.js');
const { LivingMemoryStore } = await import('../src/living-memory/store.js');
const { LivingMemoryService } = await import('../src/living-memory/service.js');
const { LivingMemoryRuntime } = await import('../src/living-memory/runtime.js');
const { sourceRef, readSource } = await import('../src/living-memory/fact-source.js');
const { markRecalled } = await import('../src/console/recall-sync.js');
const chatKey = 'group:3';
const one = '纸船展改在南馆。';
const two = '织灯展移到东街。';
const other = '我去倒杯水。';
const person = { senderId: '4', senderName: '阿晴' };
const raw = { type: 'fact', scopeKey: chatKey, participants: [person.senderName], summary: one, content: one };
const account = structuredClone(DEFAULT_CONFIG);
Object.assign(account.api, { provider: '', apiFormat: 'openai', model: 'fixture', baseUrl: 'http:' + '//127.0.0.1:1' });
setRuntimeConfig(account);

function fixture(t, passive = true) {
  const dataDir = mkdtempSync(join(root, 'tmp-'));
  const file = join(dataDir, 'cards.db');
  const messageStore = new ChatStore(0, { dataDir });
  const service = new LivingMemoryService({ file, embedder: { ready: () => false } });
  const { store } = service;
  const cfg = { livingMemory: { enabled: true, mode: 'active', captureAllMessages: passive,
    captureMinMessages: 60, captureIdleMs: 600000 } };
  const runtime = new LivingMemoryRuntime({ service, getConfig: () => cfg, dataDir, messageStore });
  const original = globalThis.fetch;
  const calls = [];
  let reply = () => [raw];
  globalThis.fetch = async (_url, init) => {
    calls.push(init.body);
    const content = JSON.stringify(await reply());
    return Response.json({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] });
  };
  t.after(async () => { globalThis.fetch = original; await runtime.drain(); messageStore.close(); });
  const write = (mid, text, extra, opts = { recordOnly: true }, key = chatKey) =>
    messageStore.appendIncoming(key, { mid, ...person, text, ...extra }, opts);
  const capture = message => runtime.captureIncoming({ chatKey, message });
  const save = (data, rows = []) => service.upsertMemory({ ...raw, ...data }, {
    messageStore, sourceRefs: rows.map(row => sourceRef(messageStore, row.chatKey, row))
  });
  const byField = (card, field) => store.factBindings(card).filter(item => item.field === field);
  return { file, messageStore, service, store, runtime, calls, capture, write, save, byField,
    answer: fn => { reply = fn; }, flush: () => runtime.flush(chatKey) };
}

test('facts bind only exact independent statements, with local offsets and no raw copy in the side table', async t => {
  const { store, write, save, byField, messageStore } = fixture(t);
  const a = write(1, other + one), b = write(2, two);
  const card = await save({ content: one + two, keyFacts: [two, '南馆关闭。'] }, [a, b]);
  const [first, second] = byField(card, 'content');
  assert.deepEqual([first.text, second.text], [one, two]);
  assert.deepEqual(byField(card, 'keyFacts').map(f => f.text), [two]);
  const ref = first.refs[0];
  assert.equal(ref.start, other.length);
  assert.equal(readSource(messageStore, ref), one);
  assert.equal(readSource(messageStore, { ...ref, end: ref.end - 1 }), '');
  const values = store.db.prepare('SELECT * FROM memory_fact_refs').all();
  assert.equal(values.length, 4);
  assert.doesNotMatch(JSON.stringify(values), /纸船|织灯|倒杯/);
  assert.doesNotMatch(JSON.stringify(card), /_factVersion|projectionRefs|sourceRefs|digest/);
  assert.equal(store.invalidateFacts(chatKey, a.mid), 2);
  assert.equal(store.invalidateFacts(chatKey, a.mid), 0);
  assert.deepEqual(byField(card, 'content').map(f => f.text), [two]);
  assert.match(store.db.prepare('EXPLAIN QUERY PLAN UPDATE memory_fact_refs SET revoked=1 WHERE chat_key=? AND mid=? AND revoked=0')
    .all(chatKey, '1').map(r => r.detail).join(' '), /idx_fact_reverse/);
});

test('same field has independent alternatives; changing one field never reuses a neighboring source', async t => {
  const { save, write, store, byField } = fixture(t);
  const a = write(-7, one), b = write(2, one), c = write(3, two);
  const first = await save({ keyFacts: [two] }, [a, c]);
  const second = await save({ keyFacts: [other] }, [b]);
  assert.equal(first.id, second.id);
  assert.deepEqual(byField(second, 'summary')[0].refs.map(r => r.mid).sort(), ['-7', '2']);
  assert.deepEqual(byField(second, 'keyFacts').map(r => r.text), [two]);
  assert.equal(store.invalidateFacts(chatKey, '-7'), 2);
  const edit = await save({ id: second.id, content: other, keyFacts: [two] });
  assert.deepEqual(byField(edit, 'summary')[0].refs.map(r => r.mid), ['2']);
  assert.deepEqual(byField(edit, 'content'), []);
  assert.deepEqual(store.factBindings(second), []);
  const next = await save({ id: second.id, participants: ['另一个人'] });
  assert.deepEqual(store.factBindings(next), []);
});

test('an editor cannot grant authority with model-supplied refs, names, reply text, unsupported digits or mixed scopes', async t => {
  const { write, save, store, messageStore } = fixture(t);
  const people = [write(1, one), write(2, one, { senderId: '5' })];
  const foreign = write(1, one, {}, undefined, 'group:7');
  const fake = sourceRef(messageStore, chatKey, people[0]);
  const a = await save({ id: 'a', source: { sourceRefs: [fake], projectionRefs: [fake], _factVersion: 9 } });
  assert.deepEqual(store.factBindings(a), []);
  assert.deepEqual(a.source, {});
  assert.deepEqual(store.factBindings(await save({ id: 'b' }, [foreign])), []);
  assert.deepEqual(store.factBindings(await save({ id: 'c' }, people)), []);
  const left = await save({}, [people[0]]);
  const right = await save({}, [people[1]]);
  assert.notEqual(left.id, right.id);
  assert.equal(store.invalidateFacts('group:7', 1), 0);
  const reply = { messageId: '1', sender: '木木', text: one };
  const q = write(3, formatQuoteRef(reply) + ' ' + other, { reply });
  for (const row of [q, write(4, '他说：“' + one + '”'), write(5, '[合并转发]' + one), write(6, one.slice(0, -1) + '？'),
    write(7, '并没有' + one), write(8, one, { senderId: '' })]) {
    const card = await save({ id: 'case-' + row.id }, [row]);
    assert.deepEqual(store.factBindings(card), []);
  }
  const numeric = await save({ summary: '南馆限流三十人。', content: '南馆票价 68 元。' }, [write(9, '北馆票价 68 元。')]);
  assert.deepEqual(store.factBindings(numeric), []);
  assert.equal(store.factCandidates(numeric, '南馆票价 68 元。').length, 1);
  assert.equal(store.factCandidates(numeric, '南馆票价 69 元。').length, 0);
});

test('injected side-table failure rolls back the entire card and its revision, including nested transactions', async t => {
  const { store, write, save } = fixture(t);
  const db = store.db;
  const a = write(1, one), b = write(2, two);
  const prior = await save({}, [a]);
  db.exec("CREATE TEMP TRIGGER reject_fact BEFORE INSERT ON memory_fact_refs BEGIN SELECT RAISE(ABORT,'reject fixture'); END");
  db.exec('BEGIN IMMEDIATE');
  await assert.rejects(save({ id: prior.id, content: two }, [a, b]), /reject fixture/);
  await assert.rejects(save({ id: 'missing' }, [a]), /reject fixture/);
  db.exec('COMMIT');
  assert.deepEqual(store.getMemory(prior.id), prior);
  assert.equal(store.getMemory('missing'), null);
  assert.equal(db.prepare('SELECT count(*) n FROM memory_versions').get().n, 1);
  assert.equal(store.factBindings(prior).length, 2);
  db.exec('DROP TRIGGER reject_fact');
  const current = await save({ id: prior.id, content: two }, [a, b]);
  assert.equal(db.prepare('SELECT version FROM memory_fact_heads').get().version, 2);
  assert.equal(store.factBindings(current).length, 2);
  store.removeMemory(current.id);
  assert.equal(db.prepare('SELECT count(*) n FROM memory_fact_refs').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM memory_fact_heads').get().n, 0);
});

test('message withdrawal survives a second writer, side-table repair is bounded and idempotent', async t => {
  const { file, store, write, save, runtime, messageStore } = fixture(t);
  runtime.startFactRepair();
  const a = write(1, one);
  const prior = await save({}, [a]);
  const otherDB = openDatabase(file);
  const timeout = () => store.db.prepare('PRAGMA busy_timeout').get().timeout;
  const before = timeout();
  try {
    otherDB.exec('BEGIN IMMEDIATE');
    assert.ok(markRecalled(messageStore, chatKey, 1));
    assert.throws(() => store.invalidateFacts(chatKey, 1), /locked|busy/i);
    assert.equal(timeout(), before);
    assert.equal(store.factBindings(prior).length, 2);
    assert.equal(readSource(messageStore, store.factBindings(prior)[0].refs[0]), '');
    await assert.rejects(save({ id: prior.id, content: two }), /locked|busy/i);
    assert.equal(timeout(), before);
  } finally { otherDB.close(); }
  const page = store.repairFacts(messageStore, { limit: 1 });
  assert.equal(page.invalidated, 1);
  assert.equal(page.done, false);
  assert.equal(store.repairFacts(messageStore, { cursor: page.cursor }).invalidated, 1);
  assert.equal(store.repairFacts(messageStore).invalidated, 0);
  assert.deepEqual(store.factBindings(prior), []);
});

test('legacy read-only views require no migration, removed tables cannot unlock managed cards', async t => {
  const { file, store, write, save } = fixture(t);
  const legacy = store.upsertMemory(raw);
  const managed = await save({ id: 'managed' }, [write(1, one)]);
  store.db.exec('DROP TABLE memory_fact_refs; DROP TABLE memory_fact_heads');
  const db = openDatabase(file, { readOnly: true });
  try {
    const old = Object.assign(Object.create(LivingMemoryStore.prototype), { db });
    assert.equal(old.factBindings(legacy), null);
    assert.equal(old.factCandidates(legacy, '12'), null);
    assert.deepEqual(old.factBindings(managed), []);
    assert.equal(db.prepare('SELECT total_changes() n').get().n, 0);
  } finally { db.close(); }
});

test('prune and reopen do not break live provenance or revive missing messages', async t => {
  const { file, messageStore, service, store, write, save, runtime } = fixture(t);
  const { id } = service.recordTurn({ scopeKey: chatKey, payload: { lines: [] } });
  const card = await save({ source: { turnIds: [id] } }, [write(1, one)]);
  store.db.exec('UPDATE turns SET created_at=1');
  store.pruneExpired();
  assert.equal(store.db.prepare('SELECT count(*) n FROM turns').get().n, 0);
  runtime.stop();
  const next = new LivingMemoryStore({ file });
  try {
    assert.equal(readSource(messageStore, next.factBindings(card)[0].refs[0]), one);
    messageStore.db.exec('DELETE FROM messages');
    write(1, one);
    assert.equal(next.repairFacts(messageStore).invalidated, 2);
    assert.deepEqual(next.factBindings(card), []);
  } finally { next.close(); }
});

for (const passive of [true, false]) {
  test('capture removes quoted material, keeps refs off the wire and checks model claims (' + passive + ')', async t => {
    const { runtime, write, capture, calls, answer, flush, store, byField } = fixture(t, passive);
    const reply = { sender: '木木', messageId: '17', text: two };
    const row = write(9, formatQuoteRef(reply) + ' ' + one, { reply });
    if (passive) capture(row);
    else runtime.captureTurn({ chatKey, triggerEntries: [row], sent: [{ text: other }] });
    answer(() => [{ ...raw, keyFacts: [two, other], source: { mid: '17', turnIds: ['fake'] } }]);
    assert.equal((await flush()).created, 1);
    assert.equal(calls.length, 1);
    assert.match(calls[0], /纸船展/);
    assert.doesNotMatch(calls[0], /织灯展|digest|projectionRefs|sourceRefs|beforeRequest|_factVersion/);
    const card = store.listMemories({ scopeKeys: [chatKey] }).entries[0];
    assert.equal(byField(card, 'summary')[0].refs[0].mid, '9');
    assert.deepEqual(byField(card, 'keyFacts'), []);
    assert.deepEqual(card.source.turnIds.length, 1);
    assert.notEqual(card.source.turnIds[0], 'fake');
    assert.doesNotMatch(store.db.prepare('SELECT payload_json FROM turns').get().payload_json, /织灯展|digest|sourceRefs/);
  });
}

test('no extraction for a failed capture, a withdrawn user, a missing row, or a pending-only batch', async t => {
  const { service, write, capture, flush, calls, messageStore, runtime } = fixture(t);
  const prior = service.recordTurn;
  service.recordTurn = () => { throw new Error('fixture'); };
  capture(write(1, one));
  service.recordTurn = prior;
  capture(write(2, two));
  markRecalled(messageStore, chatKey, 2);
  capture({ ...write(3, one), id: 999 });
  capture(write(4, other, {}, { deferred: true }));
  assert.equal((await flush()).created, 0);
  assert.equal(calls.length, 0);
  assert.equal(runtime.pending.get(chatKey).length, 1);
  messageStore.finalizeDeferred(chatKey, 4, { state: 'acked' });
  assert.equal((await flush()).created, 1);
  assert.equal(calls.length, 1);
  assert.doesNotMatch(calls[0], /纸船展|织灯展/);
  assert.match(calls[0], /倒杯水/);
});

test('withdrawal during extraction cancels the stale response and retries only still-live lines', async t => {
  const { capture, write, flush, answer, messageStore, calls, store } = fixture(t);
  capture(write(1, one));
  capture(write(2, two));
  answer(() => { markRecalled(messageStore, chatKey, 1); return [raw]; });
  assert.equal((await flush()).created, 0);
  assert.equal(store.stats().total, 0);
  answer(() => [{ ...raw, content: two, summary: two }]);
  assert.equal((await flush()).created, 1);
  assert.equal(calls.length, 2);
  assert.doesNotMatch(calls[1], /纸船展/);
  assert.match(calls[1], /织灯展/);
  assert.equal(store.factBindings(store.listMemories({ scopeKeys: [chatKey] }).entries[0])[0].refs[0].mid, '2');
});

for (const mode of ['released', 'held', 'withdrawn']) {
  test('capture retries a busy local transaction only, with fresh proof: ' + mode, async t => {
    const { store, capture, write, flush, calls, file, messageStore } = fixture(t);
    capture(write(1, one));
    const otherWriter = openDatabase(file);
    otherWriter.exec('BEGIN IMMEDIATE');
    const insert = store.upsertMemory.bind(store);
    let attempts = 0;
    store.upsertMemory = (...args) => {
      attempts++;
      try { return insert(...args); } catch (error) {
        if (attempts === 1 && mode !== 'held') {
          setTimeout(() => {
            otherWriter.close();
            if (mode === 'withdrawn') markRecalled(messageStore, chatKey, 1);
          }, 0);
        }
        throw error;
      }
    };
    try {
      const { created } = await flush();
      assert.equal(calls.length, 1);
      assert.equal(attempts, mode === 'withdrawn' ? 1 : 2);
      assert.equal(created, mode === 'released' ? 1 : 0);
      const count = name => store.db.prepare('SELECT count(*) AS n FROM ' + name).get().n;
      assert.equal(count('memory_versions'), created);
      assert.equal(count('memory_fact_refs'), created * 2);
      assert.equal(count('memories'), created);
    } finally {
      if (otherWriter.isOpen) otherWriter.close();
    }
  });
}

test('capture does not replay a committed card after vector state contention or retry a generic error', async t => {
  const { store, capture, write, flush, calls } = fixture(t);
  let attempts = 0;
  const insert = store.upsertMemory.bind(store);
  store.upsertMemory = (...args) => {
    attempts++;
    if (attempts > 1) throw new Error('database is locked');
    return insert(...args);
  };
  store.setVectorState = () => { throw Object.assign(new Error('fixture'), { code: 'ERR_SQLITE_ERROR', errcode: 517 }); };
  capture(write(1, one));
  await flush();
  assert.equal(attempts, 1);
  assert.equal(store.db.prepare('SELECT count(*) n FROM memory_versions').get().n, 1);
  capture(write(2, one));
  await flush();
  assert.equal(attempts, 2);
  assert.equal(calls.length, 2);
  assert.equal(store.db.prepare('SELECT count(*) n FROM memory_versions').get().n, 1);
});
