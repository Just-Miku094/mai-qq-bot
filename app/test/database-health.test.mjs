import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { openDatabase } from '../src/core/sqlite.js';
import {
  databaseCheckPassed, readDatabaseHealth, scanDatabaseHealth, writeDatabaseHealth
} from '../src/core/database-health.js';

const fixture = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-health-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const make = (dir, rel) => {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = openDatabase(file);
  try { db.exec("CREATE TABLE demo(label TEXT); INSERT INTO demo VALUES ('private-canary')"); }
  finally { db.close(); }
};
const files = ['messages.sqlite', 'identity-pilot.sqlite', 'incident-pilot.sqlite', 'relationship-pilot.sqlite',
  'fish-voice.sqlite', 'memory/search.sqlite', 'living-memory/living-memory.sqlite'];
const summaryFile = dir => path.join(dir, 'database-health.json');

test('seven health targets include Fish and nested indexes but never inspect unrelated placeholders', t => {
  const dir = fixture(t);
  for (const name of files) make(dir, name);
  fs.writeFileSync(path.join(dir, 'agent.sqlite'), '');
  const before = files.map(name => fs.readFileSync(path.join(dir, name)));
  for (const full of [false, true]) {
    const result = scanDatabaseHealth(dir, { full });
    assert.equal(result.checked, 7);
    assert.equal(result.ok, 7);
    assert.ok(result.items.every(databaseCheckPassed));
    assert.ok(!JSON.stringify(result).includes('private-canary'));
    assert.equal(fs.existsSync(summaryFile(dir)), false);
  }
  assert.deepEqual(before, files.map(name => fs.readFileSync(path.join(dir, name))));
});

test('missing optional tables and empty databases do not pass as checked, malformed files fail closed', t => {
  const dir = fixture(t);
  const empty = scanDatabaseHealth(dir);
  assert.equal(empty.checked, 0);
  assert.equal(databaseCheckPassed(empty.items.find(r => r.key === 'messages')), false);
  assert.deepEqual(fs.readdirSync(dir), []);
  make(dir, files[0]);
  fs.writeFileSync(path.join(dir, 'fish-voice.sqlite'), '');
  const result = scanDatabaseHealth(dir);
  assert.equal(result.checked, 1);
  assert.equal(result.ok, 1);
  assert.equal(result.items.find(row => row.key === 'fish').state, 'empty');
  assert.ok(result.items.every(databaseCheckPassed));
  fs.writeFileSync(path.join(dir, 'fish-voice.sqlite'), 'private-canary');
  const broken = scanDatabaseHealth(dir);
  assert.equal(broken.items.find(row => row.key === 'fish').state, 'invalid');
  assert.equal(broken.ok, 1);
  assert.equal(broken.checked, 2);
  assert.equal(broken.items.every(databaseCheckPassed), false);
  assert.doesNotMatch(JSON.stringify(broken), /private-canary|sqlite/);
});

test('web reads only the latest sanitized snapshot and marks it stale without opening the databases', t => {
  const dir = fixture(t);
  assert.equal(readDatabaseHealth(dir).ageMs, null);
  make(dir, files[0]);
  const result = scanDatabaseHealth(dir, { persist: true });
  const cache = summaryFile(dir);
  assert.equal(readDatabaseHealth(dir).stale, false);
  fs.unlinkSync(path.join(dir, files[0]));
  assert.equal(readDatabaseHealth(dir).ok, 1);
  assert.equal(fs.existsSync(path.join(dir, files[0])), false);
  if (process.platform !== 'win32') assert.equal(fs.statSync(cache).mode & 0o077, 0);
  const extra = { ...result, ok: 99, text: 'private-canary', items: result.items.map(r => ({ ...r, label: 'private-canary' })) };
  assert.equal(writeDatabaseHealth(dir, extra), true);
  assert.doesNotMatch(fs.readFileSync(cache, 'utf8'), /private-canary|sqlite|\.tmp/);
  fs.writeFileSync(cache, JSON.stringify(extra));
  fs.utimesSync(cache, new Date(), new Date(Date.now() - 16 * 60 * 1000));
  const last = readDatabaseHealth(dir);
  assert.equal(last.stale, true);
  assert.equal(last.ok, 1);
  assert.doesNotMatch(JSON.stringify(last), /private-canary/);
  for (const bad of [{ state: 'private-canary' }, { key: 'private-canary' }, { ms: -1 }, { ms: 'private-canary' }]) {
    const altered = { items: [{ ...extra.items[0], ...bad }, ...extra.items.slice(1)] };
    assert.equal(writeDatabaseHealth(dir, altered), false);
    fs.writeFileSync(cache, JSON.stringify(altered));
    assert.equal(readDatabaseHealth(dir).ageMs, null);
  }
  fs.writeFileSync(cache, JSON.stringify(extra).padEnd(8192));
  assert.ok(readDatabaseHealth(dir).items.every(row => row.state === 'unknown'));
});

test('summary rejects linked files and probes refuse linked directory traversal', { skip: process.platform === 'win32' }, t => {
  const dir = fixture(t);
  const other = fixture(t);
  make(other, 'search.sqlite');
  make(other, 'messages.sqlite');
  const valid = scanDatabaseHealth(other, { persist: true });
  fs.symlinkSync(other, path.join(dir, 'memory'));
  fs.symlinkSync(summaryFile(other), summaryFile(dir));
  fs.symlinkSync(path.join(other, 'messages.sqlite'), path.join(dir, 'messages.sqlite'));
  assert.equal(readDatabaseHealth(dir).ageMs, null);
  assert.equal(writeDatabaseHealth(dir, valid), false);
  assert.equal(scanDatabaseHealth(dir).items.filter(row => row.state === 'unavailable').length, 2);
  assert.equal(readDatabaseHealth(other).ok, 1);
});

test('busy connection is a distinct short health failure and a later check recovers', t => {
  const dir = fixture(t);
  make(dir, files[0]);
  const db = openDatabase(path.join(dir, files[0]));
  try {
    db.exec('BEGIN EXCLUSIVE');
    const row = scanDatabaseHealth(dir).items[0];
    assert.equal(row.state, 'busy');
    assert.ok(row.ms < 3000);
  } finally { db.close(); }
  assert.equal(scanDatabaseHealth(dir).items[0].state, 'ok');
});

test('offline database CLI publishes only anonymous status, never a full health result', t => {
  const dir = fixture(t);
  for (const file of files) make(dir, file);
  const run = () => spawnSync(process.execPath, ['--no-warnings', 'src/ops.js', 'health-check', '--databases-only'], {
    cwd: process.cwd(), env: { ...process.env, QQ_AGENT_DATA_DIR: dir }, encoding: 'utf8', timeout: 20000
  });
  const good = run();
  assert.equal(good.status, 0);
  assert.equal(JSON.parse(good.stdout).ok, 7);
  assert.equal(readDatabaseHealth(dir).ok, 7);
  assert.equal(fs.existsSync(path.join(dir, 'health.json')), false);
  fs.writeFileSync(path.join(dir, 'fish-voice.sqlite'), 'private-canary');
  const bad = run();
  assert.equal(bad.status, 1);
  assert.equal(JSON.parse(bad.stdout).ok, 6);
  assert.equal(readDatabaseHealth(dir).checked, 7);
  assert.equal(readDatabaseHealth(dir).ok, 6);
  assert.doesNotMatch(bad.stdout + bad.stderr, /private-canary|https?:|sqlite|\.tmp/);
});
