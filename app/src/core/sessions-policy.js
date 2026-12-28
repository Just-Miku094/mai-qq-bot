// 运行中会话的落盘间隔：小于 2 秒等于没节流，大于 60 秒崩溃丢的进度太多。
export function clampPersistMs(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 10000;
  return Math.min(60000, Math.max(2000, Math.round(n)));
}

/** 压缩天数：0 是合法值（关闭），非法值回落到 fallback。 */
export function clampDays(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(3650, Math.round(n));
}

/** 总量上限（MB）：0 是合法值（不限制），非法值回落到 fallback。 */
export function clampMb(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(1024 * 1024, Math.round(n));
}
