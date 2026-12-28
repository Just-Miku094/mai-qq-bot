import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { gzipSync } from 'node:zlib';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'waiting-guard-'));
const previous = process.env.QQ_AGENT_DATA_DIR;
process.env.QQ_AGENT_DATA_DIR = root;
const clean = () => fs.rmSync(root, { force: true, recursive: true });
after(() => {
  if (previous === undefined) delete process.env.QQ_AGENT_DATA_DIR;
  else process.env.QQ_AGENT_DATA_DIR = previous;
  clean();
});
process.once('exit', clean);

const { SessionRegistry, sessionFile } = await import('../src/core/sessions.js');
const { discardWaiting, previewWaiting, promoteWaiting } = await import('../src/core/waiting-session.js');
const { tryArchiveLock } = await import('../src/core/sessions-archive-lock.js');
const chatKey = 'group:1';
const wait = registry => registry.create({ chatKey, trigger: 'message', status: 'waiting' });

function queue(sessions) {
  const events = [];
  return { sessions, events, emit: (name, body) => events.push([name, body]) };
}

function before(registry) {
  const { current, index, _lastPersistAt, _writeStates, _statsCache, _indexRecords } = registry;
  const snapshot = () => structuredClone({
    current: registry.current, index: registry.index, last: registry._lastPersistAt,
    writes: registry._writeStates, records: registry._indexRecords, stats: registry._statsCache
  });
  const contents = () => fs.readdirSync(root, { recursive: true }).sort().map(name => {
    const file = path.join(root, name);
    const stat = fs.lstatSync(file, { bigint: true });
    const value = stat.isFile() ? fs.readFileSync(file) : stat.isSymbolicLink() ? fs.readlinkSync(file) : '';
    return [name, stat.ino, stat.mtimeNs, stat.ctimeNs, value];
  });
  const state = snapshot(), files = contents(), pending = registry.pendingWrites();
  return () => {
    assert.strictEqual(registry.current, current);
    assert.strictEqual(registry.index, index);
    assert.strictEqual(registry._lastPersistAt, _lastPersistAt);
    assert.strictEqual(registry._writeStates, _writeStates);
    assert.strictEqual(registry._statsCache, _statsCache);
    assert.strictEqual(registry._indexRecords, _indexRecords);
    assert.deepEqual(snapshot(), state);
    assert.deepEqual(registry.pendingWrites(), pending);
    assert.deepEqual(contents(), files);
  };
}

function denied(sessions, id) {
  const check = before(sessions);
  assert.equal(sessions.discard(id), false);
  const agent = queue(sessions);
  assert.equal(discardWaiting(agent, id), false);
  assert.deepEqual(agent.events, []);
  check();
}

test('invalid IDs, terminal records and detached waiting objects cannot authorize a deletion', () => {
  const registry = new SessionRegistry();
  const running = registry.create({ chatKey });
  const own = wait(registry);
  const { id } = own;
  registry.storageStats({ fresh: true });
  for (const bad of [undefined, null, {}, [id], 0, id + '\0', '', 'missing', './' + id, '..', '../' + id,
    '..\\' + id, '/' + id, path.dirname(sessionFile(id)) + '/' + id, running.id]) denied(registry, bad);
  own.id = running.id;
  denied(registry, id);
  own.id = id;
  registry.current.set(id, structuredClone(own));
  denied(registry, id);
  registry.current.set(id, own);
  registry.current.set('../outside', { ...own, id: '../outside' });
  fs.writeFileSync(path.join(root, 'outside.json'), 'sentinel');
  denied(registry, '../outside');
  registry.current.delete('../outside');
  assert.equal(registry.discard(id), true);
  registry.finish(running.id, 'done');
  denied(registry, running.id);
  // Even injecting the live reference again cannot restore its old permission.
  registry.current.set(id, own);
  denied(registry, id);
});

test('a nonempty usage component, call or outgoing activity makes waiting ineligible', () => {
  const registry = new SessionRegistry();
  const session = wait(registry);
  for (const key of ['calls', 'promptTokens', 'completionTokens', 'totalTokens', 'cachedTokens', 'vendorCost']) {
    const original = session.usage;
    for (const value of [1, -1, NaN]) {
      session.usage = { ...original, [key]: value };
      denied(registry, session.id);
    }
    session.usage = original;
  }
  for (const [key, value] of Object.entries({
    usage: null, sent: [{ text: 'synthetic' }], callUsage: [{}], rounds: 1, webSearchCount: 1,
    messages: [{}], visibleReply: true, outcome: { sent: 1 }, inputRound: 1, endedAt: 1,
    finishReason: 'abort', chatKey: 'group:2', startedAt: -1
  })) {
    const original = Object.getOwnPropertyDescriptor(session, key);
    session[key] = value;
    denied(registry, session.id);
    if (original) Object.defineProperty(session, key, original);
    else delete session[key];
  }
  assert.equal(registry.discard(session.id), true);
});

