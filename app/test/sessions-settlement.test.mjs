import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-settlement-'));
const previous = process.env.QQ_AGENT_DATA_DIR;
process.env.QQ_AGENT_DATA_DIR = root;
const cleanup = () => fs.rmSync(root, { recursive: true, force: true });
after(() => {
  cleanup();
  if (previous === undefined) delete process.env.QQ_AGENT_DATA_DIR;
  else process.env.QQ_AGENT_DATA_DIR = previous;
});
process.once('exit', cleanup);

const { SessionRegistry, sessionFile } = await import('../src/core/sessions.js');
const { endSettlementDrain } = await import('../src/core/sessions-retry.js');
const { todayKey } = await import('../src/core/util.js');
const ledger = path.join(root, 'usage-today.json');
const queue = path.join(root, '.usage-pending');
const receipt = id => path.join(queue, id + '.json');
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const day = 86_400_000;
const start = Date.UTC(2026, 1, 2, 5);
const original = {
  dayKey: todayKey(start), totalTokens: 13, runs: 2, future: 7,
  byFeature: { other: { tokens: 13, calls: 2, cost: 1, future: 9 } }
};
beforeEach(t => {
  cleanup();
  fs.mkdirSync(root, { mode: 0o700 });
  fs.writeFileSync(ledger, JSON.stringify(original), { mode: 0o600 });
  t.mock.method(Date, 'now', () => start);
});
function setup() {
  const reg = new SessionRegistry();
  const s = reg.create({ chatKey: 'group:1234', triggerSummary: 'TEST-SUMMARY' });
  s.usage = { promptTokens: 5, completionTokens: 2, cachedTokens: 1, totalTokens: 7 };
  s.webSearchCount = 2;
  s.messages = [{ role: 'user', content: 'TEST-MESSAGE' }];
  s.sent = [{ text: 'TEST-SENT' }];
  return { reg, id: s.id };
}

// Injection is confined to one exact destination and one synchronous finish.
function interrupt({ reg, id }, target, method = 'renameSync') {
  const save = fs[method];
  let fired = false;
  fs[method] = function (...args) {
    if (!fired && args.at(-1) === target) {
      fired = true;
      throw Object.assign(new Error('simulated write error'), { code: 'EIO' });
    }
    return save.apply(this, args);
  };
  try { reg.finish(id, 'done'); } finally { fs[method] = save; }
  // Simulate loss of volatile state. A sibling live registry is not a cold boot.
  endSettlementDrain(reg);
  assert.ok(fired);
}
function external(reg) {
  reg.recordExternalUsage({ promptTokens: 3, totalTokens: 3 }, { feature: 'aux' });
}

test('未提交终态的凭据不会给冷启动中止态或旧会话补账', () => {
  const ctx = setup();
  interrupt(ctx, sessionFile(ctx.id));
  assert.ok(fs.existsSync(receipt(ctx.id)));
  assert.equal(read(sessionFile(ctx.id)).status, 'running');
  const reg = new SessionRegistry();
  assert.equal(reg.get(ctx.id).status, 'aborted');
  assert.equal(fs.existsSync(receipt(ctx.id)), false);
  assert.deepEqual(read(ledger), original);
});

for (const stage of ['日账替换', '撤下凭据']) {
  test(stage + '失败时按凭据仅结算一次，保留并行外部桶与扩展字段', () => {
    const ctx = setup();
    const file = receipt(ctx.id);
    if (stage === '日账替换') interrupt(ctx, ledger);
    else interrupt(ctx, file, 'unlinkSync');
    const raw = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(raw, /group:1234|TEST-|chatKey|messages|senderId|triggerSummary|systemPrompt/u);
    const intent = JSON.parse(raw);
    assert.equal(intent.delta.dayKey, original.dayKey);
    assert.equal(read(sessionFile(ctx.id)).status, 'done');
    assert.equal(read(ledger).totalTokens, stage === '日账替换' ? 13 : 20);
    external(ctx.reg);
    for (let i = 0; i < 3; i++) {
      const fresh = new SessionRegistry();
      assert.equal(fresh.get(ctx.id).status, 'done');
      const result = read(ledger);
      assert.equal(result.totalTokens, 23);
      assert.equal(result.runs, 3);
      assert.equal(result.webSearchCount, 2);
      assert.equal(result.byFeature.chat.tokens, 7);
      assert.equal(result.byFeature.aux.tokens, 3);
      assert.deepEqual(result.byFeature.other, original.byFeature.other);
      assert.equal(result.future, original.future);
      assert.deepEqual(result._sessionReceipts, [intent.key]);
      assert.equal('_sessionReceipts' in fresh.todayUsage(original.dayKey), false);
      assert.equal(fs.existsSync(file), false);
    }
  });
}

