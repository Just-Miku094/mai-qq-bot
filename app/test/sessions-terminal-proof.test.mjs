import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-proof-'));
process.env.QQ_AGENT_DATA_DIR = root;
const { SessionRegistry, sessionFile } = await import('../src/core/sessions.js');
const { terminalJob, attemptTerminal } = await import('../src/core/sessions-settlement.js');
const { settlementDelta } = await import('../src/core/sessions-usage.js');
const { frontier } = await import('../src/core/sessions-ledger.js');
const { todayKey } = await import('../src/core/util.js');
const ledger = path.join(root, 'usage-today.json');
const pending = path.join(root, '.usage-pending');
const receipt = id => path.join(pending, id + '.json');
const read = filename => JSON.parse(fs.readFileSync(filename));
const remove = () => fs.rmSync(root, { recursive: true, force: true });
const end = Date.UTC(2026, 3, 5, 15, 59);
const date = todayKey(end);
const initial = { dayKey: date, runs: 2, totalTokens: 13 };
beforeEach(t => {
  t.mock.method(Date, 'now', () => end);
  remove();
  fs.mkdirSync(root, { mode: 0o700 });
});
after(remove);

function snapshot() {
  const reg = new SessionRegistry();
  const s = reg.create({ chatKey: 'group:1' });
  s.status = 'done';
  s.endedAt = end;
  s.usage.totalTokens = 7;
  s.sent.push({ text: 'private-fixture' });
  const job = terminalJob(s, settlementDelta(s));
  return { reg, s, job, file: sessionFile(s.id), proof: receipt(s.id) };
}

function fault(method, name, job, after = false) {
  const save = fs[method];
  let calls = 0;
  fs[method] = (...args) => {
    if (args.at(-1) !== name) return save(...args);
    calls++;
    if (after) save(...args);
    throw Object.assign(new Error('fixture'), { code: 'EIO' });
  };
  try { assert.equal(attemptTerminal(job), false); } finally { fs[method] = save; }
  assert.equal(calls, 1);
  assert.ok(job.retryable);
}

test('frontier distinguishes absence, rollover, reverse day, invalid contents and failed reads', t => {
  assert.deepEqual(frontier(date), { absent: true });
  fs.writeFileSync(ledger, JSON.stringify(initial));
  assert.deepEqual(frontier(todayKey(end + 86400000)), { rollover: date });
  assert.equal(frontier(todayKey(end - 86400000)), null);
  assert.equal(frontier(date).tokens, 13);
  fs.writeFileSync(ledger, '{');
  assert.equal(frontier(date), null);
  fs.writeFileSync(ledger, JSON.stringify(initial));
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (p, ...rest) => {
    if (p === ledger) throw Object.assign(new Error('fixture'), { code: 'EIO' });
    return open(p, ...rest);
  });
  assert.equal(frontier(date), null);
  const { job, proof } = snapshot();
  assert.equal(attemptTerminal(job), false);
  assert.equal(job.retryable, false);
  assert.equal(fs.existsSync(proof), false);
});

for (const [part, stage] of [['proof', 'receipt'], ['file', 'terminal'], ['ledger', 'ledger'], ['retire', 'cleanup']]) {
  for (const after of [false, true]) test('proof / ' + part + (after ? ' took effect' : ' not applied'), () => {
    fs.writeFileSync(ledger, JSON.stringify(initial));
    const ctx = snapshot();
    const { job, s, reg, file, proof } = ctx;
    const key = job.key;
    fault(part === 'retire' ? 'unlinkSync' : 'renameSync', ({ ledger, retire: proof, file, proof })[part], job, after);
    assert.equal(job.stage, stage);
    if (fs.existsSync(proof)) {
      assert.equal(read(proof).key, key);
      assert.doesNotMatch(fs.readFileSync(proof, 'utf8'), /private-fixture|group:1|sent|chatKey/);
    }
    s.usage.totalTokens = 70;
    s.sent[0].text = 'changed';
    s.status = 'error';
    reg.recordExternalUsage({ totalTokens: 3 }, { feature: 'aux' });
    assert.equal(attemptTerminal(job), true);
    assert.equal(attemptTerminal(job), true);
    assert.deepEqual(read(ledger)._sessionReceipts, [key]);
    assert.equal(read(ledger).totalTokens, 23);
    assert.equal(read(ledger).runs, 3);
    assert.equal(read(file).status, 'done');
    assert.equal(read(file).sent[0].text, 'private-fixture');
    assert.equal(read(file).usage.totalTokens, 7);
    assert.equal(fs.existsSync(proof), false);
  });
}
for (const part of ['file', 'proof']) test('proof / identical bytes in another inode do not authorize ' + part, () => {
  const { file, job, proof } = snapshot();
  fault('renameSync', file, job);
  const target = part === 'file' ? file : proof;
  fs.copyFileSync(target, target + '.copy');
  fs.renameSync(target + '.copy', target);
  assert.equal(attemptTerminal(job), false);
  assert.equal(job.retryable, false);
  assert.equal(read(file).status, 'running');
  assert.equal(fs.existsSync(ledger), false);
  assert.ok(fs.existsSync(proof));
});

test('a missing first ledger after a confirmed charge does not authorize recreation', () => {
  const { job, proof } = snapshot();
  fault('unlinkSync', proof, job);
  assert.equal(read(ledger).totalTokens, 7);
  const raw = fs.readFileSync(ledger);
  fs.unlinkSync(ledger);
  assert.equal(attemptTerminal(job), false);
  new SessionRegistry();
  assert.ok(fs.existsSync(proof));
  assert.equal(fs.existsSync(ledger), false);
  fs.writeFileSync(ledger, raw);
  new SessionRegistry();
  assert.deepEqual(fs.readFileSync(ledger), raw);
  assert.equal(fs.existsSync(proof), false);
});
test('cold recovery with no original day and no ledger defers instead of guessing', () => {
  const { job, proof } = snapshot();
  fault('renameSync', ledger, job);
  new SessionRegistry();
  assert.ok(fs.existsSync(proof));
  assert.equal(fs.existsSync(ledger), false);
  assert.equal(attemptTerminal(job), true);
  assert.equal(read(ledger).totalTokens, 7);
});
test('zero usage with a send counts once, zero usage without a send writes only the terminal', () => {
  const reg = new SessionRegistry();
  for (const status of ['aborted', 'error', 'noreply', 'done']) {
    const s = reg.create({ chatKey: 'group:1' });
    if (status === 'done') s.sent.push({ text: 'example' });
    assert.equal(reg.finish(s.id, status), s);
    assert.equal(reg.finish(s.id, 'done'), null);
    assert.equal(read(sessionFile(s.id)).status, status);
    s.usage.totalTokens = 77;
    assert.equal(reg.listSummaries()[0].usage.totalTokens, 0);
    if (status !== 'done') assert.equal(fs.existsSync(pending), false);
  }
  assert.equal(read(ledger).runs, 1);
  assert.equal(read(ledger).totalTokens, 0);
});