test('a previously promoted or written session stays protected if a caller rewinds its status', async () => {
  const registry = new SessionRegistry();
  const active = wait(registry);
  assert.equal(promoteWaiting(registry, active.id, chatKey, [], ''), active);
  active.status = 'waiting';
  denied(registry, active.id);
  const written = wait(registry);
  written.usage.calls++;
  registry.update(written.id);
  written.usage.calls = 0;
  await registry.drainWrites();
  denied(registry, written.id);
  registry.finish(active.id, 'aborted');
  registry.finish(written.id, 'aborted');
});

test('recovered archive, unknown sibling and conflicting storage block stale owners', () => {
  const first = new SessionRegistry();
  const session = wait(first);
  const second = new SessionRegistry();
  assert.equal(second.get(session.id).status, 'aborted');
  denied(second, session.id);
  denied(first, session.id);
  const id = wait(second).id, file = sessionFile(id);
  const original = fs.readFileSync(file);
  fs.writeFileSync(file + '.gz', gzipSync(original));
  denied(second, id);
  fs.unlinkSync(file + '.gz');
  for (const patch of [{ id: 'another' }, { status: 'done' }, { startedAt: 1 },
    { chatKey: 'private:3' }, { sent: [{}] }, { usage: { totalTokens: 3 } }]) {
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(original), ...patch }));
    denied(second, id);
  }
  fs.writeFileSync(file, original);
  const unlock = tryArchiveLock(id);
  try { denied(second, id); } finally { unlock(); }
  assert.equal(second.discard(id), true);
});

test('links are never treated as disposable waiting archives', { skip: process.platform === 'win32' }, () => {
  const sessions = new SessionRegistry();
  const id = wait(sessions).id;
  const file = sessionFile(id), other = path.join(root, 'other');
  fs.renameSync(file, other);
  fs.symlinkSync(other, file);
  denied(sessions, id);
  fs.unlinkSync(file);
  fs.linkSync(other, file);
  denied(sessions, id);
  fs.unlinkSync(file);
  fs.renameSync(other, file);
  fs.symlinkSync(other, file + '.gz');
  denied(sessions, id);
  fs.unlinkSync(file + '.gz');
  assert.equal(sessions.discard(id), true);
});

test('a missing index or an absent waiting file does not suppress a confirmed cleanup event', () => {
  const sessions = new SessionRegistry();
  for (const missing of ['index', 'file']) {
    const agent = queue(sessions);
    const id = wait(sessions).id;
    if (missing === 'index') {
      sessions._indexRecords.delete(id);
      sessions.index = sessions.index.filter(row => row.id !== id);
    } else fs.unlinkSync(sessionFile(id));
    assert.equal(discardWaiting(agent, id), true);
    assert.equal(discardWaiting(agent, id), false);
    assert.equal(sessions.finish(id, 'done'), null);
    assert.equal(sessions.get(id), null);
    assert.deepEqual(agent.events, [['session-end', { sessionId: id, chatKey, status: 'discarded', discarded: true }]]);
  }
});

test('failed unlink, no-op unlink and directory sync failure cannot announce a successful cleanup', t => {
  const sessions = new SessionRegistry();
  const agent = queue(sessions);
  const id = wait(sessions).id;
  const file = sessionFile(id);
  const batch = { waitingSessionId: id };
  const preview = () => previewWaiting(agent, chatKey, batch, { shouldRespond: false }, 0);
  const endCount = () => agent.events.filter(([event]) => event === 'session-end').length;
  const fail = () => { throw Object.assign(new Error('synthetic failure'), { code: 'EIO' }); };
  const original = fs.unlinkSync;
  for (const action of [fail, () => {}]) {
    const unlink = t.mock.method(fs, 'unlinkSync', target => target === file ? action() : original(target));
    try { preview(); } finally { unlink.mock.restore(); }
    assert.equal(batch.waitingSessionId, id);
    assert.equal(endCount(), 0);
    assert.equal(sessions.current.has(id), true);
    assert.equal(fs.existsSync(file), true);
  }
  const fault = t.mock.method(fs, 'fsyncSync', fail);
  try { preview(); } finally { fault.mock.restore(); }
  assert.equal(batch.waitingSessionId, id);
  assert.equal(endCount(), 0);
  assert.equal(sessions.current.has(id), true);
  preview();
  assert.equal(batch.waitingSessionId, null);
  assert.equal(endCount(), 1);
  assert.equal(sessions.get(id), null);
});

test('finish wins over discard during an outstanding waiting write', async t => {
  const sessions = new SessionRegistry();
  const { id } = wait(sessions);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const write = fs.promises.writeFile;
  const stub = t.mock.method(fs.promises, 'writeFile', async (...args) => {
    await write(...args);
    if (String(args[0]).startsWith(sessionFile(id) + '.')) {
      entered.resolve();
      await release.promise;
    }
  });
  try {
    sessions.update(id);
    await entered.promise;
    sessions.finish(id, 'done');
    denied(sessions, id);
  } finally {
    release.resolve();
    stub.mock.restore();
    await sessions.drainWrites();
  }
  assert.equal(sessions.get(id).status, 'done');
  assert.equal(sessions._writeStates.has(id), false);
  assert.equal(sessions.pendingWrites().length, 0);
});
