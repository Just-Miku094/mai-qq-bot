// A live owner may retry only the immutable finish snapshot. Exercise actual
// atomic file operations under a private fixture root, never a real quota.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-faults-'));
const previous = process.env.QQ_AGENT_DATA_DIR;
process.env.QQ_AGENT_DATA_DIR = root;
const clear = () => fs.rmSync(root, { recursive: true, force: true });
after(() => {
  clear();
  if (previous === undefined) delete process.env.QQ_AGENT_DATA_DIR;
  else process.env.QQ_AGENT_DATA_DIR = previous;
});

const { SessionRegistry, sessionFile } = await import('../src/core/sessions.js');
const { todayKey } = await import('../src/core/util.js');
const { setRuntimeConfig, DEFAULT_CONFIG } = await import('../src/core/config.js');
const current = path.join(root, 'usage-today.json');
const queue = path.join(root, '.usage-pending');
const days = path.join(root, '.usage-days');
const start = Date.UTC(2026, 2, 3, 6);
const day = 24 * 60 * 60 * 1000;
const today = todayKey(start);
const mirror = key => path.join(days, key + '.json');
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
const prior = { dayKey: today, totalTokens: 13, runs: 2, future: 11,
  byFeature: { other: { tokens: 13, cost: 1, calls: 2, future: 7 } } };
const prices = model => {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.api = { ...cfg.api, model, costMode: 'official', costMultiplier: 1 };
  setRuntimeConfig(cfg);
};
const tick = async (t, ms) => {
  t.mock.timers.tick(ms);
  await new Promise(resolve => setImmediate(resolve));
};

beforeEach(t => {
  clear();
  fs.mkdirSync(root, { mode: 0o700 });
  write(current, prior);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  prices('deepseek-flash');
});

function fixture(reg = new SessionRegistry()) {
  const s = reg.create({ chatKey: 'group:2', triggerSummary: 'FIXTURE-TRIGGER' });
  s.usage = { promptTokens: 5, completionTokens: 2, totalTokens: 7, cachedTokens: 1 };
  s.webSearchCount = 2;
  s.messages = [{ role: 'user', content: 'FIXTURE-MESSAGE' }];
  s.sent = [{ text: 'FIXTURE-SENT' }];
  const id = s.id;
  return { reg, s, id, file: sessionFile(id), receipt: path.join(queue, id + '.json') };
}
function external(reg) {
  reg.recordExternalUsage({ promptTokens: 3, totalTokens: 3 }, { feature: 'aux' });
}

// All descriptor hooks require a matching open in this test and forget it at
// close. Directory fsync and published-file reads arm only after a real rename
// or unlink. Record successes before simulating an ambiguous syscall result.
function inject(t, ctx, point, { code = 'EIO', limit = 1, oldDay = prior.dayKey } = {}) {
  const targets = new Map([[ctx.receipt, 'intent'], [ctx.file, 'terminal'],
    [current, 'ledger'], [mirror(oldDay), 'mirror']]);
  const dirs = new Set([...targets.keys()].map(f => path.dirname(f)));
  const fds = new Map(), published = new Set(), last = new Map();
  const seen = { hits: [], commits: [], bodies: [] };
  const trip = which => {
    if (point !== which || seen.hits.length >= limit) return;
    seen.hits.push(Date.now());
    throw Object.assign(new Error('FIXTURE-FAULT'), { code });
  };
  const bind = (name, fn) => {
    const native = fs[name];
    t.mock.method(fs, name, (...args) => fn(native, ...args));
  };
  bind('mkdirSync', (run, file, ...rest) => {
    if (file === queue) trip('intent.mkdir');
    return run(file, ...rest);
  });
  bind('openSync', (run, file, flag, ...rest) => {
    const temp = typeof file === 'string' && path.dirname(file) === queue &&
      path.basename(file).startsWith('.usage-' + process.pid + '-') && file.endsWith('.tmp') && flag === 'wx';
    if (temp) trip('intent.open');
    const fd = run(file, flag, ...rest);
    if (temp || dirs.has(file) || targets.has(file)) fds.set(fd, { file, temp });
    return fd;
  });
  bind('closeSync', (run, fd) => {
    fds.delete(fd);
    return run(fd);
  });
  bind('writeFileSync', (run, fd, ...rest) => {
    if (fds.get(fd)?.temp) {
      seen.bodies.push(Buffer.from(rest[0]));
      trip('intent.write');
    }
    return run(fd, ...rest);
  });
  bind('fsyncSync', (run, fd) => {
    const item = fds.get(fd);
    if (item?.temp) trip('intent.fsync');
    if (item && last.has(item.file)) trip(last.get(item.file) + '.dir');
    return run(fd);
  });
  bind('readSync', (run, fd, ...rest) => {
    const file = fds.get(fd)?.file;
    if (published.has(file)) trip(targets.get(file) + '.read');
    return run(fd, ...rest);
  });
  bind('renameSync', (run, from, to) => {
    if (!targets.has(to)) return run(from, to);
    const name = targets.get(to);
    trip(name + '.before');
    const result = run(from, to);
    published.add(to);
    last.set(path.dirname(to), name);
    seen.commits.push(name);
    trip(name + '.after');
    return result;
  });
  bind('unlinkSync', (run, file) => {
    if (file !== ctx.receipt) return run(file);
    trip('retire.before');
    const result = run(file);
    last.set(queue, 'retire');
    seen.commits.push('retire');
    trip('retire.after');
    return result;
  });
  return seen;
}

