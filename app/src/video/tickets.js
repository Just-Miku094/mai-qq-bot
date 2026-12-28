// Only a successful, durable reservation authorizes one network attempt.
// No refunds: a cancelled or timed-out request may already have reached the provider.
import fs from 'node:fs';
import path from 'node:path';
import { createHmac, randomBytes } from 'node:crypto';
import { openDatabase } from '../core/sqlite.js';

const DAY = 24 * 60 * 60 * 1000;
const COOLDOWN = 30 * 1000;
const LIMIT = 12;
const NAME = 'tickets.sqlite';
const { O_RDONLY, O_WRONLY, O_DIRECTORY, O_NOFOLLOW, O_CREAT, O_EXCL } = fs.constants;
const schema = [
  'CREATE TABLE keyring (id INTEGER PRIMARY KEY CHECK(id=1), secret BLOB NOT NULL CHECK(length(secret)=32)) STRICT',
  'CREATE TABLE tickets (token BLOB PRIMARY KEY CHECK(length(token)=32), scope BLOB NOT NULL CHECK(length(scope)=32), at INTEGER NOT NULL CHECK(at>=0)) STRICT'
];
function requireSafe(condition) {
  if (!condition) throw new Error('invalid video ledger');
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
    requireSafe(same(st, fs.lstatSync(dir)) && fs.realpathSync.native(ref) === dir);
    return run(fd, ref, st);
  } finally { fs.closeSync(fd); }
}

// New roots are initialized exactly once. A missing or truncated file under an
// existing root is a fault, not permission to issue twelve fresh reservations.
function withFile(dataDir, run) {
  requireSafe(process.platform === 'linux' && typeof dataDir === 'string' && path.isAbsolute(dataDir)
    && !dataDir.split('/').includes('..'));
  const base = path.resolve(dataDir);
  requireSafe(base !== '/' && fs.realpathSync.native(base) === base);
  return pinned(base, (parent, baseRef) => {
    let fresh = false;
    const root = path.join(base, 'video-watch');
    try {
      fs.mkdirSync(path.join(baseRef, 'video-watch'), { mode: 0o700 });
      fs.fsyncSync(parent);
      fresh = true;
    } catch (error) { if (error.code !== 'EEXIST') throw error; }
    return pinned(root, (dir, ref, owner) => {
      requireSafe(own(owner, true));
      const file = path.join(ref, NAME);
      if (fresh) {
        fs.closeSync(fs.openSync(file, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600));
        fs.fsyncSync(dir);
      }
      const before = fs.lstatSync(file);
      requireSafe(own(before) && (fresh || before.size > 0) && before.size <= 512 * 1024);
      for (const suffix of ['-journal', '-wal', '-shm']) {
        const st = fs.lstatSync(file + suffix, { throwIfNoEntry: false });
        requireSafe(!st || (suffix === '-journal' && !fresh && own(st)));
      }
      const check = () => {
        const after = fs.lstatSync(file);
        requireSafe(own(after) && same(before, after) && same(owner, fs.lstatSync(root))
          && fs.realpathSync.native(file) === path.join(root, NAME));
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
        // SQLite rolls an uncommitted transaction back on close.
        db.close();
      }
    });
  });
}

