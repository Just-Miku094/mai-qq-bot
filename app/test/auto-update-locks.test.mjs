import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createLocks, takeoverAllowed } from '../scripts/auto-update/locks.mjs';

const linux = { skip: process.platform !== 'linux' };
function setup(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'updater-owner-'));
  const paths = {
    lock: path.join(dataDir, '.auto-update.lock'),
    workRoot: path.join(dataDir, 'update-work')
  };
  const list = [];
  const start = () => {
    const instance = createLocks({ dataDir, paths });
    list.push(instance);
    return instance;
  };
  t.after(() => {
    for (const l of list) l.releaseLock();
    fs.rmSync(dataDir, { force: true, recursive: true });
  });
  return { dataDir, ...paths, start };
}
const busy = { code: 'UPDATE_BUSY' };

test('lock policy distinguishes elapsed grace, invalid records, clocks and live owners', () => {
  for (const age of [-1, 299999, 300000, 300001]) {
    for (const mutex of [false, true]) {
      const entry = { text: '', meta: { mtimeMs: 1 } };
      assert.equal(takeoverAllowed(entry, 1 + age, false, mutex), age >= 300000);
      for (const owner of [null, {}, { pid: 0 }, { pid: -1 }, { pid: '4' }]) {
        assert.equal(takeoverAllowed({ ...entry, text: '{}', owner }, 1 + age, false, mutex), false);
      }
      const bound = { ...entry, text: '{"pid":351}', owner: { pid: 351 } };
      assert.equal(takeoverAllowed(bound, 1 + age, true, mutex), false);
      assert.equal(takeoverAllowed(bound, 1 + age, false, mutex), age >= (mutex ? 300000 : 0));
    }
  }
});

test('owner cleans only its generation and holds the guard until after cleanup', linux, t => {
  const { start, workRoot, lock } = setup(t);
  const a = start(), b = start();
  a.acquireLock();
  const work = a.createWorkspace();
  const theirs = path.join(workRoot, 'source-123456abcdef.tar.gz');
  const old = path.join(workRoot, 'checkout-retained');
  fs.mkdirSync(old);
  fs.utimesSync(old, 1, 1);
  fs.writeFileSync(theirs, 'belongs to someone else');
  fs.writeFileSync(path.join(path.dirname(work), path.basename(theirs)), 'ours');
  assert.equal(fs.lstatSync(lock).mode & 0o777, 0o600);
  assert.equal(fs.lstatSync(work).mode & 0o777, 0o700);
  assert.throws(() => b.acquireLock(), busy);
  b.releaseLock();
  const del = fs.rmSync;
  let beforeRelease = false;
  try {
    fs.rmSync = (target, ...args) => {
      if (target === path.dirname(work)) {
        assert.equal(JSON.parse(fs.readFileSync(lock)).runId, a.runId);
        assert.throws(() => b.acquireLock(), busy);
        beforeRelease = true;
      }
      return del(target, ...args);
    };
    assert.equal(a.releaseLock(), true);
  } finally { fs.rmSync = del; }
  assert.ok(beforeRelease);
  assert.equal(fs.existsSync(work), false);
  assert.equal(fs.existsSync(lock), false);
  assert.ok(fs.existsSync(old));
  assert.equal(fs.readFileSync(theirs, 'utf8'), 'belongs to someone else');
  b.acquireLock();
  assert.equal(b.releaseLock(), true);
});

test('release cannot unlink a replacement or clean its checkout', linux, t => {
  const { start, lock } = setup(t);
  const a = start();
  a.acquireLock();
  const checkout = a.createWorkspace();
  const replacement = JSON.stringify({ pid: process.pid });
  fs.unlinkSync(lock);
  fs.writeFileSync(lock, replacement);
  assert.equal(a.releaseLock(), false);
  assert.equal(fs.readFileSync(lock, 'utf8'), replacement);
  assert.ok(fs.existsSync(checkout));
});

test('read failures, future clocks and invalid aged data are not abandoned owners', linux, t => {
  const { start, lock } = setup(t);
  const a = start();
  for (const text of ['{', '{}', '[]', '{"pid":-1}', 'true']) {
    fs.writeFileSync(lock, text);
    fs.utimesSync(lock, 1, 1);
    assert.throws(() => a.acquireLock(), busy);
    assert.equal(fs.readFileSync(lock, 'utf8'), text);
  }
  fs.writeFileSync(lock, '');
  const future = new Date(Date.now() + 3600000);
  fs.utimesSync(lock, future, future);
  assert.throws(() => a.acquireLock(), busy);
  fs.utimesSync(lock, 1, 1);
  for (const key of ['lstatSync', 'readFileSync', 'fstatSync']) {
    const original = fs[key];
    let seen = false;
    try {
      fs[key] = (target, ...rest) => {
        if ((key === 'lstatSync' ? target === lock : typeof target === 'number')) {
          seen = true;
          throw Object.assign(new Error('fixture'), { code: 'EACCES' });
        }
        return original(target, ...rest);
      };
      assert.throws(() => a.acquireLock(), busy);
      assert.equal(seen, true);
    } finally { fs[key] = original; }
    assert.equal(fs.readFileSync(lock, 'utf8'), '');
  }
});

