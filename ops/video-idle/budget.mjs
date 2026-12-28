// One durable grant before polling, one short-lived in-process capability for
// its result. A missing response, cancellation or invalid item never refunds it.
import fs from 'node:fs';
import path from 'node:path';
import { createHmac, randomBytes } from 'node:crypto';
import { openDatabase } from '../../app/src/core/sqlite.js';

const HOUR = 3600000;
const DAY = 24 * HOUR;
const TTL = 60000;
const NAME = 'idle.sqlite';
const { O_RDONLY, O_WRONLY, O_DIRECTORY, O_NOFOLLOW, O_CREAT, O_EXCL } = fs.constants;
const schema = 'CREATE TABLE budget (id INTEGER PRIMARY KEY CHECK(id=1), secret BLOB NOT NULL CHECK(length(secret)=32), payload TEXT NOT NULL CHECK(length(payload)<=2048), seal BLOB NOT NULL CHECK(length(seal)=32)) STRICT';

function requireSafe(condition) {
  if (!condition) throw new Error('invalid idle ledger');
}

function same(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

function own(st, dir = false) {
  return st.uid === process.getuid() && (st.mode & 0o7777) === (dir ? 0o700 : 0o600)
    && (dir ? st.isDirectory() : st.isFile() && st.nlink === 1);
}

function pinned(dir, run) {
  const fd = fs.openSync(dir, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  try {
    const st = fs.fstatSync(fd);
    requireSafe(st.isDirectory() && st.uid === process.getuid() && !(st.mode & 0o022));
    const ref = '/proc/self/fd/' + fd;
    const check = () => requireSafe(same(st, fs.lstatSync(dir)) && fs.realpathSync.native(ref) === dir);
    check();
    return run(fd, ref, st, check);
  } finally { fs.closeSync(fd); }
}

function withFile(dataDir, create, run) {
  requireSafe(process.platform === 'linux' && typeof dataDir === 'string' && path.isAbsolute(dataDir)
    && !dataDir.split('/').includes('..'));
  const base = path.resolve(dataDir);
  requireSafe(base !== '/' && fs.realpathSync.native(base) === base);
  return pinned(base, (parent, baseRef, _owner, checkBase) => {
    let fresh = false;
    const root = path.join(base, 'video-idle');
    if (create) {
      try {
        fs.mkdirSync(path.join(baseRef, 'video-idle'), { mode: 0o700 });
        fs.fsyncSync(parent);
        fresh = true;
      } catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    return pinned(root, (dir, ref, owner, checkRoot) => {
      requireSafe(own(owner, true));
      const file = path.join(ref, NAME);
      if (fresh) {
        fs.closeSync(fs.openSync(file, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600));
        fs.fsyncSync(dir);
      }
      const before = fs.lstatSync(file);
      requireSafe(own(before) && (fresh || before.size > 0) && before.size <= 512 * 1024);
      const check = () => {
        checkBase();
        checkRoot();
        const after = fs.lstatSync(file);
        requireSafe(own(after) && same(before, after) && own(fs.lstatSync(root),true)
          && fs.realpathSync.native(file) === path.join(root, NAME));
        for (const name of fs.readdirSync(ref)) {
          if (name === NAME) continue;
          requireSafe(name === NAME + '-journal' && own(fs.lstatSync(path.join(ref,name))));
        }
      };
      check();
      const db = openDatabase(file);
      try {
        db.exec('PRAGMA busy_timeout=20; PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL');
        requireSafe(db.prepare('PRAGMA journal_mode').get().journal_mode === 'delete');
        db.exec('BEGIN IMMEDIATE');
        check();
        const result = run(db, fresh);
        check();
        db.exec('COMMIT');
        check();
        return result;
      } finally {
        db.close();
      }
    });
  });
}

const stamp = n => Number.isSafeInteger(n) && n >= 0;
const digest = (key, value) => createHmac('sha256',key).update(value).digest();

// One sealed, bounded record also protects against accidental truncation,
// deleted rows and structurally valid corruption. The key is local to this
// ledger; this is not protection against an owner restoring an old file.
function transact(dataDir, create, time, run) {
  requireSafe(stamp(time));
  return withFile(dataDir, create, (db,fresh) => {
    if (fresh) db.exec(schema);
    const tables = db.prepare('SELECT sql FROM sqlite_schema').all();
    requireSafe(tables.length === 1 && tables[0].sql === schema);
    requireSafe(db.prepare('PRAGMA quick_check(1)').get().quick_check === 'ok');
    const row = db.prepare('SELECT * FROM budget WHERE id=1').get();
    const key = fresh ? randomBytes(32) : row?.secret;
    requireSafe(key instanceof Uint8Array && key.length === 32);
    let state = {high:time, attempts:[], seen:[]};
    if (!fresh) {
      requireSafe(digest(key,'state/'+row.payload).equals(row.seal));
      state = JSON.parse(row.payload);
      const {high, attempts, seen} = state;
      requireSafe(stamp(high) && high <= time && Array.isArray(attempts) && attempts.length <= 2
        && attempts.every(at=>stamp(at) && at<=high) && Array.isArray(seen) && seen.length<=3
        && seen.every(([at,tag])=>stamp(at) && at<=high && /^[a-f0-9]{64}$/.test(tag)));
    }
    state.high = time;
    state.attempts = state.attempts.filter(at=>at > time-DAY);
    state.seen = state.seen.filter(([at])=>at > time-DAY);
    const result = run(state, key);
    const payload = JSON.stringify(state);
    const seal = digest(key,'state/'+payload);
    const change = fresh
      ? db.prepare('INSERT INTO budget VALUES(1,?,?,?)').run(key,payload,seal)
      : db.prepare('UPDATE budget SET payload=?, seal=? WHERE id=1').run(payload,seal);
    requireSafe(change.changes===1);
    return result;
  });
}

export function createIdleBudget({dataDir, now=Date.now}={}) {
  const permits = new WeakMap();
  return Object.freeze({
    reserve() {
      try {
        const at = now();
        const receipt = transact(dataDir,true,at,({attempts},key)=>{
          if (attempts.length >= 2) return {status:'budget'};
          if (attempts.some(start=>start > at-HOUR)) return {status:'cooldown'};
          attempts.push(at);
          return {status:'ok',anchor:digest(key,'grant/'+at)};
        });
        if (receipt.status !== 'ok') return receipt;
        const ticket = Object.freeze(Object.create(null));
        permits.set(ticket,{at,anchor:receipt.anchor,created:performance.now()});
        return {status:'ok',ticket};
      } catch { return {status:'unavailable'}; }
    },
    claim(ticket,bvid) {
      const receipt = permits.get(ticket);
      if (!receipt) return 'invalid';
      permits.delete(ticket);
      if (typeof bvid !== 'string' || !/^BV[a-zA-Z0-9]{10}$/.test(bvid)) return 'invalid';
      try {
        const time = now();
        return transact(dataDir,false,time,({attempts,seen},key)=>{
          requireSafe(digest(key,'grant/'+receipt.at).equals(receipt.anchor));
          if (!attempts.includes(receipt.at) || time-receipt.at>=TTL
              || performance.now()-receipt.created>=TTL) return 'invalid';
          const tag = digest(key,'item/'+bvid).toString('hex');
          if (seen.some(([,value])=>value===tag)) return 'seen';
          // Claim time can lag reservation by up to a minute. Keep this
          // window independent so the boundary never exposes the BV early.
          requireSafe(seen.length<3);
          seen.push([time,tag]);
          return 'ok';
        });
      } catch { return 'unavailable'; }
    }
  });
}
