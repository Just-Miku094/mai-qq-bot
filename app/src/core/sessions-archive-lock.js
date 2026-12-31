import { archiveId } from './sessions-archive-io.js';

// The process-wide instance lock prevents a second writer service. This lock
// covers sibling registries and the gap while gzip yields to the thread pool.
const held = new Set();
// This is a reservation, not a held lock. Only the original terminal job
// may continue a publication while its registry is backing off.
export const liveTerminals = new Map();
export function tryArchiveLock(id) {
  if (!archiveId(id) || held.has(id)) return null;
  held.add(id);
  let released = false;
  return () => {
    if (!released) held.delete(id);
    released = true;
  };
}
