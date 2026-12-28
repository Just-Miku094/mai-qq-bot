import { registerSourceContext } from './fact-source.js';

// The message commit always precedes invalidation. If the memory store is
// offline, locked or not yet open, the next projection still checks the row.
const indexes = new WeakMap();

export function invalidateSource(messages, chatKey, mid) {
  indexes.get(messages?.db)?.recall(chatKey, String(mid));
}

export function startFactMaintenance(messages, facts, context) {
  if (!messages?.db || typeof facts?.repairFacts !== 'function') return () => {};
  registerSourceContext(messages, context);
  let closed = false, timer, cursor = 0, failures = 0;
  const schedule = delay => {
    if (closed || timer) return;
    timer = setTimeout(repair, delay);
    timer.unref?.();
  };
  const report = () => context.log?.('[living-memory] 凭据修补延后，仍逐条核验原话');
  function repair() {
    timer = null;
    if (closed) return;
    try {
      const batch = facts.repairFacts(messages, { cursor, limit: 64 });
      failures = 0;
      cursor = batch.done ? 0 : batch.cursor;
      if (!batch.done) schedule(20);
    } catch {
      if (!failures) report();
      if (++failures <= 3) schedule(1000 * failures);
    }
  }
  const index = {
    recall(chatKey, mid) {
      if (closed) return;
      try { facts.invalidateFacts(chatKey, mid); } catch {
        // Retry even if the failed row was behind the repair cursor.
        cursor = 0;
        if (!timer) report();
        schedule(500);
      }
    }
  };
  indexes.set(messages.db, index);
  schedule(0);
  return () => {
    closed = true;
    clearTimeout(timer);
    if (indexes.get(messages.db) === index) indexes.delete(messages.db);
  };
}
