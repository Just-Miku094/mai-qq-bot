// Synthetic-only. Run with the trusted application checkout and the offline guard.
// All message and memory databases belong to this disposable process.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { Socket } from 'node:net';

process.umask(0o077);
Socket.prototype.connect = () => { throw new Error('Offline fixture only'); };
const home = mkdtempSync(join(tmpdir(), 'offline-writes-'));
process.env.QQ_AGENT_DATA_DIR = home;
const app = resolve(process.argv[2] || '.');
const bench = process.argv[3] === '--bench';
const original = globalThis.fetch;
const load = path => import(pathToFileURL(join(app, 'src', path + '.js')));
const feature = name => load('living-memory/' + name);
const person = { senderName: '晴舟', senderId: '8' };
const a = '我在北岸收藏了蓝色瓷片。';
const b = '我在茶棚画了月亮。';
const c = '我带回了两张明信片。';
const card = { type: 'fact', summary: a, content: a, participants: [person.senderName] };
const forbidden = /_factVersion|digest|projectionRefs|sourceRefs|evidenceMids/;
const durations = [];
const pct = series => {
  const sorted = [...series].sort((a, b) => a - b);
  const get = p => Number(sorted[Math.ceil(series.length * p) - 1].toFixed(3));
  return { n: series.length, p50: get(.5), p95: get(.95) };
};

