import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { check, privateDir, replace, retire, snapshot, syncDir } from './sessions-durable.js';

const today = path.join(DATA_DIR, 'usage-today.json');
export const days = path.join(DATA_DIR, '.usage-days');
const seal = ids => createHash('sha256').update(JSON.stringify(ids)).digest('hex');
const fields = ['promptTokens', 'completionTokens', 'totalTokens', 'cachedTokens', 'runs', 'webSearchCount'];
const object = x => x && typeof x === 'object' && !Array.isArray(x);
const amount = x => Number.isFinite(x) && x >= 0;
const uuid = id => typeof id === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(id);
function validate(data, receipt = false) {
  check(object(data) && typeof data.dayKey === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(data.dayKey));
  for (const k of [...fields, 'estimatedYuan', 'unpricedRuns']) {
    if (receipt || Object.hasOwn(data, k)) check(amount(data[k]));
  }
  if (receipt) {
    check(data.runs === 1 && [0, 1].includes(data.unpricedRuns));
    check(Object.keys(data).length === fields.length + 3);
  }
  if (Object.hasOwn(data, 'byFeature')) check(object(data.byFeature));
  if (Object.hasOwn(data, '_sessionReceipts')) {
    check(Array.isArray(data._sessionReceipts) && data._sessionReceipts.every(uuid)
      && new Set(data._sessionReceipts).size === data._sessionReceipts.length);
  }
  if (Object.hasOwn(data, '_receiptSeal') || Object.hasOwn(data, '_sessionReceipts')) {
    check(Array.isArray(data._sessionReceipts) && data._receiptSeal === seal(data._sessionReceipts));
  }
  return data;
}

export function checkDelta(delta, key) {
  check(uuid(key));
  validate(delta, true);
}

function add(data, delta, feature) {
  for (const name of [...fields, 'estimatedYuan', 'unpricedRuns']) {
    if (name === 'unpricedRuns' && !delta[name]) continue;
    data[name] = (data[name] ?? 0) + delta[name];
    check(amount(data[name]));
  }
  data.byFeature ??= {};
  const key = String(feature || 'external').slice(0, 40) || 'external';
  const b = Object.hasOwn(data.byFeature, key) ? data.byFeature[key] : {};
  check(object(b));
  for (const [name, value] of [['tokens', delta.totalTokens], ['cost', delta.estimatedYuan], ['calls', 1]]) {
    if (Object.hasOwn(b, name)) check(amount(b[name]));
    b[name] = (b[name] ?? 0) + value;
    check(amount(b[name]));
  }
  Object.defineProperty(data.byFeature, key, { value: b, enumerable: true, writable: true, configurable: true });
}

// Bind recovery to the day and counter frontier. External buckets can grow
// independently, but every additional run must have a corresponding key.
// A missing ledger or lost keys are not permission to charge from zero.
function noHistory() {
  if (!fs.lstatSync(days, { throwIfNoEntry: false })) return true;
  privateDir(days);
  const dir = fs.opendirSync(days);
  try { return dir.readSync() === null; }
  finally { dir.closeSync(); }
}

export function frontier(dayKey) {
  try {
    const prior = snapshot(today);
    if (!prior) return noHistory() ? { absent: true } : null;
    const data = validate(JSON.parse(prior.raw));
    if (data.dayKey < dayKey) return { rollover: data.dayKey };
    if (data.dayKey > dayKey) return null;
    const ids = data._sessionReceipts ?? [];
    return { runs: data.runs ?? 0, tokens: data.totalTokens ?? 0, count: ids.length, prefix: seal(ids) };
  } catch { return null; }
}

export function checkStart(start, dayKey) {
  check(object(start));
  const n = Object.keys(start).length;
  if (n === 1 && start.absent === true) return;
  if (n === 1 && typeof start.rollover === 'string') {
    check(/^\d{4}-\d{2}-\d{2}$/u.test(start.rollover) && start.rollover < dayKey);
    return;
  }
  check(n === 4 && amount(start.runs) && amount(start.tokens) && Number.isSafeInteger(start.count)
    && start.count >= 0 && start.count <= start.runs && typeof start.prefix === 'string'
    && /^[a-f0-9]{64}$/u.test(start.prefix));
}

