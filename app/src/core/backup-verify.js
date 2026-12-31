// All operations run on a temporary extraction, never on a live database.
// A second, private copy allows SQLite to reconstruct its own shared memory.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from './sqlite.js';
import { businessSchemas } from './backup-schema.js';
import { verifySnapshot } from './backup-snapshot.js';

function requireValid(value, code = 'database') {
  if (!value) throw Object.assign(new Error(code), { code });
}

function inspectTree(root, maxDepth, check) {
  const files = new Map();
  const dirs = new Set();
  function visit(dir, depth) {
    check();
    requireValid(depth <= maxDepth && fs.lstatSync(dir).isDirectory());
    for (const name of fs.readdirSync(dir)) {
      check();
      const full = path.join(dir, name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      const st = fs.lstatSync(full);
      if (st.isDirectory()) {
        requireValid(!/\.sqlite(?:-(?:wal|shm|journal))?$/i.test(name));
        dirs.add(rel);
        visit(full, depth + 1);
      } else {
        requireValid(st.isFile() && st.nlink === 1);
        files.set(rel, st.size);
      }
    }
  }
  visit(root, 0);
  for (const name of files.keys()) {
    const sidecar = /^(.+\.sqlite)-(wal|shm|journal)$/i.exec(name);
    if (sidecar) requireValid(files.has(sidecar[1]) && sidecar[2] !== 'journal'
      && sidecar[2] === sidecar[2].toLowerCase() && sidecar[1] !== '.auto-update.guard.sqlite');
  }
  const names = [...files.keys()].filter(name => /\.sqlite$/i.test(name)
    && !(name === '.auto-update.guard.sqlite' && files.get(name) === 0));
  return { files, names, dirs };
}

export function listSqliteFiles(root, maxDepth = 32) {
  return inspectTree(root, maxDepth, () => {}).names.map(name => path.join(root, name));
}

function verifyLegacy(db, root, files, check) {
  const done = db.prepare('SELECT 1 FROM migrations WHERE name=?');
  const plain = obj => obj && typeof obj === 'object' && !Array.isArray(obj);
  const scalar = val => typeof val === 'string' || Number.isSafeInteger(val);
  for (const [name, bytes] of files) {
    const match = /^messages\/((group|private)_(\d+)\.json)$/.exec(name);
    if (!match || done.get(match[1])) continue;
    check();
    requireValid(bytes > 0 && bytes <= 32 * 1024 ** 2, 'legacy');
    let state;
    try { state = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(path.join(root, name)))); }
    catch { requireValid(false, 'legacy'); }
    const chat = match[2] + ':' + match[3];
    requireValid(plain(state) && (state.chatKey === undefined || state.chatKey === chat) && Array.isArray(state.messages), 'legacy');
    for (const m of state.messages) {
      check();
      requireValid(plain(m) && (m.chatKey === undefined || m.chatKey === chat)
        && (m.mid == null || scalar(m.mid)) && (m.senderId == null || scalar(m.senderId))
        && (m.ts == null || (scalar(m.ts) && Number.isFinite(Number(m.ts))))
        && (m.text === undefined || typeof m.text === 'string') && (m.media == null || Array.isArray(m.media))
        && (m.text !== undefined || m.media?.length) && (m.reply == null || plain(m.reply))
        && [m.self, m.read].every(v => v == null || typeof v === 'boolean' || v === 0 || v === 1), 'legacy');
    }
  }
}

function verifyFile(db, name, snapshot, root, files, check) {
  db.exec('PRAGMA busy_timeout=0; PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; BEGIN');
  requireValid(db.prepare('PRAGMA page_count').get().page_count === snapshot.pages);
  requireValid(db.prepare('PRAGMA page_size').get().page_size === snapshot.page);
  const rows = db.prepare('PRAGMA integrity_check').all();
  requireValid(rows.length === 1 && rows[0].integrity_check === 'ok');
  requireValid(!db.prepare('PRAGMA foreign_key_check').get());
  check();
  const verify = businessSchemas.get(name);
  if (verify) {
    requireValid(db.prepare('PRAGMA user_version').get().user_version === 0, 'schema');
    try { verify(db); }
    catch { requireValid(false, 'schema'); }
  }
  if (name === 'messages.sqlite') verifyLegacy(db, root, files, check);
}

function checkCopy(parent, root, name, files, check) {
  const sizes = { main: files.get(name), wal: files.get(name + '-wal'), shm: files.get(name + '-shm') };
  if (name === 'video-watch/tickets.sqlite') requireValid(sizes.main <= 512 * 1024 && sizes.wal === undefined);
  const space = fs.statfsSync(parent);
  requireValid(space.bavail * space.bsize >= 256 * 1024 ** 2 + sizes.main + (sizes.wal || 0) + (sizes.shm || 0), 'space');
  const dir = fs.mkdtempSync(path.join(parent, 'verify-sqlite-'));
  try {
    const tmp = path.join(dir, 'copy.sqlite');
    for (const suffix of ['', '-wal', '-shm']) {
      if (!files.has(name + suffix)) continue;
      check();
      fs.copyFileSync(path.join(root, name + suffix), tmp + suffix, fs.constants.COPYFILE_EXCL);
      requireValid(fs.statSync(tmp + suffix).size === files.get(name + suffix));
    }
    const snapshot = verifySnapshot(tmp, sizes, check);
    if (sizes.shm !== undefined) fs.unlinkSync(tmp + '-shm');
    const db = openDatabase(tmp, { readOnly: true });
    try { verifyFile(db, name, snapshot, root, files, check); }
    finally { db.close(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

export function verifyBackupDatabases(dataRoot, opts = {}) {
  let count = 0;
  const check = opts.check || (() => {});
  try {
    const root = path.resolve(dataRoot);
    const work = fs.realpathSync(opts.workDir || os.tmpdir());
    const real = fs.realpathSync(root);
    requireValid(work !== real && !work.startsWith(real + path.sep));
    const { names, files, dirs } = inspectTree(root, 32, check);
    requireValid(files.has('messages.sqlite'));
    requireValid(!files.has('.auto-update.guard.sqlite') || !files.get('.auto-update.guard.sqlite'));
    for (const name of names) {
      const lower = name.toLowerCase();
      requireValid(!businessSchemas.has(lower) || name === lower, 'schema');
    }
    requireValid(!dirs.has('video-watch') || files.has('video-watch/tickets.sqlite'), 'schema');
    for (const dir of ['messages', 'video-watch', 'memory', 'living-memory']) requireValid(!files.has(dir), 'schema');
    for (const name of names) {
      check();
      checkCopy(work, root, name, files, check);
      count++;
    }
    check();
    return { ok: true, count, message: '' };
  } catch (error) {
    const code = ['ENOSPC', 'EDQUOT'].includes(error.code) ? 'space'
      : ['legacy', 'schema', 'timeout', 'space', 'cancelled'].includes(error.code) ? error.code : 'database';
    return { ok: false, count, code, message: 'SQLite 校验失败' };
  }
}
