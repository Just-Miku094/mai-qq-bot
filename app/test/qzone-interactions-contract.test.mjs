import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qzone-contract-'));
const before = process.env.QQ_AGENT_DATA_DIR;
process.env.QQ_AGENT_DATA_DIR = dir;
after(() => {
  if (before === undefined) delete process.env.QQ_AGENT_DATA_DIR;
  else process.env.QQ_AGENT_DATA_DIR = before;
  fs.rmSync(dir, { recursive: true, force: true });
});

const api = await import('../src/features/qzone-interactions.js');
const policy = await import('../src/features/qzone-interactions-policy.js');
const { QzoneInteractionManager: Manager } = api;

test('Qzone facade keeps public method order, descriptors, arities and async boundaries', () => {
  assert.deepEqual(Object.keys(api), ['QzoneInteractionManager', 'isNonFailureRunError']);
  assert.equal(api.isNonFailureRunError.length, 1);
  assert.equal(api.isNonFailureRunError.constructor.name, 'Function');
  assert.equal(Manager.name, 'QzoneInteractionManager');
  assert.equal(Manager.length, 1);
  assert.throws(() => new Manager(), TypeError);
  const names = ['constructor', 'status', 'start', 'stop', 'abort', 'reconfigure',
    'runNow', 'markExternalActed', 'watchExternalPost'];
  assert.deepEqual(Reflect.ownKeys(Manager.prototype), names);
  for (const name of names) {
    const prop = Object.getOwnPropertyDescriptor(Manager.prototype, name);
    assert.deepEqual([prop.enumerable, prop.configurable, prop.writable], [false, true, true], name);
    if (name === 'constructor') continue;
    const fn = prop.value;
    assert.equal(fn.name, name);
    assert.equal(fn.length, 0);
    assert.equal(fn.constructor.name, ['abort', 'runNow'].includes(name) ? 'AsyncFunction' : 'Function');
  }
});

test('each instance owns fresh state and keeps injected dependencies by reference', () => {
  const deps = {
    onebot: {}, qzoneWeb: {}, memory: {}, sessions: {}, socialTopology: {},
    complete: assert.fail, sleep: assert.fail, emit: assert.fail, log: assert.fail,
    setProactiveSuppressed: assert.fail, scheduleWake: assert.fail, now: () => 1, random: () => 0
  };
  const first = new Manager(deps);
  const second = new Manager({ ...deps, scheduleWake: 1, emit: false });
  for (const [name, ref] of Object.entries(deps)) assert.equal(first[name], ref, name);
  assert.equal(second.scheduleWake, null);
  assert.equal(typeof second.emit, 'function');
  assert.equal(second.stateFile, path.join(dir, 'qzone-interactions.json'));
  for (const name of ['feeds', 'comments', 'watchedPosts', 'runs']) {
    assert.notEqual(first.state[name], second.state[name]);
    assert.deepEqual(first.state[name], []);
  }
  assert.deepEqual([first.running, first.task, first.timer, first.controller, first.stopped, first.nextRunAt],
    [null, null, null, null, true, 0]);
  assert.ok(!fs.existsSync(first.stateFile));
});

test('Qzone entry and helpers remain small, reachable and acyclic', () => {
  const folder = new URL('../src/features/', import.meta.url);
  const names = fs.readdirSync(folder).filter(name => /^qzone-interactions(?:-[\w-]+)?\.js$/u.test(name));
  const graph = new Map();
  for (const name of names) {
    const file = new URL(name, folder);
    const source = fs.readFileSync(file, 'utf8');
    const max = name === 'qzone-interactions.js' ? 300 : 500;
    assert.ok(source.replace(/\n$/u, '').split('\n').length <= max, name);
    const imports = /(?:^\s*(?:import|export)\s+(?:[^;'"]*?\bfrom\s*)?|\bimport\s*\(\s*)['"]([^'"]+)['"]/gmu;
    const deps = [...source.matchAll(imports)].map(m => m[1]).filter(spec => spec.startsWith('.'))
      .map(spec => new URL(spec, file)).filter(url => new URL('.', url).href === folder.href)
      .map(url => path.posix.basename(url.pathname)).filter(dep => names.includes(dep));
    graph.set(name, deps);
  }
  const seen = new Set();
  function visit(name, stack) {
    assert.ok(!stack.includes(name), [...stack, name].join(' -> '));
    if (seen.has(name)) return;
    for (const dep of graph.get(name)) visit(dep, [...stack, name]);
    seen.add(name);
  }
  visit('qzone-interactions.js', []);
  assert.ok(names.length > 1);
  assert.deepEqual([...seen].sort(), names.sort());
});

test('rate limits preserve zero, upper caps, hour boundaries and fixed vs ranged polling', () => {
  for (const value of [0, 100]) {
    const cfg = policy.normalizeOptions({
      maxLikesPerRun: value, maxCommentsPerRun: value, maxRepliesPerRun: value, skipProbability: value
    });
    assert.deepEqual([cfg.maxLikesPerRun, cfg.maxCommentsPerRun, cfg.maxRepliesPerRun, cfg.skipProbability],
      value ? [20, 10, 20, 0.9] : [0, 0, 0, 0]);
  }
  const cfg = policy.normalizeOptions({ replyIntervalMinutes: 4, feedIntervalMinutes: 60 });
  const hour = policy.HOUR_MS;
  assert.deepEqual([6 * hour - 1, 6 * hour, 24 * hour - 1, 24 * hour]
    .map(age => policy.detailIntervalMs(age, cfg) / 60000), [4, 30, 30, 120]);
  const now = 2 * hour;
  const state = Object.freeze({ lastFeedPollAt: now, lastReplyPollAt: now - 240000,
    nextFeedPollAt: now, nextReplyPollAt: now + 1 });
  assert.deepEqual(policy.pollDue(state, cfg, now, false, false), { feedDue: false, replyDue: true });
  assert.deepEqual(policy.pollDue(state, cfg, now, true, true), { feedDue: true, replyDue: false });
  const delays = [0, 1, 2, 3, 4, 5, 6, 7].map(failStreak =>
    policy.nextDelayMs({ ...state, failStreak }, cfg, now, true, true));
  assert.deepEqual(delays, [1000, ...[2, 4, 8, 16, 30, 30, 30].map(n => n * 60000)]);
});
