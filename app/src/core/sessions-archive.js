import fs from 'node:fs';
import path from 'node:path';
import { listSessionFiles } from './session-files.js';
import { tryArchiveLock } from './sessions-archive-lock.js';
import {
  SESSIONS_DIR, archiveId, assertArchiveDirectory, decodeSession, readArchive, sameInode
} from './sessions-archive-io.js';

export { SESSIONS_DIR };

export function sessionFile(id) {
  return path.join(SESSIONS_DIR, id + '.json');
}

export function sessionFiles() {
  assertArchiveDirectory();
  return listSessionFiles(SESSIONS_DIR).filter(f => archiveId(f.id));
}

// A failed enumeration must never truncate the index.
export function trySessionFiles() {
  try { return sessionFiles(); }
  catch { return null; }
}

export function stillExists(file) {
  try {
    fs.lstatSync(file);
    return true;
  } catch (error) {
    return error?.code !== 'ENOENT';
  }
}

function readOne(file, id, compressed) {
  try {
    if (file !== sessionFile(id) + (compressed ? '.gz' : '')) return null;
    const { raw } = readArchive(file, compressed);
    return decodeSession(raw, id);
  } catch { return null; }
}

export function readAnySession(entry) {
  if (entry.primary) {
    const data = readOne(entry.primary.file, entry.primary.id, false);
    if (data) return data;
  }
  return entry.gz ? readOne(entry.gz.file, entry.gz.id, true) : null;
}

export function groupBySession(files) {
  const byId = new Map();
  for (const f of files) {
    const cur = byId.get(f.id) || {};
    if (f.compressed) cur.gz = f;
    else cur.primary = f;
    byId.set(f.id, cur);
  }
  return byId;
}

export function readStored(id) {
  if (!archiveId(id)) return null;
  const file = sessionFile(id);
  return readOne(file, id, false) || readOne(file + '.gz', id, true);
}

function gone(pid) {
  try { process.kill(Number(pid), 0); }
  catch (error) { return error?.code === 'ESRCH'; }
  return false;
}

function cleanupOne(name, cutoff) {
  const arc = /^([a-zA-Z0-9_-]+)\.json\.gz\.(\d+)\.[a-f0-9]{24}\.arc\.tmp$/u.exec(name);
  const normal = /^([a-zA-Z0-9_-]+)\.json(?:\.gz)?\.\d+(?:\.\d+)?\.tmp$/u.exec(name);
  const index = /^\.sessions-index\.jsonl\.\d+\.tmp$/u.test(name);
  if (!arc && !normal && !index) return;
  const id = arc?.[1] || normal?.[1];
  const release = index ? () => {} : tryArchiveLock(id);
  if (!release) return;
  try {
    const file = path.join(SESSIONS_DIR, name);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || (process.getuid && stat.uid !== process.getuid())) return;
    if (arc) {
      // A SIGKILL immediately after linkSync can leave two names for our
      // staged inode. Only release the staging name, never the published one.
      if (!gone(arc[2])) return;
      if (stat.nlink === 2) {
        if (!sameInode(stat, fs.lstatSync(sessionFile(id) + '.gz'))) return;
      } else if (stat.nlink !== 1) return;
    } else if (stat.nlink !== 1 || stat.mtimeMs >= cutoff) return;
    assertArchiveDirectory();
    if (sameInode(stat, fs.lstatSync(file))) fs.unlinkSync(file);
  } finally { release(); }
}

export function cleanupTmp() {
  try {
    assertArchiveDirectory();
    const cutoff = Date.now() - 60 * 60 * 1000;
    for (const name of fs.readdirSync(SESSIONS_DIR)) {
      if (name.endsWith('.tmp')) {
        try { cleanupOne(name, cutoff); } catch { /* Keep uncertain files. */ }
      }
    }
  } catch { /* Unavailable directories are not empty. */ }
}
