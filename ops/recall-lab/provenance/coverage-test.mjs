// Run with: node --no-warnings coverage-test.mjs /path/to/app
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const app = resolve(process.argv[2]);
const load = name => import(pathToFileURL(join(app, 'src', 'living-memory', name)));
const { LivingMemoryStore } = await load('store.js');
const { factLinks } = await load('fact-match.js');
const { sourceRef } = await load('fact-source.js');
const script = fileURLToPath(new URL('coverage.mjs', import.meta.url));
process.umask(0o077);
const dir = mkdtempSync(join(tmpdir(), 'coverage-'));
try {
  const snap = join(dir, 'snapshot'), policy = join(dir, 'policy');
  for (const path of [snap, policy]) mkdirSync(path);
  const config = join(policy, 'config.json');
  writeFileSync(config, '{}');
  const exclusions = join(policy, 'history-exclusions.json');
  writeFileSync(exclusions, JSON.stringify({ version: 1, intervals: [] }));
  const db = new DatabaseSync(join(snap, 'messages.sqlite'));
  db.exec(`CREATE TABLE messages(id INTEGER, chat_key TEXT, mid TEXT, sender_id TEXT,
    sender_name TEXT, text TEXT, ts INTEGER, reply TEXT, self INTEGER, state TEXT, event_kind TEXT)`);
  const name = '测试角色', own = '花盆里有42颗种子。';
  const card = { scopeKey: 'group:1', summary: own, content: own, keyFacts: [own],
    participants: [name], source: { createdAt: Date.now() } };
  db.prepare("INSERT INTO messages VALUES(1,?,'1','2',?,?,?,NULL,0,'acked','message')")
    .run(card.scopeKey, name, own, card.source.createdAt);
  const store = new LivingMemoryStore({ file: join(snap, 'living-memory.sqlite') });
  const ref = sourceRef({ db }, card.scopeKey, { mid: '1' });
  assert.ok(ref);
  const save = (item, id) => store.upsertMemory(item,
    { id, links: factLinks(item, [{ name, own, ref }], { db }) });
  store.upsertMemory(card);
  save(card, 'exact');
  save({ ...card, summary: '杯子有42个。', content: '测试', keyFacts: [] }, 'candidate');
  save(card, 'revoked');
  store.db.exec("UPDATE memory_fact_refs SET revoked=1 WHERE memory_id='revoked'");
  store.upsertMemory(card, { links: [] });
  store.db.close();
  db.close();
  const run = (path = policy) => spawnSync(process.execPath,
    ['--no-warnings', '--require', fileURLToPath(new URL('../offline.cjs', import.meta.url)), script, app, path, snap], { encoding: 'utf8' });
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  const { legacySimulated: old, managedStored: current } = JSON.parse(result.stdout);
  assert.deepEqual([old.active, old.ordinary, old.summary, old.content, old.keyFacts], [1, 1, 1, 1, 1]);
  assert.deepEqual([current.active, current.ordinary, current.numericCandidateOnly,
    current.noEvidence, current.unapproved], [4, 1, 1, 2, 3]);
  assert.ok(!result.stdout.includes(name) && !result.stdout.includes(own));
  const alias = join(dir, 'alias');
  symlinkSync(policy, alias);
  assert.equal(run(alias).status, 1);
  writeFileSync(exclusions, '[]');
  assert.equal(run().status, 1);
  writeFileSync(exclusions, JSON.stringify({ version: 1, intervals: [] }));
  chmodSync(config, 0o644);
  const bad = run();
  assert.equal(bad.status, 1);
  assert.ok(!bad.stdout && !bad.stderr.includes(dir));
  console.log('Synthetic coverage checks passed.');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