function finish(ctx, status = 'done') {
  const { reg, id, s } = ctx;
  const bytes = JSON.stringify({ ...s, status, endedAt: Date.now() });
  assert.equal(reg.finish(id, status), s);
  assert.equal(reg.finish(id, 'error'), null);
  assert.equal(reg.current.has(id), false);
  return bytes;
}
function receiptOnce(seen) {
  assert.ok(seen.bodies.length > 0);
  const first = seen.bodies[0];
  assert.ok(first.length <= 4096);
  for (const copy of seen.bodies) assert.ok(copy.equals(first), 'changed receipt on retry');
  assert.doesNotMatch(first.toString(), /FIXTURE-|group:|chatKey|messages|sent|senderId/);
  const intent = JSON.parse(first);
  assert.equal(intent.version, 1);
  return intent.key;
}
function recovered(ctx, bytes) {
  assert.equal(ctx.reg.pendingWrites().length, 0);
  assert.ok(!fs.existsSync(ctx.receipt));
  assert.equal(fs.readFileSync(ctx.file, 'utf8'), bytes);
  for (const file of [ctx.file, current]) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  if (fs.existsSync(queue)) assert.equal(fs.statSync(queue).mode & 0o777, 0o700);
  for (const name of fs.readdirSync(root, { recursive: true })) assert.ok(!name.endsWith('.tmp'));
  const rec = ctx.reg._indexRecords.get(ctx.id);
  assert.equal(rec.f?.size, Buffer.byteLength(bytes));
  assert.deepEqual(rec.s.usage, JSON.parse(bytes).usage);
}
function checkDay(file, key, aux = false) {
  const result = read(file);
  assert.equal(result.totalTokens, aux ? 23 : 20);
  assert.equal(result.runs, 3);
  assert.equal(result.webSearchCount, 2);
  assert.equal(result.promptTokens, aux ? 8 : 5);
  assert.equal(result.completionTokens, 2);
  assert.equal(result.cachedTokens, 1);
  assert.deepEqual(result.byFeature.other, prior.byFeature.other);
  assert.equal(result.byFeature.chat.tokens, 7);
  assert.equal(result.byFeature.chat.calls, 1);
  if (aux) {
    assert.equal(result.byFeature.aux.tokens, 3);
    assert.equal(result.byFeature.aux.calls, 1);
  }
  assert.equal(result.future, prior.future);
  assert.deepEqual(result._sessionReceipts, [key]);
}

const receiptPoints = ['mkdir', 'open', 'write', 'fsync', 'before'];
for (const code of ['EACCES', 'ENOSPC']) {
  for (const step of receiptPoints) {
    test('session fault / prepublish ' + code + ' / ' + step, async t => {
      const ctx = fixture();
      if (code === 'ENOSPC') fs.unlinkSync(ctx.file); // confirmed absence at the first attempt
      const seen = inject(t, ctx, 'intent.' + step, { code });
      const bytes = finish(ctx, 'error');
      assert.deepEqual(seen.hits, [start]);
      assert.ok(!fs.existsSync(ctx.receipt));
      assert.deepEqual(read(current), prior);
      assert.equal(ctx.reg._indexRecords.get(ctx.id).f, null);
      ctx.s.usage.totalTokens = 700;
      ctx.s.messages[0].content = 'MODIFIED';
      ctx.s.sent.push({ text: 'MODIFIED' });
      ctx.s.status = 'MODIFIED';
      ctx.s.id = 'MODIFIED';
      ctx.s.endedAt = 1;
      await tick(t, 249);
      assert.equal(ctx.reg.todayUsage(today).totalTokens, 13);
      assert.equal(ctx.reg.pendingWrites().length, 1);
      await tick(t, 1);
      recovered(ctx, bytes);
      checkDay(current, receiptOnce(seen));
      assert.deepEqual(seen.commits, ['intent', 'terminal', 'ledger', 'retire']);
    });
  }
}

