import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-bounds-'));
const prev = process.env.QQ_AGENT_DATA_DIR;
process.env.QQ_AGENT_DATA_DIR = dir;
after(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  if (prev === undefined) delete process.env.QQ_AGENT_DATA_DIR;
  else process.env.QQ_AGENT_DATA_DIR = prev;
});
const { SessionRegistry, sessionFile } = await import('../src/core/sessions.js');
const { beginSettlementDrain, endSettlementDrain, retryLimits, settlementStats } =
  await import('../src/core/sessions-retry.js');

function setup(t) {
  const reg = new SessionRegistry();
  t.after(() => endSettlementDrain(reg));
  const watch = new Set(), rename = fs.renameSync;
  const sentinel = 'SYNTHETIC-PRIVATE-FAILURE';
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.UTC(2026, 5, 2, 5) });
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(args));
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (watch.has(to)) throw Object.assign(new Error(sentinel + to), { code: 'EIO' });
    return rename(from, to);
  });
  const before = settlementStats();
  assert.equal(before.active, 0);
  assert.equal(before.bytes, 0);
  function fail(size) {
    const s = reg.create({ chatKey: 'group:1', triggerSummary: sentinel });
    if (size) s.pad = 'x'.repeat(size - Buffer.byteLength(JSON.stringify({
      ...s, endedAt: Date.now(), status: 'done', pad: ''
    })));
    const dest = sessionFile(s.id);
    watch.add(dest);
    reg.finish(s.id, 'done');
    assert.equal(status(dest), 'running');
    assert.ok(!JSON.stringify([warnings, settlementStats()]).includes(sentinel));
    return dest;
  }
  return { reg, fail, watch, before };
}
const status = file => JSON.parse(fs.readFileSync(file)).status;

test('retry bounds / refuse overflow without evicting or delaying the first 32', async t => {
  const { reg, fail, watch, before } = setup(t);
  const files = Array.from({ length: 33 }, () => fail());
  assert.equal(settlementStats().active, 32);
  assert.equal(settlementStats().capacity - before.capacity, 1);
  watch.clear();
  t.mock.timers.tick(250);
  await reg.drainWrites();
  assert.deepEqual(files.map(status), [...Array(32).fill('done'), 'running']);
  assert.equal(settlementStats().restoredSessions - before.restoredSessions, 32);
  assert.equal(settlementStats().bytes, 0);
});

test('retry bounds / exact 16 MiB admitted, next job refused, cancel releases the whole reservation', async t => {
  const { reg, fail, watch, before } = setup(t);
  fail(16 * 1024 ** 2);
  fail();
  assert.equal(settlementStats().bytes, retryLimits.bytes);
  assert.equal(settlementStats().active, 1);
  assert.equal(settlementStats().capacity - before.capacity, 1);
  endSettlementDrain(reg);
  await reg.drainWrites();
  watch.clear();
  t.mock.timers.tick(6000);
  assert.equal(settlementStats().bytes, 0);
  assert.equal(settlementStats().retryAttempts, before.retryAttempts);
});

for (const mode of ['expired', 'shutdownUnfinished']) {
  test('retry bounds / late timer stops at ' + mode, async t => {
    const { reg, fail, before, watch } = setup(t);
    let now = performance.now();
    t.mock.method(performance, 'now', () => now);
    const file = fail();
    if (mode === 'shutdownUnfinished') {
      beginSettlementDrain(reg, now + 250);
      beginSettlementDrain(reg, now + 2000);
      now += 250;
    } else now += 5000;
    watch.clear();
    t.mock.timers.tick(250);
    await reg.drainWrites();
    assert.equal(status(file), 'running');
    assert.equal(settlementStats()[mode] - before[mode], 1);
    assert.equal(settlementStats().retryAttempts, before.retryAttempts);
    assert.equal(settlementStats().active, 0);
  });
}

// A cold start cannot distinguish a first ledger which was never created from
// one which was already charged, then lost. A later writer is no evidence
// about the old key. Exercise both histories and both sorts of new writer.
for (const paid of [false, true]) {
  for (const writer of ['chat', 'aux', 'external-first']) {
    test('first ledger / retained after another ' + writer + ' / paid=' + paid, t => {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir, { mode: 0o700 });
      const { reg } = setup(t);
      const head = path.join(dir, 'usage-today.json');
      assert.ok(!fs.existsSync(head));
      const seeded = writer === 'external-first';
      if (seeded) reg.recordExternalUsage({ totalTokens: 3 }, { feature: 'aux' });
      const first = reg.create({ chatKey: 'group:1' });
      first.usage.totalTokens = 7;
      const proof = path.join(dir, '.usage-pending', first.id + '.json');
      const name = paid ? 'unlinkSync' : 'renameSync';
      const original = fs[name];
      const hook = t.mock.method(fs, name, (...args) => {
        if (args.at(-1) === (paid ? proof : head)) throw Object.assign(new Error('fixture'), { code: 'EIO' });
        return original(...args);
      });
      reg.finish(first.id, 'done');
      endSettlementDrain(reg);
      hook.mock.restore();
      const before = fs.readFileSync(proof);
      if (seeded) assert.equal(JSON.parse(before).start.count, 0);
      else assert.deepEqual(JSON.parse(before).start, { absent: true });
      assert.equal(fs.existsSync(head), paid || seeded);
      if (paid || seeded) {
        assert.equal(JSON.parse(fs.readFileSync(head)).totalTokens, (seeded ? 3 : 0) + (paid ? 7 : 0));
        fs.unlinkSync(head);
      }
      const cold = new SessionRegistry();
      assert.ok(!fs.existsSync(head));
      if (writer === 'chat') {
        const next = cold.create({ chatKey: 'group:2' });
        next.usage.totalTokens = 5;
        cold.finish(next.id, 'done');
      } else cold.recordExternalUsage({ totalTokens: 5 }, { feature: 'aux' });
      const after = fs.readFileSync(head);
      assert.equal(JSON.parse(after).totalTokens, 5);
      for (let i = 0; i < 2; i++) {
        new SessionRegistry();
        assert.deepEqual(fs.readFileSync(head), after);
        assert.deepEqual(fs.readFileSync(proof), before);
      }
    });
  }
}

for (const seeded of [true, false]) {
  test('first ledger / live owner can finish behind an external writer / seeded=' + seeded, async t => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { mode: 0o700 });
    const { reg } = setup(t);
    if (seeded) reg.recordExternalUsage({ totalTokens: 3 }, { feature: 'aux' });
    const head = path.join(dir, 'usage-today.json');
    const s = reg.create({ chatKey: 'group:2' });
    s.usage.totalTokens = 7;
    const rename = fs.renameSync;
    const fault = t.mock.method(fs, 'renameSync', (from, to) => {
      if (to === head) throw Object.assign(new Error('synthetic fault'), { code: 'EIO' });
      return rename(from, to);
    });
    reg.finish(s.id, 'done');
    fault.mock.restore();
    reg.recordExternalUsage({ totalTokens: 5 }, { feature: 'aux' });
    t.mock.timers.tick(250);
    await reg.drainWrites();
    const raw = fs.readFileSync(head);
    assert.equal(JSON.parse(raw).totalTokens, seeded ? 15 : 12);
    assert.equal(JSON.parse(raw).runs, 1);
    assert.deepEqual(fs.readdirSync(path.join(dir, '.usage-pending')), []);
    new SessionRegistry();
    assert.deepEqual(fs.readFileSync(head), raw);
  });
}
