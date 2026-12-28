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
