import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createVideoTickets } from '../src/video/tickets.js';
import { openDatabase } from '../src/core/sqlite.js';

const start = Date.UTC(2026, 11, 1);
const day = 24 * 60 * 60 * 1000;
const probe = new URL('../src/video/tickets.js', import.meta.url).href;
const sample = { chatKey: 'group:123', mid: '-51' };
const linux = (name, run) => test(name, { skip: process.platform !== 'linux' }, run);
function setup(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vid-ticket-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const dir = path.join(dataDir, 'video-watch');
  const file = path.join(dir, 'tickets.sqlite');
  let time = start;
  const make = () => createVideoTickets({ dataDir, now: () => time });
  const query = statement => {
    const db = openDatabase(file, { readOnly: true });
    try { return db.prepare(statement).all(); } finally { db.close(); }
  };
  return { dataDir, dir, file, make, gate:make(), at(ms) { time = start + ms; }, query };
}

linux('invalid input and closure never initialize media tickets', t => {
  const f = setup(t);
  for (const chatKey of ['group:0', 'private:x', 'group:1/2', 'group:1:2', '123', 'group:01', null]) {
    assert.equal(f.gate.reserve({ ...sample, chatKey }), 'unavailable');
  }
  for (const mid of ['0', 0, '-0', '01', [], null, '2/3', 2.5, '#7', {}, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(f.gate.reserve({ ...sample, mid }), 'unavailable');
  }
  assert.equal(f.gate.reserve(null), 'unavailable');
  f.at(NaN);
  assert.equal(f.gate.reserve(sample), 'unavailable');
  f.at(0);
  f.gate.close();
  f.gate.close();
  assert.equal(f.gate.reserve(sample), 'unavailable');
  assert.deepEqual(fs.readdirSync(f.dataDir), []);
});

linux('message dedup across reopen, signed IDs, same number in other groups and private chats', t => {
  const f = setup(t);
  assert.equal(f.gate.reserve(sample), 'ok');
  f.gate.close();
  assert.equal(f.gate.reserve(sample), 'unavailable');
  const second = f.make();
  assert.equal(second.reserve({ ...sample, mid:-51 }), 'duplicate');
  assert.equal(second.reserve({ chatKey:'group:124', mid:-51 }), 'ok');
  assert.equal(second.reserve({ chatKey:'private:123', mid:-51 }), 'ok');
  f.at(29999);
  assert.equal(second.reserve({ ...sample, mid:51 }), 'cooldown');
  f.at(30000);
  assert.equal(second.reserve({ ...sample, mid:51 }), 'ok');
  f.at(day - 1);
  assert.equal(second.reserve(sample), 'duplicate');
  f.at(day);
  assert.equal(second.reserve(sample), 'ok');
  assert.equal(f.query('SELECT * FROM tickets').length, 2);
});

linux('rolling day survives midnight, caps at twelve, keeps only non-expired records', t => {
  const f = setup(t);
  for (let i = 0; i < 12; i++) {
    f.at(i * 30000);
    assert.equal(f.gate.reserve({ ...sample, mid:i + 1 }), 'ok');
  }
  const extra = { chatKey:'private:125',mid:'3' };
  f.at(day - 1);
  assert.equal(f.make().reserve(extra), 'budget');
  f.at(day);
  assert.equal(f.make().reserve(extra), 'ok');
  assert.equal(f.query('SELECT * FROM tickets').length, 12);
  assert.equal(f.make().reserve(sample), 'budget');
  f.at(2 * day);
  assert.equal(f.make().reserve(extra), 'ok');
  assert.equal(f.query('SELECT * FROM tickets').length, 1);
});

linux('clock rollback after restart fails closed; no ticket deleted or reissued', t => {
  const f = setup(t);
  assert.equal(f.gate.reserve(sample), 'ok');
  f.at(-1);
  assert.equal(f.make().reserve({ ...sample, chatKey:'group:124' }), 'unavailable');
  assert.equal(f.query('SELECT * FROM tickets').length, 1);
  f.at(0);
  assert.equal(f.make().reserve(sample), 'duplicate');
});

linux('owner only files contain salted scope and message tags, never the original identifiers', t => {
  const claim = { chatKey:'group:' + '39'.repeat(8), mid:'-' + '47'.repeat(8) };
  const tokens = [];
  for (const f of [setup(t), setup(t)]) {
    assert.equal(f.gate.reserve(claim), 'ok');
    assert.deepEqual(fs.readdirSync(f.dir), ['tickets.sqlite']);
    assert.equal(fs.statSync(f.dir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);
    const raw = fs.readFileSync(f.file);
    assert.ok(!raw.includes(claim.chatKey.slice(6)));
    assert.ok(!raw.includes(claim.mid.slice(1)));
    const [row] = f.query('SELECT * FROM tickets');
    assert.equal(row.scope.length, 32);
    assert.equal(row.token.length, 32);
    assert.notDeepEqual(row.scope, row.token);
    tokens.push(row.token);
  }
  assert.notDeepEqual(tokens[0], tokens[1]);
});

linux('no traversal, unsafe parent, symlink, hard link or unsafe sidecar can grant a ticket', t => {
  const outside = setup(t);
  const linked = setup(t);
  const target = path.join(outside.dataDir, 'sentinel');
  fs.writeFileSync(target, 'keep', { mode:0o600 });
  const alias = path.join(linked.dataDir,'link');
  fs.symlinkSync(outside.dataDir, alias);
  for (const dataDir of [alias, linked.dataDir+'/../'+path.basename(linked.dataDir), '.', '/', '', null]) {
    assert.equal(createVideoTickets({dataDir}).reserve(sample), 'unavailable');
  }
  fs.symlinkSync(outside.dataDir, linked.dir);
  assert.equal(linked.gate.reserve(sample), 'unavailable');
  for (const suffix of ['', '-journal', '-shm', '-wal']) {
    const f = setup(t);
    assert.equal(f.gate.reserve(sample), 'ok');
    if (!suffix) fs.unlinkSync(f.file);
    fs.symlinkSync(target, f.file+suffix);
    assert.equal(f.gate.reserve({ ...sample, chatKey:'group:321' }), 'unavailable');
    assert.ok(fs.lstatSync(f.file+suffix).isSymbolicLink());
  }
  const hard = setup(t);
  assert.equal(hard.gate.reserve(sample), 'ok');
  fs.linkSync(hard.file, path.join(hard.dir,'extra'));
  assert.equal(hard.gate.reserve(sample), 'unavailable');
  assert.equal(fs.readFileSync(target,'utf8'),'keep');
  assert.deepEqual(fs.readdirSync(outside.dataDir),['sentinel']);
});

linux('malformed, missing, permissive and unrecognized ledgers fail closed without rebuilding', t => {
  for (const change of [
    f => fs.truncateSync(f.file), f => fs.unlinkSync(f.file),
    f => fs.writeFileSync(f.file,'corrupt'), f => fs.chmodSync(f.file,0o644),
    f => fs.chmodSync(f.dir,0o755), f => fs.chmodSync(f.dataDir,0o777),
    f => {
      const db = openDatabase(f.file);
      try { db.exec('DELETE FROM keyring'); } finally { db.close(); }
    },
    f => {
      const db = openDatabase(f.file);
      try { db.exec('CREATE TABLE unknown(id INTEGER)'); } finally { db.close(); }
    }
  ]) {
    const f = setup(t);
    assert.equal(f.gate.reserve(sample),'ok');
    change(f);
    const before = fs.existsSync(f.file) ? fs.readFileSync(f.file) : null;
    assert.equal(f.make().reserve({ ...sample, chatKey:'private:322' }),'unavailable');
    assert.deepEqual(fs.existsSync(f.file) ? fs.readFileSync(f.file) : null, before);
  }
});

linux('writer contention is bounded and a failed commit rolls back the insertion', t => {
  const f = setup(t);
  assert.equal(f.gate.reserve(sample),'ok');
  const claim = { chatKey:'private:44', mid:-50 };
  for (const begin of ['BEGIN IMMEDIATE', 'BEGIN']) {
    const blocker = openDatabase(f.file);
    try {
      blocker.exec(begin);
      blocker.prepare('SELECT * FROM tickets').all();
      const since = performance.now();
      assert.equal(f.make().reserve(claim),'unavailable');
      assert.ok(performance.now() - since < 1500);
    } finally { blocker.exec('ROLLBACK'); blocker.close(); }
    assert.equal(f.query('SELECT * FROM tickets').length,1);
  }
  assert.equal(f.make().reserve(claim),'ok');
});

linux('independent processes can share only one last ticket', async t => {
  const f = setup(t);
  for (let i = 1; i < 12; i++) assert.equal(f.gate.reserve({chatKey:'private:'+i,mid:1}),'ok');
  const code = 'import {createVideoTickets} from '+JSON.stringify(probe)+';'+
    'const gate=createVideoTickets({dataDir:process.argv[1],now:()=>'+start+'});'+
    'console.log(gate.reserve({chatKey:"private:"+process.argv[2],mid:2}))';
  const results = await Promise.all([31,32,33,34].map(async id => {
    const {stdout} = await promisify(execFile)(process.execPath, ['--input-type=module','-e',code,f.dataDir,String(id)], { timeout:10000 });
    return stdout.trim();
  }));
  assert.equal(results.filter(r=>r==='ok').length,1);
  assert.ok(results.every(r=>['ok','budget','unavailable'].includes(r)));
  assert.equal(f.query('SELECT * FROM tickets').length,12);
});

linux('abrupt exit after reservation cannot restore the spent chance', t => {
  const f = setup(t);
  const code = 'import {createVideoTickets} from '+JSON.stringify(probe)+';'+
    'const gate=createVideoTickets({dataDir:process.argv[1],now:()=>'+start+'});'+
    'if(gate.reserve('+JSON.stringify(sample)+')!=="ok")process.exit(3);process.kill(process.pid,"SIGKILL");';
  const child = spawnSync(process.execPath,['--input-type=module','-e',code,f.dataDir],{timeout:10000});
  assert.equal(child.signal,'SIGKILL');
  assert.equal(f.make().reserve(sample),'duplicate');
});
