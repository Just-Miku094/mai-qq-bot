// Match the partial index predicate exactly. Only fixed application states enter SQL.
const QUEUE_STATES = Object.freeze(['pending', 'leased', 'held', 'deferred']);
export const QUEUE_PREDICATE = "state IN ('" + QUEUE_STATES.join("','") + "')";

const EMPTY_QUEUE = Object.fromEntries(QUEUE_STATES.map(state => [state, 0]));

export function emptyQueueCounts() {
  return { ...EMPTY_QUEUE };
}
