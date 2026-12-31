// Pause a real running write after the private temporary file has been
// written, before the async continuation can publish the stale snapshot.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-stale-'));
const prior = process.env.QQ_AGENT_DATA_DIR;
process.env.QQ_AGENT_DATA_DIR = root;
const clear = () => fs.rmSync(root, { recursive: true, force: true });
after(() => {
  clear();
  if (prior === undefined) delete process.env.QQ_AGENT_DATA_DIR;
  else process.env.QQ_AGENT_DATA_DIR = prior;
});
const { SessionRegistry, sessionFile } = await import('../src/core/sessions.js');
const { setRuntimeConfig, DEFAULT_CONFIG } = await import('../src/core/config.js');

beforeEach(t => {
  clear();
  fs.mkdirSync(root, { mode: 0o700 });
  setRuntimeConfig(structuredClone(DEFAULT_CONFIG));
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.UTC(2026, 2, 3, 6) });
});

async function pausedUpdate(t, reg, id) {
  const staged = Promise.withResolvers(), release = Promise.withResolvers();
  const write = fs.promises.writeFile;
  t.mock.method(fs.promises, 'writeFile', async (file, ...args) => {
    const result = await write(file, ...args);
    if (path.dirname(file) === path.dirname(sessionFile(id)) && file.endsWith('.tmp')) {
      staged.resolve();
      await release.promise;
    }
    return result;
  });
  reg.update(id);
  const writes = reg.pendingWrites();
  assert.ok(writes.length);
  await Promise.race([staged.promise, Promise.all(writes).then(() => assert.fail('write not paused'))]);
  return async () => {
    release.resolve();
    await Promise.all(writes);
    assert.equal(reg.pendingWrites().length, 0);
    assert.ok(fs.readdirSync(root, { recursive: true }).every(file => !file.endsWith('.tmp')));
  };
}

test('session stale write / cleanup uses the original id even when the returned object is reused', async t => {
  const owner = new SessionRegistry();
  const { id } = owner.create({ chatKey: 'group:2' });
  const release = await pausedUpdate(t, owner, id);
  try {
    const finished = owner.finish(id, 'done');
    finished.id = 'changed-after-finish';
  } finally { await release(); }
  assert.equal(owner._writeStates.has(id), false);
  assert.equal(JSON.parse(fs.readFileSync(sessionFile(id), 'utf8')).status, 'done');
});

for (const retry of [false, true]) {
  test('session stale write / sibling cannot overwrite a finished owner' + (retry ? ' after retry' : ''), async t => {
    const owner = new SessionRegistry(), sibling = new SessionRegistry();
    const s = owner.create({ chatKey: 'group:2' });
    s.usage.totalTokens = 7;
    const { id } = s;
    sibling.current.set(id, structuredClone(s));
    const release = await pausedUpdate(t, sibling, id);
    const file = sessionFile(id), ledger = path.join(root, 'usage-today.json');
    let expected, charged;
    try {
      if (retry) {
        const rename = fs.renameSync;
        let fault = true;
        t.mock.method(fs, 'renameSync', (from, to) => {
          if (to === file && fault) {
            fault = false;
            throw Object.assign(new Error('synthetic fault'), { code: 'EIO' });
          }
          return rename(from, to);
        });
      }
      expected = JSON.stringify(owner.finish(id, 'done'));
      if (retry) {
        assert.equal(owner.pendingWrites().length, 1);
        t.mock.timers.tick(250);
        await new Promise(resolve => setImmediate(resolve));
      }
      assert.equal(owner.pendingWrites().length, 0);
      assert.equal(fs.readFileSync(file, 'utf8'), expected);
      charged = fs.readFileSync(ledger, 'utf8');
      assert.equal(JSON.parse(charged).totalTokens, 7);
    } finally { await release(); }
    const actual = fs.readFileSync(file, 'utf8');
    assert.equal(JSON.parse(actual).status, 'done');
    assert.equal(actual, expected);
    assert.equal(fs.readFileSync(ledger, 'utf8'), charged);
  });
}
