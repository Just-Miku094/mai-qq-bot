import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-contract-'));
const previous = process.env.QQ_AGENT_DATA_DIR;
process.env.QQ_AGENT_DATA_DIR = root;
after(() => {
  if (previous == null) delete process.env.QQ_AGENT_DATA_DIR;
  else process.env.QQ_AGENT_DATA_DIR = previous;
  fs.rmSync(root, { recursive: true, force: true });
});
const api = await import('../src/core/sessions.js');
const files = await import('../src/core/session-files.js');
const { SessionRegistry, sessionFile } = api;

test('session entry retains exports, file helper identities, arity and async boundaries', async () => {
  const aliases = ['isSessionFileName', 'sessionIdOfFile', 'listSessionFiles', 'readSessionFile'];
  assert.deepEqual(Object.keys(api).sort(),
    [...aliases, 'SessionRegistry', 'newSessionId', 'sessionFile', 'personaLabelOfPrompt'].sort());
  for (const name of aliases) assert.equal(api[name], files[name]);
  assert.deepEqual([SessionRegistry.length, api.newSessionId.length, sessionFile.length,
    api.personaLabelOfPrompt.length], [0, 0, 1, 1]);
  const methods = {
    pendingWrites: 0, drainWrites: 0, setPersistIntervalMs: 1, setStoragePolicy: 0, create: 1,
    get: 1, peek: 1, update: 1, setActivity: 2, finish: 2, pruneSessions: 0,
    compressSessions: 0, storageStats: 0, discard: 1, listSummaries: 0, todayUsage: 1, recordExternalUsage: 1
  };
  const proto = SessionRegistry.prototype;
  assert.deepEqual(Object.getOwnPropertyNames(proto).sort(), ['constructor', ...Object.keys(methods)].sort());
  for (const [name, arity] of Object.entries(methods)) {
    const fn = proto[name];
    assert.equal(fn.name, name);
    assert.equal(fn.length, arity, name);
    assert.equal(fn.constructor.name, ['drainWrites', 'compressSessions'].includes(name)
      ? 'AsyncFunction' : 'Function', name);
  }
  const sessions = new SessionRegistry();
  assert.throws(() => sessions.setStoragePolicy(null), TypeError);
  await assert.rejects(sessions.compressSessions(30, null), TypeError);
  for (const fn of ['get', 'peek', 'update', 'setActivity', 'finish']) assert.equal(sessions[fn]('missing'), null);
  assert.equal(sessions.discard(''), false);
});