for (const target of ['intent', 'terminal', 'ledger', 'mirror', 'retire']) {
  for (const point of ['before', 'after', 'dir', 'read']) {
    if (target === 'retire' && point === 'read') continue;
    test('session fault / ambiguous ' + target + ' / ' + point, async t => {
      const oldDay = todayKey(start - day);
      if (target === 'mirror') write(current, { ...prior, dayKey: oldDay });
      const ctx = fixture();
      const seen = inject(t, ctx, target + '.' + point, { oldDay });
      const bytes = finish(ctx, 'noreply');
      assert.deepEqual(seen.hits, [start]);
      assert.equal(ctx.reg.pendingWrites().length, 1);
      const applied = target === 'retire' || (target === 'ledger' && point !== 'before');
      if (target !== 'mirror') {
        assert.equal(ctx.reg.todayUsage(today).totalTokens, applied ? 20 : 13);
        external(ctx.reg);
        assert.equal(ctx.reg.todayUsage(today).totalTokens, applied ? 23 : 16);
      }
      await tick(t, 250);
      recovered(ctx, bytes);
      const key = receiptOnce(seen);
      assert.equal(seen.commits.filter(c => c === 'intent').length, 1);
      assert.equal(seen.commits.filter(c => c === 'terminal').length, 1);
      assert.equal(seen.commits.filter(c => c === 'retire').length, 1);
      assert.equal(seen.commits.filter(c => c === 'ledger').length, target === 'mirror' ? 1 : 2);
      if (target === 'mirror') {
        assert.equal(seen.commits.filter(c => c === 'mirror').length, 1);
        assert.deepEqual(read(mirror(oldDay)), { ...prior, dayKey: oldDay });
        assert.equal(read(current).dayKey, today);
        assert.equal(read(current).totalTokens, 7);
        assert.equal(read(current).runs, 1);
        assert.deepEqual(read(current)._sessionReceipts, [key]);
      } else {
        checkDay(current, key, true);
        assert.equal(ctx.reg.todayUsage(today).totalTokens, 23);
      }
    });
  }
}

for (const limit of [2, Infinity]) {
  for (const point of ['intent.open', 'terminal.before', 'ledger.before', 'retire.before']) {
    test('session fault / fixed backoff ' + point + ' / ' + limit, async t => {
      const ctx = fixture();
      const seen = inject(t, ctx, point, { limit, code: 'ENOSPC' });
      const bytes = finish(ctx);
      assert.deepEqual(seen.hits, [start]);
      await tick(t, 250);
      assert.deepEqual(seen.hits, [start, start + 250]);
      await tick(t, 999);
      assert.equal(ctx.reg.pendingWrites().length, 1);
      assert.equal(seen.hits.length, 2);
      await tick(t, 1);
      assert.equal(ctx.reg.pendingWrites().length, 0);
      await tick(t, 5000);
      if (limit === 2) {
        assert.equal(seen.hits.length, 2);
        recovered(ctx, bytes);
        checkDay(current, receiptOnce(seen));
      } else {
        assert.deepEqual(seen.hits, [start, start + 250, start + 1250]);
        assert.equal(read(current).totalTokens, point === 'retire.before' ? 20 : 13);
        assert.equal(fs.existsSync(ctx.receipt), point !== 'intent.open');
        assert.equal(read(ctx.file).status, ['intent.open', 'terminal.before'].includes(point) ? 'running' : 'done');
      }
    });
  }
}

for (const triggered of [true, false]) {
  test('session fault / zero token terminal, sent=' + triggered, async t => {
    const ctx = fixture();
    ctx.s.usage = { totalTokens: 0 };
    ctx.s.webSearchCount = 0;
    if (!triggered) ctx.s.sent = [];
    const seen = inject(t, ctx, 'terminal.before');
    const bytes = finish(ctx, triggered ? 'done' : 'aborted');
    assert.equal(seen.hits.length, 1);
    ctx.s.sent = triggered ? [] : [{ text: 'MODIFIED' }];
    await tick(t, 250);
    recovered(ctx, bytes);
    if (!triggered) {
      assert.deepEqual(seen.commits, ['terminal']);
      assert.deepEqual(read(current), prior);
    } else {
      assert.equal(read(current).runs, 3);
      assert.equal(read(current).totalTokens, 13);
      assert.deepEqual(read(current)._sessionReceipts, [receiptOnce(seen)]);
    }
  });
}

