// The waiting list is bounded (32). Only its per-conversation heads compete.
// Keep rotation state only while a lane owns a slot or has waiting requests.
export function createMediaQueue({ waitMs, now = () => performance.now(), borrowMs = 24 }) {
  const waiting = [];
  const lanes = new Map();
  let turn = 0;

  function push(item) {
    item.since = now();
    waiting.push(item);
    if (!lanes.has(item.key)) lanes.set(item.key, { active: 0, last: 0 });
  }

  function prune(key) {
    if (!lanes.get(key).active && !waiting.some(item => item.key === key)) lanes.delete(key);
    if (!lanes.size) turn = 0;
  }

  function remove(item) {
    const index = waiting.indexOf(item);
    if (index < 0) return false;
    waiting.splice(index, 1);
    prune(item.key);
    return true;
  }

  function release(key) {
    lanes.get(key).active--;
    prune(key);
  }

  function next(free) {
    if (!waiting.length) return {};
    const t = now();
    const first = waiting[0];
    // A blocked event loop can delay the timeout callback past admission.
    if (t - first.since >= waitMs) return { expired: first };
    // Promote waiting heads, not a whole conversation's backlog. Even if
    // every head is old, keep rotating between them instead of reverting to FIFO.
    const seen = new Set();
    let best, winner, bestRank, delay;
    for (const item of waiting) {
      if (seen.has(item.key)) continue;
      seen.add(item.key);
      const aged = t - item.since >= waitMs / 2;
      if (item.bytes > free && !aged) continue;
      const lane = lanes.get(item.key);
      // A short grace for simultaneous bursts, only for a named lane's second
      // slot. Untagged background work keeps the existing immediate admission.
      if (!aged && item.key && lane.active && t - item.since < borrowMs) {
        delay = Math.ceil(borrowMs - (t - item.since));
        continue;
      }
      const rank = (aged ? 0 : 2) + Number(lane.active > 0);
      if (!winner || rank < bestRank || (rank === bestRank && lane.last < winner.last)) {
        bestRank = rank;
        winner = lane;
        best = item;
      }
    }
    // A promoted head may need the other slot to finish before its bytes
    // fit. Do not feed smaller work indefinitely at its expense.
    if (best && best.bytes > free) return {};
    return best ? { item: best } : { delay };
  }

  function take(item) {
    const lane = lanes.get(item.key);
    lane.active++;
    lane.last = ++turn;
    remove(item);
  }

  return { push, remove, next, take, release, get length() { return waiting.length; } };
}
