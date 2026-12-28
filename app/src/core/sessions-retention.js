import fs from 'node:fs';
import { sessionFiles, trySessionFiles, stillExists, groupBySession, sessionFile } from './sessions-archive.js';
import { archiveStat, assertUnchanged, decodeSession, isTerminal, readArchive } from './sessions-archive-io.js';
import { tryArchiveLock } from './sessions-archive-lock.js';
import { isSettlementPending } from './sessions-settlement.js';

function busy(registry, id) {
  const status = registry._indexRecords.get(id)?.s?.status;
  return status === 'running' || status === 'waiting' ||
    registry.current.has(id) || registry._writeStates.has(id) || isSettlementPending(id);
}

// Never let TTL, count eviction or the size budget silently accept a stale
// counterpart after compression rejected it. Keep anonymous damaged singletons
// under the old budget policy, but fail closed on I/O, ID or ownership errors.
function evict(registry, id, entry, cutoff = 0, budgetBytes = 0) {
  const release = tryArchiveLock(id);
  if (!release) return false;
  try {
    if (busy(registry, id)) return false;
    const plain = sessionFile(id);
    const gzip = plain + '.gz';
    const missing = file => !fs.lstatSync(file, { throwIfNoEntry: false });
    if ((!entry.primary && !missing(plain)) || (!entry.gz && !missing(gzip))) return false;
    const a = entry.primary ? readArchive(plain) : null;
    const b = entry.gz ? readArchive(gzip, true, a?.raw.length) : null;
    if (a && b && !a.raw.equals(b.raw)) return false;
    const size = Number(a?.stat.size || 0) + Number(b?.stat.size || 0);
    if (budgetBytes && budgetBytes !== size) return false;
    let data;
    try {
      data = decodeSession((a || b).raw, id);
    } catch (error) {
      if (!(error instanceof SyntaxError && budgetBytes && !(a && b))) return false;
    }
    if (data && !isTerminal(data.status)) return false;
    const ended = Number(data?.endedAt) || Number(data?.startedAt);
    if (cutoff && (!(ended > 0 && ended < cutoff) ||
        Number((a || b).stat.mtimeNs) / 1e6 >= cutoff)) return false;
    if (busy(registry, id)) return false;
    if (a) assertUnchanged(plain, a.stat);
    if (b) assertUnchanged(gzip, b.stat);
    // If the second unlink fails, prefer retaining the original clear file.
    if (b) {
      fs.unlinkSync(gzip);
      registry._statsCache = null;
    }
    if (a) {
      if (!missing(gzip)) return false;
      assertUnchanged(plain, a.stat);
      fs.unlinkSync(plain);
      registry._statsCache = null;
    }
    return !stillExists(plain) && !stillExists(gzip);
  } catch { return false; }
  finally { release(); }
}

function forget(registry, ids) {
  if (!ids.size) return;
  registry.index = registry.index.filter(e => !ids.has(String(e.id)));
  for (const id of ids) registry._indexRecords.delete(id);
  registry._statsCache = null;
}

export function enforceKeepFiles(registry) {
  if (!(registry.keepFiles > 0)) return;
  try {
    const byId = groupBySession(sessionFiles());
    if (byId.size <= registry.keepFiles) return;
    const dropped = new Set();
    for (const id of [...byId.keys()].sort().slice(0, byId.size - registry.keepFiles)) {
      if (evict(registry, id, byId.get(id))) dropped.add(id);
    }
    forget(registry, dropped);
  } catch { /* Unavailable archives stay in the index. */ }
}

export function pruneSessions(registry, retentionDays) {
  const days = Math.max(1, Number(retentionDays) || 90);
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  const files = trySessionFiles();
  if (!files?.length) return { removed: 0, kept: 0 };
  const byId = groupBySession(files);
  const dropped = new Set();
  for (const [id, entry] of byId) {
    try {
      // Keep the fast mtime filter. The destructive path rereads under lock.
      if (fs.lstatSync((entry.primary || entry.gz).file).mtimeMs >= cutoff) continue;
      if (evict(registry, id, entry, cutoff)) dropped.add(id);
    } catch { /* I/O failure is not permission to delete. */ }
  }
  if (registry.maxTotalBytes > 0) enforceBudget(registry, dropped);
  forget(registry, dropped);
  return { removed: dropped.size, kept: Math.max(0, byId.size - dropped.size) };
}

function enforceBudget(registry, dropped) {
  const files = trySessionFiles();
  if (!files) return;
  const byId = groupBySession(files);
  let total = 0;
  for (const [id, entry] of byId) {
    try {
      let size = 0;
      for (const item of [entry.primary, entry.gz]) {
        if (item) size += Number(archiveStat(item.file).size);
      }
      entry.bytes = size;
      total += size;
    } catch { byId.delete(id); }
  }
  if (total <= registry.maxTotalBytes) return;
  for (const id of [...byId.keys()].sort()) {
    if (total <= registry.maxTotalBytes) break;
    const entry = byId.get(id);
    if (evict(registry, id, entry, 0, entry.bytes)) {
      total -= entry.bytes;
      dropped.add(id);
    }
  }
}