async function run() {
  const { ChatStore } = await load('core/store');
  const { formatQuoteRef } = await load('core/util');
  const { openDatabase } = await load('core/sqlite');
  const { DEFAULT_CONFIG, setRuntimeConfig } = await load('core/config');
  const { LivingMemoryService } = await feature('service');
  const { LivingMemoryRuntime } = await feature('runtime');
  const { LivingMemoryStore } = await feature('store');
  const { sourceRef, projectionValid, readSource } = await feature('fact-source');
  const { markRecalled } = await load('console/recall-sync');

  // Only the serialization layer executes. No HTTP request or model call.
  const config = structuredClone(DEFAULT_CONFIG);
  Object.assign(config.api, { provider: '', apiFormat: 'openai', model: 'fixture',
    baseUrl: 'http:' + '//offline.invalid' });
  setRuntimeConfig(config);
  const settings = { livingMemory: { enabled: true, mode: 'active', allowPrivate: true,
    captureAllMessages: true, captureMinMessages: 60, captureIdleMs: 600000 } };
  const result = { group: {}, private: {} };
  async function scenario(scope, name, exercise) {
    const dataDir = mkdtempSync(join(home, 'case-'));
    const file = join(dataDir, 'cards.db');
    const key = scope + ':8';
    const messages = new ChatStore(0, { dataDir });
    const service = new LivingMemoryService({ file, embedder: { ready: () => false } });
    const { store } = service;
    const { db } = store;
    const runtime = new LivingMemoryRuntime({ service, dataDir, getConfig: () => settings, messageStore: messages });
    const input = (mid, text, extra = {}, chat = key) =>
      messages.appendIncoming(chat, { mid, text, ...person, ...extra }, { recordOnly: true });
    const capture = row => runtime.captureIncoming({ chatKey: key, message: row });
    const put = (mid, text, extra) => capture(input(mid, text, extra));
    const flush = async () => (await runtime.flush(key)).created;
    const bindings = () => {
      const list = store.listMemories({ scopeKeys: [key] });
      assert.equal(list.total, 1);
      return store.factBindings(list.entries[0]);
    };
    const totals = () => ['memories', 'memory_versions', 'memory_fact_heads', 'memory_fact_refs']
      .map(table => db.prepare('SELECT count(*) AS n FROM ' + table).get().n);
    const wire = [];
    let respond = () => [card];
    globalThis.fetch = async (_input, init) => {
      wire.push(init.body);
      const content = JSON.stringify(respond());
      return Response.json({ choices: [{ message: { content, role: 'assistant' }, finish_reason: 'stop' }] });
    };
    try {
      await exercise({ key, file, dataDir, messages, service, store, db, runtime, input, capture, put, flush,
        bindings, totals, wire, answer: fn => { respond = fn; } });
      for (const prompt of wire) assert.doesNotMatch(prompt, forbidden);
      if (db.isOpen) {
        for (const row of db.prepare('SELECT payload_json FROM turns').iterate())
          assert.doesNotMatch(row.payload_json, forbidden);
        assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
        assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0);
      }
      if (name) result[scope][name] = 1;
    } finally {
      await runtime.drain();
      if (messages.db.isOpen) messages.close();
      globalThis.fetch = original;
    }
  }

  for (const scope of ['group', 'private']) {
    const check = (name, fn) => scenario(scope, name, fn);

    await check('duplicateLine', async ({ input, capture, flush, totals, bindings, wire }) => {
      const row = input(1, a);
      assert.ok(input(1, a).duplicate);
      capture(row);
      capture(row);
      assert.equal(await flush(), 1);
      assert.equal(wire.length, 1);
      assert.deepEqual(totals(), [1, 1, 1, 2]);
      assert.ok(bindings().every(f => f.refs.length === 1));
      // Re-extraction is a new revision but must not multiply the card or live proof.
      capture(row);
      assert.equal(await flush(), 1);
      assert.deepEqual(totals(), [1, 2, 1, 2]);
    });

    await check('mergeIsolation', async ({ put, flush, bindings, totals, answer, db }) => {
      put(1, a);
      put(2, b);
      put(3, c);
      answer(() => [{ ...card, keyFacts: [b] }]);
      assert.equal(await flush(), 1);
      put(4, a);
      answer(() => [{ ...card, keyFacts: [c], source: { mid: '3' }, projectionRefs: [{ mid: '3' }] }]);
      assert.equal(await flush(), 1);
      assert.deepEqual(totals(), [1, 2, 1, 5]);
      const live = bindings();
      assert.deepEqual(live.filter(f => f.field === 'keyFacts').map(f => f.text), [b]);
      assert.deepEqual(live.find(f => f.field === 'summary').refs.map(r => r.mid).sort(), ['1', '4']);
      assert.equal(db.prepare("SELECT count(*) n FROM memory_fact_refs WHERE mid='3'").get().n, 0);
      assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM memory_fact_refs').all()), /晴舟|北岸|月亮|明信片/);
    });

    await check('rollbackWithSibling', async ({ put, db, totals, answer, flush, wire }) => {
      put(1, a);
      assert.equal(await flush(), 1);
      const prior = db.prepare('SELECT * FROM memory_fact_heads').get();
      const first = db.prepare('SELECT * FROM memories').get();
      db.exec("CREATE TEMP TRIGGER inject BEFORE INSERT ON memory_fact_refs " +
        "WHEN NEW.mid='2' BEGIN SELECT RAISE(ABORT,'synthetic'); END");
      put(2, a);
      put(3, b);
      answer(() => [card, { ...card, summary: b, content: b }]);
      db.exec('BEGIN IMMEDIATE');
      try {
        assert.equal(await flush(), 1);
        db.exec('COMMIT');
      } finally {
        if (db.isTransaction) db.exec('ROLLBACK');
      }
      assert.equal(wire.length, 2);
      assert.deepEqual(totals(), [2, 2, 2, 4]);
      assert.deepEqual(db.prepare('SELECT * FROM memory_fact_heads WHERE memory_id=?').get(first.id), prior);
      assert.deepEqual(db.prepare('SELECT * FROM memories WHERE id=?').get(first.id), first);
    });

    await check('withdrawDuringExtraction', async ({ key, put, messages, flush, answer, bindings, wire }) => {
      put(1, a);
      put(2, b);
      answer(() => { markRecalled(messages, key, 1); return [card]; });
      assert.equal(await flush(), 0);
      answer(() => [{ ...card, summary: b, content: b }]);
      assert.equal(await flush(), 1);
      assert.equal(wire.length, 2);
      assert.ok(!wire[1].includes(a) && wire[1].includes(b));
      assert.ok(bindings().every(f => f.refs.length === 1 && f.refs[0].mid === '2'));
    });

    for (const mode of ['retry', 'busy', 'withdrawOnRetry']) {
      await check(mode, async ({ file, key, db, store, put, messages, totals, flush, wire }) => {
        put(1, a);
        const second = openDatabase(file);
        const timeout = () => db.prepare('PRAGMA busy_timeout').get().timeout;
        const before = timeout();
        const insert = store.upsertMemory.bind(store);
        let attempts = 0;
        store.upsertMemory = (...args) => {
          attempts++;
          const begin = performance.now();
          try {
            return insert(...args);
          } catch (error) {
            assert.equal(error.errcode & 255, 5);
            durations.push(performance.now() - begin);
            if (attempts === 1 && mode !== 'busy') {
              setTimeout(() => {
                second.close();
                if (mode === 'withdrawOnRetry') markRecalled(messages, key, 1);
              }, 0);
            }
            throw error;
          }
        };
        try {
          second.exec('BEGIN IMMEDIATE');
          const n = await flush();
          assert.equal(n, mode === 'retry' ? 1 : 0);
          assert.equal(attempts, mode === 'withdrawOnRetry' ? 1 : 2);
          assert.equal(wire.length, 1);
          assert.equal(timeout(), before);
          assert.deepEqual(totals(), [n, n, n, 2 * n]);
        } finally { if (second.isOpen) second.close(); }
      });
    }

    await check('afterCommit', async ({ store, put, flush, wire, totals }) => {
      put(1, a);
      let calls = 0;
      store.setVectorState = () => {
        calls++;
        throw Object.assign(new Error('synthetic'), { code: 'ERR_SQLITE_ERROR', errcode: 517 });
      };
      await flush();
      assert.deepEqual(totals(), [1, 1, 1, 2]);
      assert.equal(wire.length, 1);
      assert.equal(calls, 1);
    });

    await check('repairAfterContention', async ({ file, dataDir, key, put, messages, flush, bindings, store, runtime }) => {
      put(1, a);
      assert.equal(await flush(), 1);
      const ref = bindings()[0].refs[0];
      const second = openDatabase(file);
      try {
        second.exec('BEGIN IMMEDIATE');
        markRecalled(messages, key, 1);
        assert.throws(() => store.invalidateFacts(key, 1), /locked|busy/i);
        assert.equal(bindings().length, 2);
        assert.equal(projectionValid(messages, key, [ref]), false);
      } finally { second.close(); }
      runtime.stop();
      messages.close();
      const reopened = new ChatStore(0, { dataDir });
      const next = new LivingMemoryStore({ file });
      try {
        const page = next.repairFacts(reopened, { limit: 1 });
        assert.equal(page.invalidated, 1);
        assert.equal(next.repairFacts(reopened, { cursor: page.cursor }).invalidated, 1);
        assert.equal(next.repairFacts(reopened).invalidated, 0);
      } finally { reopened.close(); next.close(); }
    });

    await check('pruneAndReplay', async ({ dataDir, key, put, messages, flush, bindings, db, store }) => {
      put(1, a);
      assert.equal(await flush(), 1);
      const ref = bindings()[0].refs[0];
      db.exec('UPDATE turns SET created_at=1');
      store.pruneExpired();
      assert.equal(db.prepare('SELECT count(*) AS n FROM turns').get().n, 0);
      assert.equal(readSource(messages, ref), a);
      markRecalled(messages, key, 1);
      messages.db.exec('DELETE FROM messages');
      messages.close();
      const next = new ChatStore(0, { dataDir });
      try {
        const incoming = { mid: 1, text: a, ...person };
        assert.ok(next.appendIncoming(key, incoming).duplicate);
        assert.equal(next.findByMid(key, 1).eventKind, 'recalled');
        assert.ok(!next.appendIncoming(scope === 'group' ? 'private:8' : 'group:8', incoming).duplicate);
        assert.equal(readSource(next, ref), '');
        assert.equal(store.repairFacts(next).invalidated, 0);
        assert.equal(bindings().length, 0);
      } finally { next.close(); }
    });

    await check('versionRebuild', async ({ file, runtime, store, key, put, flush, db, bindings }) => {
      put(1, a);
      assert.equal(await flush(), 1);
      const current = store.listMemories({ scopeKeys: [key] }).entries[0];
      assert.equal(bindings().length, 2);
      db.exec('DROP TABLE memory_fact_refs; DROP TABLE memory_fact_heads');
      runtime.stop();
      const next = new LivingMemoryStore({ file });
      try {
        // A restored table without side rows must not unlock the legacy branch.
        assert.deepEqual(next.factBindings(current), []);
      } finally { next.close(); }
    });

    await check('unboundRewrite', async ({ put, flush, totals, answer, bindings }) => {
      put(1, a);
      put(2, b);
      answer(() => [{ ...card, summary: '北岸的蓝色瓷片已经入藏。', content: c,
        source: { mid: '2', sourceRefs: [{ mid: '1' }] } }]);
      assert.equal(await flush(), 1);
      assert.deepEqual(totals(), [1, 1, 1, 0]);
      assert.deepEqual(bindings(), []);
    });

    await check('explicitCorrection', async ({ key, input, put, flush, bindings, messages, store }) => {
      put(1, a);
      assert.equal(await flush(), 1);
      const original = bindings()[0].refs[0];
      const reply = { sender: person.senderName, messageId: '1', text: a };
      input(2, formatQuoteRef(reply) + ' 我刚才说错了吗？', { reply });
      assert.equal(projectionValid(messages, key, [original]), true);
      input(3, formatQuoteRef(reply) + ' 我刚才说错了，是绿色。', { reply });
      markRecalled(messages, key, 3);
      assert.equal(projectionValid(messages, key, [original]), false);
      store.repairFacts(messages);
      assert.equal(bindings().length, 0);
    });
  }
  assert.equal(durations.length, 8);
  if (bench) {
    await scenario('group', null, async ({ input, db, service, messages, totals }) => {
      const size = () => db.prepare("SELECT sum(pgsize) AS bytes FROM dbstat WHERE name IN " +
        "('memory_fact_heads','memory_fact_refs','idx_fact_reverse') " +
        "OR name GLOB 'sqlite_autoindex_memory_fact_*'").get().bytes;
      const empty = size();
      assert.ok(empty > 0);
      const latency = [], storeTimes = [];
      const insert = service.store.upsertMemory.bind(service.store);
      service.store.upsertMemory = (...args) => {
        const begin = performance.now();
        const result = insert(...args);
        storeTimes.push(performance.now() - begin);
        return result;
      };
      for (let i = 1; i <= 220; i++) {
        const row = input(i, a);
        const provenance = { messageStore: messages, sourceRefs: [sourceRef(messages, row.chatKey, row)] };
        const entry = { ...card, id: 'trial-' + i, scopeKey: row.chatKey };
        const start = performance.now();
        await service.upsertMemory(entry, provenance);
        if (i > 20) latency.push(performance.now() - start);
      }
      assert.deepEqual(totals(), [220, 220, 220, 440]);
      result.bench = { busyAttemptMs: pct(durations), upsertMs: pct(latency), storeMs: pct(storeTimes.slice(20)), emptyBytes: empty,
        cards: 220, refs: 440, allocatedBytes: size(), deltaBytes: size() - empty,
        peakRSSKiB: process.resourceUsage().maxRSS };
    });
  }
  return result;
}

try {
  console.log(JSON.stringify(await run()));
} finally {
  globalThis.fetch = original;
  rmSync(home, { recursive: true, force: true });
}
