// 日常维护只能在同一同步调用内临时取消锁等待，不可把此设置带入业务读写。
// 只维护 main：附加库的 checkpoint 结果会掩盖主库状态。
export function maintainSqlite(db) {
  const result = { checkpointed: false, optimized: false };
  let timeout;
  try {
    if (db.isTransaction) return result;
    timeout = db.prepare('PRAGMA busy_timeout').get()?.timeout;
    if (!Number.isSafeInteger(timeout) || timeout < 0) return result;
    db.exec('PRAGMA busy_timeout=0');
    try {
      const mode = db.prepare('PRAGMA main.journal_mode').get()?.journal_mode;
      if (mode === 'wal') {
        // 有未结束的读快照时，TRUNCATE 可能返回 busy=1 而不抛异常。
        const row = db.prepare('PRAGMA main.wal_checkpoint(TRUNCATE)').get();
        result.checkpointed = row?.busy === 0 && row.log === 0 && row.checkpointed === 0;
      } else if (mode) {
        result.checkpointSkipped = true;
      }
    } catch { /* 只读或锁冲突不阻止独立尝试 optimize */ }
    try {
      // 内置 SQLite (>= 3.46) 在 optimize 内部临时限制 ANALYZE 工作量。
      db.exec('PRAGMA main.optimize');
      result.optimized = true;
    } catch { /* 统计刷新失败留给下一轮 */ }
  } catch { /* 已关闭或读不到原始超时值时跳过维护 */ }
  finally {
    if (Number.isSafeInteger(timeout) && timeout > 0) {
      try { db.exec(`PRAGMA busy_timeout=${timeout}`); }
      catch { /* 连接已失效，不能让维护任务抛出 */ }
    }
  }
  return result;
}