function compatible(data, start) {
  if (start.absent || start.rollover) return (data.runs ?? 0) === (data._sessionReceipts?.length ?? 0);
  const ids = data._sessionReceipts ?? [];
  return ids.length >= start.count && seal(ids.slice(0, start.count)) === start.prefix
    && (data.runs ?? 0) - start.runs === ids.length - start.count;
}

// A crash between sealing D and publishing D+1 leaves two identical copies
// of D. Never update one and strand the next rollover. Under the writer lock
// retire only the byte-identical, uncommitted mirror of the still-current day.
// An ambiguous pair is preserved and blocks the mutation.
function unsealCurrent(prior, dayKey, remove = true) {
  if (!fs.lstatSync(days, { throwIfNoEntry: false })) return;
  privateDir(days);
  const copy = path.join(days, dayKey + '.json');
  const sealed = snapshot(copy);
  if (!sealed) return;
  check(sealed.raw.equals(prior.raw));
  if (!remove) return;
  const current = snapshot(today);
  check(current?.stat.ino === prior.stat.ino && current.stat.dev === prior.stat.dev &&
    current.raw.equals(prior.raw));
  syncDir(DATA_DIR);
  retire(copy, sealed);
}

// Both the daily count and its opaque idempotency key live in one rename.
// Copy the previous day durably first. A retry may find that exact copy.
export function applyUsage(delta, feature, key, start, progress) {
  validate(delta);
  let target = today;
  let prior = snapshot(target);
  let data = prior && validate(JSON.parse(prior.raw));
  if (!prior) check(noHistory());
  if (key) {
    checkDelta(delta, key);
    checkStart(start, delta.dayKey);
    // Only the live owner can distinguish its very first publication from
    // a missing already-published ledger. Cold recovery never assumes absence.
    check(data || (start.absent && progress?.first && !progress.applied && !progress.renamed));
    if (data && progress) progress.first = false;
    if (data && data.dayKey < delta.dayKey) check(start.rollover === data.dayKey);
  }
  if (data && data.dayKey !== delta.dayKey) {
    if (data.dayKey < delta.dayKey) {
      check(!progress?.applied && !progress?.renamed);
      privateDir(days, true);
      syncDir(DATA_DIR);
      check(!fs.lstatSync(path.join(days, delta.dayKey + '.json'), { throwIfNoEntry: false }));
      const old = path.join(days, data.dayKey + '.json');
      const existing = snapshot(old);
      if (!existing) replace(old, prior.raw, null);
      else { check(existing.raw.equals(prior.raw)); syncDir(days); }
      data = null;
    } else {
      // Never roll today's file backwards to repair an earlier day.
      privateDir(days);
      target = path.join(days, delta.dayKey + '.json');
      prior = snapshot(target);
      check(prior);
      data = validate(JSON.parse(prior.raw));
      check(data.dayKey === delta.dayKey);
    }
  }
  data ??= { dayKey: delta.dayKey };
  if (key) {
    data._sessionReceipts ??= [];
    check(compatible(data, start));
    const applied = data._sessionReceipts.includes(key);
    check((data.totalTokens ?? 0) >= (start.tokens ?? 0) + (applied ? delta.totalTokens : 0));
    // On a cold boot, a newly created ledger with other calls cannot prove
    // this first run was never charged. Both "lost after payment" and "never
    // committed" fit an absent or external-only starting point. Keep the
    // receipt until the original key is verifiable. A live owner still has
    // the outcome of its own rename and may finish an interrupted first write.
    if (!progress && (start.absent || start.runs === 0)) check(applied);
    if (progress?.applied || progress?.renamed) check(applied);
    if (applied) {
      if (target === today) unsealCurrent(prior, delta.dayKey, false);
      if (progress) progress.applied = true;
      check(data._sessionReceipts.indexOf(key) >= (start.count ?? 0));
      for (const field of fields) check((data[field] ?? 0) >= delta[field]);
      check(data.runs > (start.runs ?? 0) && data.byFeature?.chat?.tokens >= delta.totalTokens);
      syncDir(path.dirname(target));
      return;
    }
    data._sessionReceipts.push(key);
    data._receiptSeal = seal(data._sessionReceipts);
  }
  add(data, delta, feature);
  const raw = Buffer.from(JSON.stringify(data));
  check(raw.length <= 8388608);
  if (target === today && prior && JSON.parse(prior.raw).dayKey === delta.dayKey) {
    unsealCurrent(prior, delta.dayKey);
  }
  replace(target, raw, prior, undefined, progress);
  if (progress) progress.applied = true;
}