test('session modules have at most 500 lines, are reachable and have no internal cycles', () => {
  const dir = new URL('../src/core/', import.meta.url);
  const names = fs.readdirSync(dir).filter(name => /^sessions(?:-.+)?\.js$/u.test(name));
  const graph = new Map();
  for (const name of names) {
    const file = new URL(name, dir);
    const source = fs.readFileSync(file, 'utf8');
    assert.ok(source.trimEnd().split('\n').length <= 500, name);
    const imports = /(?:^\s*(?:import|export)\s+(?:[^;'"]*?\bfrom\s*)?|\bimport\s*\(\s*)['"]([^'"]+)['"]/gmu;
    graph.set(name, [...source.matchAll(imports)].map(m => m[1]).filter(spec => spec.startsWith('.'))
      .map(spec => new URL(spec, file)).filter(url => new URL('.', url).href === dir.href)
      .map(url => path.posix.basename(url.pathname)).filter(dep => names.includes(dep)));
  }
  const seen = new Set();
  function visit(name, chain) {
    assert.ok(!chain.includes(name), [...chain, name].join(' -> '));
    if (seen.has(name)) return;
    for (const dep of graph.get(name)) visit(dep, [...chain, name]);
    seen.add(name);
  }
  visit('sessions.js', []);
  assert.deepEqual([...seen].sort(), names.sort());
});

test('live map survives updates, get clones deeply, peek keeps identity only while active', async () => {
  const sessions = new SessionRegistry();
  const active = sessions.current;
  assert.ok(active instanceof Map);
  const item = sessions.create({ chatKey: 'group:1', trigger: [{ senderId: '5', text: 'test' }] });
  const id = item.id;
  item.messages.push({ parts: ['one'] });
  const snapshot = sessions.get(id);
  snapshot.messages[0].parts.push('two');
  snapshot.trigger[0].text = '';
  assert.deepEqual(item.messages[0].parts, ['one']);
  assert.equal(item.trigger[0].text, 'test');
  assert.equal(active.get(id), item);
  assert.equal(sessions.peek(id), item);
  assert.equal(sessions.update(id), item);
  assert.equal(sessions.setActivity(id, 'active'), item);
  assert.equal(sessions.discard(id), false);
  assert.equal(sessions.finish(id, 'done'), item);
  await sessions.drainWrites();
  assert.equal(sessions.current, active);
  assert.equal(active.has(id), false);
  assert.notEqual(sessions.peek(id), item);
  assert.deepEqual(sessions.peek(id), sessions.get(id));
  assert.equal(sessions.peek(id).status, 'done');
  assert.equal(sessions.finish(id, 'error'), null);
});

test('zero disables optional limits, while invalid persistence intervals use the default', async () => {
  const policy = s => [s.keepFiles, s.persistIntervalMs, s.compressAfterDays, s.maxTotalBytes];
  const sessions = new SessionRegistry();
  assert.deepEqual(policy(sessions), [0, 10000, 30, 1024 ** 3]);
  for (const [v, ms] of [[0, 10000], [-1, 10000], [NaN, 10000], [Infinity, 10000],
    [1, 2000], [2500.7, 2501], [70000, 60000]]) {
    sessions.setPersistIntervalMs(v);
    assert.equal(sessions.persistIntervalMs, ms);
  }
  sessions.setStoragePolicy({ compressAfterDays: 0, maxTotalMb: 0 });
  sessions.setStoragePolicy({ compressAfterDays: -1, maxTotalMb: NaN });
  assert.deepEqual(policy(sessions), [0, 60000, 0, 0]);
  assert.deepEqual(policy(new SessionRegistry(0, { compressAfterDays: 0, maxTotalMb: 0 })), [0, 10000, 0, 0]);
  assert.deepEqual(await sessions.compressSessions(), { compressed: 0, bytesBefore: 0, bytesAfter: 0 });
  sessions.setStoragePolicy({ compressAfterDays: 5, maxTotalMb: 4 });
  assert.deepEqual(policy(sessions), [0, 60000, 5, 4 * 1024 ** 2]);
});

test('abandoned sessions repair exactly once without recording another completed run', () => {
  const sessions = new SessionRegistry();
  const finished = sessions.create({ chatKey: 'group:1' });
  finished.usage.totalTokens = 12;
  sessions.finish(finished.id, 'done');
  const file = path.join(root, 'usage-today.json');
  const ledger = fs.readFileSync(file);
  assert.equal(JSON.parse(ledger).runs, 1);
  const items = ['waiting', 'running'].map(status => {
    const s = sessions.create({ chatKey: 'group:1', status, waitUntil: Date.now() + 2000 });
    s.usage.totalTokens = 18;
    fs.writeFileSync(sessionFile(s.id), JSON.stringify(s));
    return s.id;
  });
  const restored = new SessionRegistry();
  const repaired = items.map(id => restored.peek(id));
  for (const s of repaired) {
    assert.equal(s.status, 'aborted');
    assert.equal(s.waitUntil, null);
    assert.ok(s.abortedAt && s.endedAt);
  }
  const reopened = new SessionRegistry();
  assert.deepEqual(items.map(id => reopened.peek(id)), repaired);
  assert.deepEqual(fs.readFileSync(file), ledger);
});