test('session fault / Shanghai midnight preserves the next-day external bucket byte for byte', async t => {
  const next = Date.UTC(2026, 2, 3, 16);
  t.mock.timers.setTime(next - 100);
  const ctx = fixture();
  const seen = inject(t, ctx, 'ledger.before');
  const bytes = finish(ctx);
  assert.equal(seen.hits.length, 1);
  await tick(t, 100);
  assert.equal(todayKey(Date.now()), todayKey(start + day));
  external(ctx.reg);
  const raw = fs.readFileSync(current);
  assert.equal(read(current).totalTokens, 3);
  assert.equal(read(current).runs, 0);
  assert.deepEqual(read(mirror(today)), prior);
  await tick(t, 150);
  recovered(ctx, bytes);
  checkDay(mirror(today), receiptOnce(seen));
  assert.deepEqual(fs.readFileSync(current), raw);
  assert.equal(ctx.reg.todayUsage(todayKey(start + day)).totalTokens, 3);
});

for (const unpriced of [false, true]) {
  test('session fault / freeze original price, unpriced=' + unpriced, async t => {
    const known = 'deepseek-flash', unknown = 'unpriced-fixture-unknown-model';
    prices(unpriced ? unknown : known);
    const ctx = fixture();
    const before = ctx.reg.todayUsage(today);
    assert.equal(before.unpricedRuns, Number(unpriced));
    if (!unpriced) assert.ok(before.estimatedYuan > 0);
    const seen = inject(t, ctx, 'intent.open');
    const bytes = finish(ctx);
    assert.equal(seen.hits.length, 1);
    prices(unpriced ? known : unknown);
    await tick(t, 250);
    recovered(ctx, bytes);
    const after = ctx.reg.todayUsage(today);
    assert.equal(after.unpricedRuns, before.unpricedRuns);
    assert.equal(after.estimatedYuan, before.estimatedYuan);
    assert.equal(after.byFeature.chat.cost, before.byFeature.chat.cost);
  });
}

for (const point of ['intent.open', 'terminal.before', 'ledger.before', 'retire.before']) {
  test('session fault / another registry cannot steal an in-flight recovery / ' + point, async t => {
    const ctx = fixture();
    const seen = inject(t, ctx, point);
    const bytes = finish(ctx);
    assert.equal(seen.hits.length, 1);
    const snapshot = () => [ctx.file, ctx.receipt, current].map(f => fs.existsSync(f) ? fs.readFileSync(f) : null);
    const before = snapshot();
    const other = new SessionRegistry();
    assert.equal(other.discard(ctx.id), false);
    assert.deepEqual(snapshot(), before);
    external(other);
    await tick(t, 250);
    recovered(ctx, bytes);
    checkDay(current, receiptOnce(seen), true);
  });
}

test('session fault / a healthy sibling finishes while its predecessor waits', async t => {
  const first = fixture();
  const seen = inject(t, first, 'terminal.before');
  const bytes = finish(first);
  assert.equal(seen.hits.length, 1);
  const other = fixture(first.reg);
  const otherBytes = finish(other);
  const [secondKey] = read(current)._sessionReceipts;
  assert.ok(secondKey);
  assert.equal(read(current).totalTokens, 20);
  external(first.reg);
  await tick(t, 250);
  recovered(first, bytes);
  recovered(other, otherBytes);
  const result = read(current);
  assert.equal(result.totalTokens, 30);
  assert.equal(result.runs, 4);
  assert.equal(result.webSearchCount, 4);
  assert.equal(result.byFeature.aux.tokens, 3);
  assert.equal(result.byFeature.chat.calls, 2);
  assert.deepEqual(result._sessionReceipts, [secondKey, JSON.parse(seen.bodies[0]).key]);
});

const conflicts = ['receipt-truncated', 'receipt-key', 'receipt-moved', 'active-bytes',
  'active-inode', 'active-link', 'active-hardlink', 'gzip', 'ledger-missing',
  'ledger-reset', 'ledger-keys', 'twin', 'terminal-inode'];
