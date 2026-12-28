import fs from 'node:fs';
import { sessionFile } from './sessions-archive.js';
import {
  archiveId, assertArchiveDirectory, assertUnchanged, decodeSession, readArchive, syncArchiveDirectory
} from './sessions-archive-io.js';
import { tryArchiveLock } from './sessions-archive-lock.js';
import { discardWrite } from './sessions-persistence.js';
import { isSettlementPending } from './sessions-settlement.js';

// Only a waiting object created by this registry can authorize deletion. Never
// adopt a restored object, a copied map entry or a caller-supplied filename.
const owners = new WeakMap();
export function rememberWaiting(registry, session) {
  if (session.status !== 'waiting') return;
  const { id, chatKey, startedAt } = session;
  owners.set(session, { registry, id, chatKey, startedAt });
}

export function forgetWaiting(session) {
  owners.delete(session);
}

function untouched(s, ticket) {
  return s.id === ticket.id && s.chatKey === ticket.chatKey && s.startedAt === ticket.startedAt
    && s.status === 'waiting' && s.endedAt === null && s.finishReason == null
    && s.usage && !Array.isArray(s.usage) && typeof s.usage === 'object'
    && s.usage.totalTokens === 0 && Object.values(s.usage).every(value => value === 0)
    && Array.isArray(s.sent) && s.sent.length === 0 && !s.visibleReply
    && s.outcome == null && s.rounds === 0 && (s.webSearchCount ?? 0) === 0
    && (s.callUsage === undefined || (Array.isArray(s.callUsage) && s.callUsage.length === 0))
    && Array.isArray(s.messages) && s.messages.length === 0 && s.inputRound === 0;
}

// A queued write can already contain evidence absent from the next update.
export function observeWaiting(session) {
  const ticket = owners.get(session);
  if (ticket && !untouched(session, ticket)) owners.delete(session);
}

function missing(file) {
  // A dangling link is a conflict too. Treat only ENOENT as absence.
  return !fs.lstatSync(file, { throwIfNoEntry: false });
}

export function discardSession(registry, id) {
  if (!archiveId(id)) return false;
  const session = registry.current.get(id);
  const ticket = owners.get(session);
  if (!ticket || ticket.registry !== registry || ticket.id !== id || !untouched(session, ticket)) return false;
  const unlock = tryArchiveLock(id);
  if (!unlock) return false;
  try {
    if (isSettlementPending(id)) return false;
    assertArchiveDirectory();
    const file = sessionFile(ticket.id);
    const gzip = file + '.gz';
    // A valid waiting session has no compressed copy. Never unlink an
    // unexpected sibling, even if the primary file is missing.
    if (!missing(gzip)) return false;
    if (!missing(file)) {
      const { raw, stat } = readArchive(file);
      if (!untouched(decodeSession(raw, ticket.id), ticket) || !missing(gzip)) return false;
      assertUnchanged(file, stat);
      fs.unlinkSync(file);
    }
    syncArchiveDirectory();
    if (!missing(file) || !missing(gzip)) return false;
    // No await from file validation through retirement. The other writer's
    // final generation check will drop its temporary even if already written.
    discardWrite(registry, id);
    owners.delete(session);
    registry.current.delete(id);
    registry._lastPersistAt?.delete(id);
    registry._indexRecords.delete(id);
    registry.index = registry.index.filter(row => row.id !== id);
    registry._statsCache = null;
    return true;
  } catch {
    // Retain the live entry on an I/O fault, allowing a later retry. An
    // index entry alone is neither proof of deletion nor required for it.
    console.error('[sessions] waiting cleanup failed');
    return false;
  } finally {
    unlock();
  }
}
