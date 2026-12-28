import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { openDatabase } from '../src/core/sqlite.js';
import { createVideoTickets, readVideoQuota } from '../src/video/tickets.js';

const start = Date.UTC(2026, 11, 1);
const day = 86400000;
const ticketModule = new URL('../src/video/tickets.js', import.meta.url).href;
const linux = (name, run) => test(name, { skip: process.platform !== 'linux' }, run);
const unknown = { state: 'unknown' };
const ready = used => ({ state: 'ready', used, remaining: 12 - used });

function setup(t, init = true) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-read-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const dir = path.join(dataDir, 'video-watch');
  const file = path.join(dir, 'tickets.sqlite');
  const reserve = (i, at = start) => {
    const gate = createVideoTickets({ dataDir, now: () => at });
    try { return gate.reserve({ chatKey: 'group:' + i, mid: i }); }
    finally { gate.close(); }
  };
  const read = (at = start) => readVideoQuota({ dataDir, now: () => at });
  const modify = sql => {
    const db = openDatabase(file);
    try { db.exec(sql); } finally { db.close(); }
  };
  if (init) assert.equal(reserve(1), 'ok');
  return { dataDir, dir, file, reserve, read, modify };
}

function snapshot(dir) {
  const st = fs.lstatSync(dir, { bigint: true });
  const content = st.isDirectory() ? fs.readdirSync(dir).sort().map(name => [name, snapshot(path.join(dir, name))])
    : st.isSymbolicLink() ? fs.readlinkSync(dir) : fs.readFileSync(dir);
  return [st.dev, st.ino, st.mode, st.ctimeNs, st.mtimeNs, content];
}

function stable(f, expected, repeat = 3) {
  const before = snapshot(f.dataDir);
  for (let i = 0; i < repeat; i++) assert.deepEqual(f.read(), expected);
  assert.deepEqual(snapshot(f.dataDir), before);
}

linux('uninitialized ledger is distinct from a vanished file and invalid data roots', t => {
  const f = setup(t, false);
  stable(f, { state: 'missing' }, 24);
  for (const dataDir of [null, './', '/', path.join(f.dataDir,'missing'), f.dataDir + '/..']) {
    assert.deepEqual(readVideoQuota({ dataDir }), unknown);
  }
  fs.mkdirSync(f.dir, { mode: 0o700 });
  stable(f, unknown);
  fs.writeFileSync(f.file, '', { mode: 0o600 });
  stable(f, unknown);
});

linux('quota is an aggregate over the exact rolling window, with no eviction or key disclosure', t => {
  const f = setup(t);
  stable(f, ready(1), 32);
  assert.equal(f.reserve(1), 'duplicate');
  for (let i = 2; i <= 12; i++) assert.equal(f.reserve(i, start + i), 'ok');
  assert.equal(f.reserve(13, start + 12), 'budget');
  const before = snapshot(f.dataDir);
  for (const dt of [-1, 0, 11]) assert.deepEqual(f.read(start + dt), unknown);
  for (const time of [0.1, -1, NaN, Number.MAX_SAFE_INTEGER + 1]) assert.deepEqual(f.read(time), unknown);
  assert.deepEqual(f.read(start + day - 1), ready(12));
  assert.deepEqual(f.read(start + day), ready(11));
  assert.deepEqual(f.read(start + day + 2), ready(10));
  assert.deepEqual(f.read(start + day + 12), ready(0));
  assert.deepEqual(snapshot(f.dataDir), before);
  assert.equal(f.reserve(13, start + day), 'ok');
  assert.deepEqual(f.read(start + day), ready(12));
});

linux('permissions, hard links, traversal, aliases and sidecars all fail without changing files', t => {
  const outside = setup(t);
  const safe = snapshot(outside.dataDir);
  for (const mutate of [
    f => fs.chmodSync(f.file, 0o644), f => fs.chmodSync(f.dir, 0o755),
    f => fs.chmodSync(f.dataDir, 0o777),
    f => fs.linkSync(f.file, path.join(f.dir, 'alias')),
    f => { fs.renameSync(f.dir, f.dir + '.old'); fs.symlinkSync(outside.dir, f.dir); },
    f => { fs.unlinkSync(f.file); fs.symlinkSync(outside.file, f.file); },
    f => fs.symlinkSync(outside.file, f.file + '-journal'),
    ...['-journal', '-shm', '-wal'].map(suffix => f => fs.writeFileSync(f.file + suffix, 'keep'))
  ]) {
    const f = setup(t);
    mutate(f);
    stable(f, unknown);
  }
  assert.deepEqual(snapshot(outside.dataDir), safe);
});