function reserve(db, fresh, chatKey, mid, time) {
  if (fresh) {
    for (const sql of schema) db.exec(sql);
    db.prepare('INSERT INTO keyring VALUES(1,?)').run(randomBytes(32));
  }
  const tables = db.prepare("SELECT sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all();
  requireSafe(tables.length === schema.length && tables.every((t, i) => t.sql === schema[i]));
  const secret = db.prepare('SELECT secret FROM keyring WHERE id=1').get()?.secret;
  requireSafe(secret instanceof Uint8Array && secret.length === 32);
  const hash = value => createHmac('sha256', secret).update(value).digest();
  const scope = hash('scope/' + chatKey);
  const token = hash('message/' + chatKey + '/' + mid);
  const { latest, count } = db.prepare('SELECT MAX(at) AS latest, COUNT(*) AS count FROM tickets').get();
  requireSafe(count <= LIMIT && (latest === null || (Number.isSafeInteger(latest) && latest <= time)));
  db.prepare('DELETE FROM tickets WHERE at<=?').run(time - DAY);
  if (db.prepare('SELECT 1 FROM tickets WHERE token=?').get(token)) return 'duplicate';
  if (db.prepare('SELECT 1 FROM tickets WHERE scope=? AND at>?').get(scope, time - COOLDOWN)) return 'cooldown';
  if (db.prepare('SELECT COUNT(*) AS n FROM tickets').get().n >= LIMIT) return 'budget';
  requireSafe(db.prepare('INSERT INTO tickets VALUES(?,?,?)').run(token, scope, time).changes === 1);
  return 'ok';
}

export function createVideoTickets({ dataDir, now = Date.now } = {}) {
  let closed = false;
  return Object.freeze({
    reserve(request) {
      if (closed) return 'unavailable';
      try {
        const { chatKey, mid } = request ?? {};
        if (typeof chatKey !== 'string' || !/^(?:group|private):[1-9]\d{0,19}$/u.test(chatKey)
            || !(typeof mid === 'string' || Number.isSafeInteger(mid))
            || !/^-?[1-9]\d{0,19}$/u.test(String(mid))) return 'unavailable';
        const time = now();
        if (closed || !Number.isSafeInteger(time) || time < 0) return 'unavailable';
        return withFile(dataDir, (db, fresh) => reserve(db, fresh, chatKey, String(mid), time));
      } catch { return 'unavailable'; }
    },
    close() { closed = true; }
  });
}

// Diagnostics must never enter withFile, even on first use. A SQLite read-only
// handle can still create -wal/-shm on its first query of a WAL-format file.
// Check the actual SQLite descriptor before touching any page. A second raw
// open+close of the file could release another SQLite handle's POSIX locks.
function checkHeader(expected) {
  const handles = fs.readdirSync('/proc/self/fd');
  requireSafe(handles.length <= 4096);
  let selected;
  for (const name of handles) {
    const fd = Number(name);
    let st;
    try { st = fs.fstatSync(fd); }
    catch (error) {
      if (error.code === 'EBADF') continue; // readdir's own handle is gone
      throw error;
    }
    if (!same(st, expected)) continue;
    requireSafe(selected === undefined && own(st));
    selected = fd;
  }
  requireSafe(selected !== undefined);
  const header = Buffer.alloc(20);
  requireSafe(fs.readSync(selected, header, 0, header.length, 0) === header.length
    && header.toString('latin1', 0, 16) === 'SQLite format 3\0'
    && header[18] === 1 && header[19] === 1);
}

function readWindow(file, before, check, time) {
  const db = openDatabase(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=0');
    check();
    checkHeader(before);
    check();
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA temp_store=MEMORY; BEGIN');
    requireSafe(db.prepare('PRAGMA journal_mode').get().journal_mode === 'delete');
    const { page_count: pages } = db.prepare('PRAGMA page_count').get();
    const { page_size: bytes } = db.prepare('PRAGMA page_size').get();
    requireSafe(pages * bytes === before.size);
    const tables = db.prepare("SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name").all();
    requireSafe(tables.length === schema.length && tables.every((t, i) => t.sql === schema[i]));
    requireSafe(db.prepare('PRAGMA integrity_check(1)').get().integrity_check === 'ok');
    requireSafe(db.prepare('SELECT COUNT(*) AS n FROM keyring WHERE id=1').get().n === 1);
    const { total, invalid, used } = db.prepare(
      'SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE at<0 OR at>?) AS invalid, '
      + 'COUNT(*) FILTER (WHERE at>? AND at<=?) AS used FROM tickets'
    ).get(time, time - DAY, time);
    requireSafe(total <= LIMIT && invalid === 0);
    check();
    return { state: 'ready', used, remaining: LIMIT - used };
  } finally {
    // Closing ends the deferred read transaction, including on busy/corrupt.
    db.close();
  }
}

export function readVideoQuota(options = {}) {
  try {
    const { dataDir, now = Date.now } = options;
    const time = now();
    requireSafe(Number.isSafeInteger(time) && time >= 0);
    requireSafe(process.platform === 'linux' && typeof dataDir === 'string' && path.isAbsolute(dataDir)
      && !dataDir.split('/').includes('..'));
    const base = path.resolve(dataDir);
    requireSafe(base !== '/' && fs.realpathSync.native(base) === base);
    return pinned(base, (_parent, baseRef, parent) => {
      const root = path.join(base, 'video-watch');
      const child = path.join(baseRef, 'video-watch');
      const first = fs.lstatSync(child, { throwIfNoEntry: false });
      if (!first) {
        requireSafe(same(parent, fs.lstatSync(base)) && fs.realpathSync.native(base) === base);
        return { state: 'missing' };
      }
      requireSafe(own(first, true));
      return pinned(root, (_dir, ref, owner) => {
        requireSafe(same(first, owner) && own(owner, true));
        const file = path.join(ref, NAME);
        const before = fs.lstatSync(file);
        requireSafe(own(before) && before.size > 0 && before.size <= 512 * 1024);
        const check = () => {
          const after = fs.lstatSync(file);
          const current = fs.lstatSync(child);
          requireSafe(own(after) && same(before, after) && before.size === after.size
            && before.ctimeMs === after.ctimeMs && own(current, true) && same(owner, current)
            && owner.ctimeMs === current.ctimeMs && same(parent, fs.lstatSync(base))
            && fs.realpathSync.native(file) === path.join(root, NAME));
          for (const suffix of ['-journal', '-wal', '-shm']) {
            requireSafe(!fs.lstatSync(file + suffix, { throwIfNoEntry: false }));
          }
        };
        check();
        const result = readWindow(file, before, check, time);
        check();
        return result;
      });
    });
  } catch { return { state: 'unknown' }; }
}