for (const mode of conflicts) {
  test('session fault / leave ambiguous artifacts untouched / ' + mode, async t => {
    const ctx = fixture();
    const settled = mode.startsWith('ledger-');
    const point = settled ? 'retire.before' :
      ['terminal-inode', 'twin'].includes(mode) ? 'ledger.before' : 'terminal.before';
    const seen = inject(t, ctx, point);
    finish(ctx);
    assert.equal(seen.hits.length, 1);
    const { file, receipt } = ctx;
    const alt = path.join(root, 'synthetic-peer.json');
    if (mode === 'receipt-truncated') fs.writeFileSync(receipt, '{');
    if (mode === 'receipt-key') write(receipt, { ...read(receipt), key: 'changed' });
    if (mode === 'receipt-moved') {
      fs.copyFileSync(receipt, alt);
      fs.renameSync(alt, receipt);
    }
    if (mode.endsWith('-inode')) {
      fs.copyFileSync(file, alt);
      fs.renameSync(alt, file);
    }
    if (mode === 'active-bytes') {
      const size = fs.statSync(file).size;
      write(file, { ...read(file), chatKey: 'group:3' });
      assert.equal(fs.statSync(file).size, size);
    }
    if (mode === 'active-link') {
      fs.renameSync(file, alt);
      fs.symlinkSync(alt, file);
    }
    if (mode === 'active-hardlink') fs.linkSync(file, alt);
    if (mode === 'gzip') write(file + '.gz', { conflict: true });
    if (mode === 'ledger-missing') fs.unlinkSync(current);
    if (mode === 'ledger-reset') write(current, { ...read(current), totalTokens: 13 });
    if (mode === 'ledger-keys') {
      const data = read(current);
      delete data._sessionReceipts;
      delete data._receiptSeal;
      write(current, data);
    }
    if (mode === 'twin') {
      fs.mkdirSync(days, { mode: 0o700 });
      write(mirror(today), { ...prior, future: 12 });
    }
    const snap = () => [file, receipt, current, alt, file + '.gz', mirror(today)].map(f => {
      const st = fs.lstatSync(f, { throwIfNoEntry: false });
      return st && [st.ino, st.ctimeMs, st.isSymbolicLink() ? fs.readlinkSync(f) : fs.readFileSync(f)];
    });
    const original = snap();
    const commits = seen.commits.slice();
    await tick(t, 250);
    assert.equal(ctx.reg.pendingWrites().length, 0);
    await tick(t, 2000);
    assert.deepEqual(snap(), original);
    assert.deepEqual(seen.commits, commits);
    assert.ok(fs.existsSync(receipt));
  });
}

for (const key of [today, todayKey(start - day)]) {
  test('session conflict / missing daily ledger with an existing mirror / ' + key, async t => {
    const ctx = fixture();
    fs.unlinkSync(current);
    fs.mkdirSync(days, { mode: 0o700 });
    write(mirror(key), { ...prior, dayKey: key });
    const before = fs.readFileSync(mirror(key));
    finish(ctx);
    await tick(t, 250);
    assert.equal(ctx.reg.pendingWrites().length, 0);
    assert.deepEqual(fs.readFileSync(mirror(key)), before);
    assert.equal(fs.existsSync(current), false);
  });
}

for (const mode of ['rollback', 'twin']) {
  test('session conflict / already applied then ' + mode, async t => {
    const ctx = fixture();
    const seen = inject(t, ctx, 'retire.before');
    finish(ctx);
    assert.equal(seen.hits.length, 1);
    checkDay(current, receiptOnce(seen));
    if (mode === 'rollback') write(current, prior);
    else { fs.mkdirSync(days, { mode: 0o700 }); write(mirror(today), prior); }
    const before = fs.readFileSync(current);
    await tick(t, 250);
    assert.equal(ctx.reg.pendingWrites().length, 0);
    assert.deepEqual(fs.readFileSync(current), before);
    if (mode === 'twin') assert.deepEqual(read(mirror(today)), prior);
    assert.equal(fs.existsSync(ctx.receipt), true);
  });
}

test('session conflict / a sibling cannot finish a copy of a pending owner', async t => {
  const ctx = fixture();
  const copy = structuredClone(ctx.s);
  const seen = inject(t, ctx, 'intent.open');
  const bytes = finish(ctx);
  assert.equal(seen.hits.length, 1);
  const sibling = new SessionRegistry();
  sibling.current.set(copy.id, copy);
  sibling.finish(copy.id, 'error');
  assert.equal(read(ctx.file).status, 'running');
  await tick(t, 250);
  recovered(ctx, bytes);
  checkDay(current, receiptOnce(seen));
});