test('跨日补记只合入已封存原日，今日外部用量不回滚', t => {
  const ctx = setup();
  interrupt(ctx, ledger);
  t.mock.method(Date, 'now', () => start + day);
  external(ctx.reg);
  const today = fs.readFileSync(ledger);
  assert.equal(read(ledger).dayKey, todayKey(start + day));
  const old = path.join(root, '.usage-days', original.dayKey + '.json');
  assert.deepEqual(read(old), original);
  for (let i = 0; i < 3; i++) {
    const fresh = new SessionRegistry();
    assert.equal(fresh.todayUsage(todayKey(start + day)).totalTokens, 3);
    assert.deepEqual(fs.readFileSync(ledger), today);
    assert.equal(read(old).totalTokens, 20);
    assert.equal(read(old).runs, 3);
    assert.equal(fs.existsSync(receipt(ctx.id)), false);
  }
});

for (const kind of ['凭据', '终态', '日账']) {
  test(kind + '损坏时保留原文件与待办，恢复后仅计一次', () => {
    const ctx = setup();
    interrupt(ctx, ledger);
    const file = kind === '凭据' ? receipt(ctx.id) : kind === '终态' ? sessionFile(ctx.id) : ledger;
    const good = fs.readFileSync(file);
    const corrupted = kind === '日账' ? '{' : JSON.stringify({ ...read(file), extra: true });
    fs.writeFileSync(file, corrupted);
    const failed = new SessionRegistry();
    assert.equal(failed.current.size, 0);
    assert.ok(fs.existsSync(receipt(ctx.id)));
    assert.equal(fs.readFileSync(file, 'utf8'), corrupted);
    if (file !== ledger) assert.deepEqual(read(ledger), original);
    fs.writeFileSync(file, good);
    const fixed = new SessionRegistry();
    assert.equal(fixed.todayUsage(original.dayKey).totalTokens, 20);
    assert.equal(fs.existsSync(receipt(ctx.id)), false);
  });
}


for (const mode of ['missing', 'lost-keys', 'reset-totals']) {
  test('ambiguous ledger retains the receipt until repaired: ' + mode, () => {
    const ctx = setup();
    const file = receipt(ctx.id);
    interrupt(ctx, file, 'unlinkSync');
    const good = read(ledger);
    const bad = { ...good };
    if (mode === 'missing') fs.unlinkSync(ledger);
    else {
      if (mode === 'lost-keys') delete bad._sessionReceipts;
      else bad.totalTokens = original.totalTokens;
      fs.writeFileSync(ledger, JSON.stringify(bad));
    }
    const blocked = new SessionRegistry();
    assert.equal(blocked.get(ctx.id).status, 'done');
    assert.ok(fs.existsSync(file));
    if (mode === 'missing') assert.ok(!fs.existsSync(ledger));
    else assert.deepEqual(read(ledger), bad);
    fs.writeFileSync(ledger, JSON.stringify(good), { mode: 0o600 });
    const repaired = new SessionRegistry();
    assert.equal(repaired.todayUsage(original.dayKey).totalTokens, 20);
    assert.deepEqual(read(ledger), good);
    assert.ok(!fs.existsSync(file));
  });
}

for (const origin of ['external', 'session']) {
  test('two interrupted writes across midnight, second writer: ' + origin, t => {
    const first = setup();
    interrupt(first, ledger);
    t.mock.method(Date, 'now', () => start + day);
    const other = first.reg.create({ chatKey: 'group:9876' });
    other.usage.totalTokens = 9;
    if (origin === 'session') interrupt({ reg: first.reg, id: other.id }, ledger);
    else {
      const rename = fs.renameSync;
      fs.renameSync = (a, b) => {
        if (b === ledger) throw new Error('ledger unavailable');
        return rename(a, b);
      };
      try { assert.throws(() => external(first.reg), /ledger unavailable/u); }
      finally { fs.renameSync = rename; }
    }
    const old = path.join(root, '.usage-days', original.dayKey + '.json');
    assert.deepEqual(read(old), read(ledger));
    const recovered = new SessionRegistry();
    external(recovered);
    for (let i = 0; i < 3; i++) {
      const again = new SessionRegistry();
      assert.equal(read(old).totalTokens, 20);
      assert.equal(again.todayUsage(todayKey(start + day)).totalTokens, origin === 'session' ? 12 : 3);
      assert.deepEqual(fs.readdirSync(queue), []);
    }
  });
}