linux('WAL header alone must not create WAL/SHM files, even temporarily', t => {
  const f = setup(t);
  f.modify('PRAGMA journal_mode=WAL');
  assert.deepEqual(fs.readdirSync(f.dir), ['tickets.sqlite']);
  assert.equal(fs.readFileSync(f.file)[18], 2);
  stable(f, unknown, 16);
});

linux('corruption, absent key, unknown schema, invalid times or impossible totals never imply fresh tickets', t => {
  for (const mutate of [
    f => fs.truncateSync(f.file, 512 * 1024 + 1),
    f => fs.truncateSync(f.file, 101),
    f => fs.appendFileSync(f.file, Buffer.alloc(1)),
    f => fs.appendFileSync(f.file, Buffer.alloc(4096)),
    f => fs.writeFileSync(f.file, 'malformed'),
    f => f.modify('DELETE FROM keyring'),
    f => f.modify('CREATE TABLE extra(id INTEGER)'),
    f => f.modify('CREATE TABLE sqliteExtra(id INTEGER)'),
    f => f.modify('PRAGMA ignore_check_constraints=ON; UPDATE tickets SET at=-1'),
    f => f.modify('WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<12) '
      + 'INSERT INTO tickets SELECT randomblob(32), randomblob(32), 0 FROM n')
  ]) {
    const f = setup(t);
    mutate(f);
    stable(f, unknown);
  }
});

linux('file or parent replaced after header inspection cannot lend an old quota to a new ledger', t => {
  for (const replace of [
    f => { fs.renameSync(f.file, f.file + '.old'); fs.copyFileSync(f.file + '.old', f.file); },
    f => { fs.renameSync(f.dir, f.dir + '.old'); fs.mkdirSync(f.dir); },
    f => fs.writeFileSync(f.file + '-journal', 'keep')
  ]) {
    const f = setup(t);
    const read = fs.readSync;
    let injected = false;
    try {
      fs.readSync = (...args) => {
        const n = read(...args);
        if (n === 20 && !injected) {
          injected = true;
          replace(f);
        }
        return n;
      };
      assert.deepEqual(f.read(), unknown);
      assert.ok(injected);
    } finally { fs.readSync = read; }
    assert.ok(fs.existsSync(f.file + '.old') || fs.existsSync(f.dir + '.old') || fs.existsSync(f.file + '-journal'));
  }
});

linux('exclusive writer in another process gets no busy wait and no partial read', t => {
  const f = setup(t);
  // Opening and closing a raw file to snapshot here would drop the POSIX lock.
  const before = snapshot(f.dataDir);
  const owner = openDatabase(f.file);
  try {
    owner.exec('BEGIN EXCLUSIVE');
    const child = spawnSync(process.execPath, ['--input-type=module', '-e',
      'import {readVideoQuota} from ' + JSON.stringify(ticketModule) + ';'
      + 'const t=performance.now(); const quota=readVideoQuota({dataDir:process.argv[1],now:()=>'+start+'});'
      + 'console.log(JSON.stringify({quota,elapsed:performance.now()-t}))', f.dataDir],
    { encoding: 'utf8', timeout: 10000 });
    assert.equal(child.status, 0);
    const { quota, elapsed } = JSON.parse(child.stdout);
    assert.deepEqual(quota, unknown);
    assert.ok(elapsed < 1500);
  } finally { owner.exec('ROLLBACK'); owner.close(); }
  assert.deepEqual(snapshot(f.dataDir), before);
  stable(f, ready(1));
});

linux('second local handle never releases an ongoing SQLite transaction; every read closes', t => {
  const f = setup(t);
  const owner = openDatabase(f.file);
  try {
    owner.exec('BEGIN EXCLUSIVE');
    for (let i = 0; i < 3; i++) assert.deepEqual(f.read(), unknown);
    const child = spawnSync(process.execPath, ['--input-type=module', '-e',
      'import {createVideoTickets} from ' + JSON.stringify(ticketModule) + ';'
      + 'const gate=createVideoTickets({dataDir:process.argv[1],now:()=>'+start+'});'
      + 'console.log(gate.reserve({chatKey:"group:2",mid:2}))', f.dataDir],
    { encoding: 'utf8', timeout: 10000 });
    assert.equal(child.status, 0);
    assert.equal(child.stdout.trim(), 'unavailable');
  } finally { owner.exec('ROLLBACK'); owner.close(); }
  stable(f, ready(1), 32);
  for (const name of fs.readdirSync('/proc/self/fd')) {
    let link;
    try { link = fs.readlinkSync('/proc/self/fd/' + name); }
    catch (e) { if (e.code === 'ENOENT') continue; throw e; }
    assert.ok(!link.startsWith(f.dataDir));
  }
  assert.equal(f.reserve(2), 'ok');
});
