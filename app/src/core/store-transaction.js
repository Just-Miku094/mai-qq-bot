// Nested store operations share the outer write lock, commit and rollback.
// Keep transactionDepth on the receiving store so callbacks and overrides see it.
export function transaction(store, fn) {
  if (store.transactionDepth > 0) return fn();
  store.db.exec('BEGIN IMMEDIATE');
  store.transactionDepth += 1;
  let committed = false;
  try {
    const result = fn();
    store.db.exec('COMMIT');
    committed = true;
    return result;
  } catch (error) {
    // 回滚失败（COMMIT 已抛出 / 连接坏了）不能把原始错误吞掉：附在 cause 上再抛原错误
    //（2026-10-12 审查：原先裸 ROLLBACK 抛出会顶替掉真正的失败原因）。
    if (!committed) {
      try { store.db.exec('ROLLBACK'); } catch (rollbackError) { error.cause ??= rollbackError; }
    }
    throw error;
  } finally {
    store.transactionDepth -= 1;
  }
}
