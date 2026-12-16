import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export const CHINA = 8 * HOUR;
export const JAPAN = 9 * HOUR;
export const compact = (value, cap = 500) => [...String(value ?? '').normalize('NFC')
  .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/gu,' ').trim()].slice(0,cap).join('');
export const list = x => Array.isArray(x) ? x : [];
export const object = x => x && typeof x === 'object' && !Array.isArray(x) ? x : {};
export const digest = value => createHash('sha256').update(value).digest('hex');
export const fingerprint = value => digest(JSON.stringify(value));
export const sign = (key, body) => createHmac('sha256', key).update(body).digest('hex');
export function equal(a,b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length > 0 && x.length === y.length && timingSafeEqual(x,y);
}
export function bounded(x, min, max, fallback) {
  return typeof x === 'number' && Number.isFinite(x) && x >= min && x <= max ? x : fallback;
}
export function check(condition, reason) {
  if (!condition) throw new Error(reason);
}
export function parse(text, fallback = null) {
  try { return JSON.parse(text); } catch { return fallback; }
}
export function id(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return '';
  if (typeof value === 'number' && !Number.isSafeInteger(value)) return '';
  return /^[1-9]\d{0,19}$/.test(String(value)) ? String(value) : '';
}
export function scope(key) {
  if (typeof key !== 'string') return null;
  const [kind, num, rest] = String(key).split(':');
  if (rest != null || !id(num) || !['private','group'].includes(kind)) return null;
  return {kind, id:num, key:kind+':'+num};
}
export function day(ms, offset=CHINA) {
  return new Date(ms+offset).toISOString().slice(0,10);
}
export function masked(at, periods) {
  return periods.some(([after,through]) => at > after && at <= through);
}
export function atomic(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result=fn();
    check(!result?.then,'A transaction must not wait for I/O');
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}