test('a lock with a live PID, EPERM or a live child group never becomes takeable', linux, t => {
  const { start, lock } = setup(t);
  const a = start();
  const raw = { pid: process.pid, startedAt: 1, runId: 'a'.repeat(32), start: 'test' };
  fs.writeFileSync(lock, JSON.stringify(raw));
  fs.utimesSync(lock, 1, 1);
  assert.throws(() => a.acquireLock(), busy);
  const original = process.kill;
  try {
    process.kill = () => { throw Object.assign(new Error('fixture'), { code: 'EPERM' }); };
    assert.throws(() => a.acquireLock(), busy);
    fs.writeFileSync(lock + '.child', JSON.stringify({ ...raw, pgid: 123 }));
    process.kill = pid => {
      if (pid > 0) throw Object.assign(new Error('fixture'), { code: 'ESRCH' });
      return true;
    };
    assert.throws(() => a.acquireLock(), busy);
    assert.equal(fs.readFileSync(lock, 'utf8'), JSON.stringify(raw));
    process.kill = () => { throw Object.assign(new Error('fixture'), { code: 'ESRCH' }); };
    a.acquireLock();
    assert.equal(fs.existsSync(lock + '.child'), false);
    assert.equal(a.releaseLock(), true);
  } finally { process.kill = original; }
});

test('lock and work directory links are not followed', linux, t => {
  const { start, lock, workRoot, dataDir } = setup(t);
  const target = path.join(dataDir, 'unrelated');
  fs.writeFileSync(target, '');
  fs.utimesSync(target, 1, 1);
  fs.symlinkSync(target, lock);
  const a = start();
  assert.throws(() => a.acquireLock(), busy);
  assert.ok(fs.lstatSync(lock).isSymbolicLink());
  fs.unlinkSync(lock);
  fs.linkSync(target, lock);
  assert.throws(() => a.acquireLock(), busy);
  fs.unlinkSync(lock);
  a.acquireLock();
  fs.symlinkSync(dataDir, workRoot);
  assert.throws(() => a.createWorkspace(), busy);
  assert.equal(a.releaseLock(), true);
  assert.equal(fs.readFileSync(target, 'utf8'), '');
});

test('pending handoff and explicit retention keep only the corresponding evidence', linux, t => {
  const { start, dataDir } = setup(t);
  for (const retain of [true, false]) {
    const a = start();
    a.acquireLock();
    const checkout = a.createWorkspace();
    if (!retain) fs.writeFileSync(path.join(dataDir, '.auto-update-handoff.json'), '{}');
    assert.equal(a.releaseLock({ retain }), true);
    assert.ok(fs.existsSync(checkout));
  }
});

test('cleanupRecovered requires closed evidence, a matching directory and a dead generation', linux, t => {
  const { start, dataDir } = setup(t);
  const first = start(), second = start();
  first.acquireLock();
  const work = first.createWorkspace();
  assert.ok(first.releaseLock({ retain: true }));
  second.acquireLock();
  assert.equal(second.cleanupRecovered(first.runId), false);
  const kill = process.kill;
  try {
    process.kill = () => { throw Object.assign(new Error('fixture'), { code: 'ESRCH' }); };
    assert.equal(second.cleanupRecovered('../'), false);
    assert.equal(second.cleanupRecovered(second.runId), false);
    for (const name of ['.deploy-in-progress', '.deploy.lock', '.auto-update-handoff.json']) {
      const file = path.join(dataDir, name);
      fs.writeFileSync(file, '');
      assert.equal(second.cleanupRecovered(first.runId), false);
      assert.equal(fs.existsSync(work), true);
      fs.unlinkSync(file);
    }
    assert.equal(second.cleanupRecovered(first.runId), true);
    assert.equal(second.cleanupRecovered(first.runId), true);
    assert.equal(fs.existsSync(work), false);
  } finally { process.kill = kill; }
  assert.equal(second.releaseLock(), true);
});
