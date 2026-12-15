import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  oneBotEventTimeMs, readHistoryExclusions, isExcludedHistoryTime,
  historyExcludesOneBotEvent, historyAllowsSourceTime, closeOpenHistoryExclusions
} from '../src/core/history-exclusions.js';

const cutoff = 1795704240000;
const resumedAt = cutoff + 300_000;
const event = (ms) => ({ time: ms / 1000, message_id: `test-${ms}` });
const appSource = fs.readFileSync(new URL('../src/console/app.js', import.meta.url), 'utf8') + fs.readFileSync(new URL('../src/console/ingress.js', import.meta.url), 'utf8');
const orchSource = fs.readFileSync(new URL('../src/core/orchestrator.js', import.meta.url), 'utf8');

function fixture(t, state = { version: 1, intervals: [{ afterExclusiveMs: cutoff, throughInclusiveMs: null }] }) {
  const parent = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, 'bot-history-exclusion-'));
  t.after(() => {
    const resolved = fs.realpathSync(dir);
    assert.equal(path.dirname(resolved), parent);
    assert.ok(path.basename(resolved).startsWith('bot-history-exclusion-'));
    fs.rmSync(resolved, { recursive: true, force: true });
  });
  if (state !== null) fs.writeFileSync(path.join(dir, 'history-exclusions.json'), JSON.stringify(state));
  return dir;
}

function sourceFunction(name) {
  const marker = new RegExp(`^  (?:async )?function ${name}\\(`, 'm');
  const begin = marker.exec(appSource)?.index;
  assert.notEqual(begin, undefined, name);
  const end = appSource.indexOf('\n  }', begin);
  assert.ok(end > begin, `${name} closing brace`);
  return appSource.slice(begin, end + 4).trim();
}

function instantiateFunction(name, bindings) {
  return Function(...Object.keys(bindings), `return (${sourceFunction(name)});`)(...Object.values(bindings));
}

test('normalizes Unix seconds, milliseconds and missing timestamps', () => {
  assert.equal(oneBotEventTimeMs({ time: cutoff / 1000 }), cutoff);
  assert.equal(oneBotEventTimeMs({ time: cutoff }), cutoff);
  assert.equal(oneBotEventTimeMs({ time: String(cutoff / 1000) }), cutoff);
  assert.equal(oneBotEventTimeMs({}, cutoff), cutoff);
  assert.equal(oneBotEventTimeMs({ time: 'bad' }, cutoff), cutoff);
});

test('open range is exclusive at cutoff and continues until explicit resume', (t) => {
  const dir = fixture(t);
  const state = readHistoryExclusions(dir);
  assert.equal(isExcludedHistoryTime(state, cutoff - 1), false);
  assert.equal(isExcludedHistoryTime(state, cutoff), false);
  assert.equal(isExcludedHistoryTime(state, cutoff + 1), true);
  assert.equal(isExcludedHistoryTime(state, resumedAt + 1), true);
  assert.equal(historyExcludesOneBotEvent(dir, {}, resumedAt), true);
});

test('resume atomically closes the range while keeping historic replays excluded', (t) => {
  const dir = fixture(t);
  assert.equal(closeOpenHistoryExclusions(dir, resumedAt), true);
  assert.equal(readHistoryExclusions(dir).intervals[0].throughInclusiveMs, resumedAt);
  assert.equal(historyExcludesOneBotEvent(dir, event(cutoff + 1)), true);
  assert.equal(historyExcludesOneBotEvent(dir, { time: resumedAt }), true);
  assert.equal(historyExcludesOneBotEvent(dir, event(resumedAt + 1)), false);
  assert.equal(closeOpenHistoryExclusions(dir, resumedAt + 1000), false);
  assert.deepEqual(fs.readdirSync(dir), ['history-exclusions.json']);
});

test('failed atomic rename retains the open exclusion and removes the temporary file', (t) => {
  const dir = fixture(t);
  const original = fs.readFileSync(path.join(dir, 'history-exclusions.json'), 'utf8');
  const mock = t.mock.method(fs, 'renameSync', () => {
    const error = new Error('fixture write failure');
    error.code = 'EIO';
    throw error;
  });
  assert.throws(() => closeOpenHistoryExclusions(dir, resumedAt), { code: 'HISTORY_EXCLUSION_STATE_ERROR' });
  mock.mock.restore();
  assert.equal(fs.readFileSync(path.join(dir, 'history-exclusions.json'), 'utf8'), original);
  assert.equal(historyExcludesOneBotEvent(dir, event(resumedAt + 1)), true);
  assert.deepEqual(fs.readdirSync(dir), ['history-exclusions.json']);
});

test('missing manifest preserves ordinary behavior and is not created on resume', (t) => {
  const dir = fixture(t, null);
  assert.equal(historyExcludesOneBotEvent(dir, event(cutoff + 1)), false);
  assert.equal(closeOpenHistoryExclusions(dir, resumedAt), false);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('historical sources without a timestamp are hidden only when an exclusion exists', (t) => {
  const guarded = fixture(t);
  const normal = fixture(t, null);
  assert.equal(historyAllowsSourceTime(guarded, 0), false);
  assert.equal(historyAllowsSourceTime(guarded, undefined), false);
  assert.equal(historyAllowsSourceTime(guarded, cutoff), true);
  assert.equal(historyAllowsSourceTime(guarded, (cutoff + 1) / 1000), false);
  assert.equal(historyAllowsSourceTime(normal, 0), true);
});

test('invalid JSON, invalid intervals and read errors block ingestion', (t) => {
  const dir = fixture(t);
  const file = path.join(dir, 'history-exclusions.json');
  for (const raw of ['{', JSON.stringify({ version: 1, intervals: [{}] }),
    JSON.stringify({ version: 1, intervals: [{ afterExclusiveMs: cutoff, throughInclusiveMs: cutoff - 1 }] })]) {
    fs.writeFileSync(file, raw);
    assert.throws(() => historyExcludesOneBotEvent(dir, event(cutoff + 1)), { code: 'HISTORY_EXCLUSION_STATE_ERROR' });
  }
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  assert.throws(() => historyExcludesOneBotEvent(dir, event(cutoff + 1)), { code: 'HISTORY_EXCLUSION_STATE_ERROR' });
});

test('actual ingestMessage blocks catch-up before config lookup or any write', async (t) => {
  const dir = fixture(t);
  const accepted = new Error('accepted before storage');
  const fn = instantiateFunction('ingestMessage', {
    DATA_DIR: dir, historyExcludesOneBotEvent,
    getConfig: () => { throw accepted; }
  });
  assert.equal(await fn('group', '12345', event(cutoff + 1)), undefined);
  await assert.rejects(fn('group', '12345', event(cutoff)), (error) => error === accepted);
});

test('actual event ingress blocks notices/private commands before enqueue', async (t) => {
  const dir = fixture(t);
  const fn = instantiateFunction('handleOneBotEvent', {
    DATA_DIR: dir, historyExcludesOneBotEvent, ingestStopping: false,
    isTimeActive: () => { throw new Error('must not enqueue'); }
  });
  await fn({ ...event(cutoff + 1), post_type: 'notice', notice_type: 'friend_add' });
  await fn({ ...event(cutoff + 1), post_type: 'message', message_type: 'private' });
  fs.writeFileSync(path.join(dir, 'history-exclusions.json'), '{');
  // The callback receives a rejected promise, rather than a synchronous throw.
  const pending = fn(event(cutoff + 1));
  assert.ok(pending instanceof Promise);
  await assert.rejects(pending, { code: 'HISTORY_EXCLUSION_STATE_ERROR' });
});

test('actual catch-up skips excluded history after restart and accepts post-resume messages', async (t) => {
  const dir = fixture(t);
  closeOpenHistoryExclusions(dir, resumedAt);
  const received = [];
  const fn = instantiateFunction('catchUpMissedMessages', {
    DATA_DIR: dir, historyExcludesOneBotEvent, historyAllowsSourceTime, oneBotEventTimeMs,
    ingestStopping: false,
    getConfig: () => ({ allow: { groups: ['12345'], private: [] }, onebot: {} }),
    catchupReplyWindowMs: () => 60_000,
    idList: (x) => x,
    store: { findByMid: () => false },
    onebot: { call: async () => ({ messages: [event(cutoff), event(cutoff + 1), event(resumedAt + 1), { message_id: 'unknown-time' }] }) },
    isFreshForReply: () => false,
    ingestMessage: async (_kind, _id, item) => received.push(item.message_id),
    catchupLogLine: () => '',
    console: { log: () => {} }
  });
  await fn();
  assert.deepEqual(received, [event(cutoff).message_id, event(resumedAt + 1).message_id]);
});

test('actual quoted-message resolver hides excluded source text', async (t) => {
  const dir = fixture(t);
  const fn = instantiateFunction('resolveReply', {
    DATA_DIR: dir, historyAllowsSourceTime,
    onebot: { getMsg: async () => ({ ...event(cutoff + 1), message: 'private test fixture' }) }
  });
  assert.equal(await fn('group:12345', 'test-mid'), null);
});

test('actual Qzone comment queue excludes forbidden posts, comments and undated HTML copies', (t) => {
  const dir = fixture(t);
  closeOpenHistoryExclusions(dir, resumedAt);
  const source = fs.readFileSync(new URL('../src/features/qzone-interactions.js', import.meta.url), 'utf8');
  const begin = source.indexOf('  #queueComments(post) {');
  const end = source.indexOf('\n  }', begin);
  const method = source.slice(begin, end + 4).replace('#queueComments', 'queueComments');
  const Manager = Function('DATA_DIR', 'historyAllowsSourceTime', 'qzoneCommentKey', 'cleanText',
    `return class { ${method} };`)(dir, historyAllowsSourceTime,
    (_post, comment) => comment.commentId, (s) => s);
  const manager = new Manager();
  manager.onebot = { selfId: 'self' };
  manager.state = { comments: [] };
  manager.now = () => resumedAt + 10;
  const comments = [
    { uin: 'friend', commentId: 'old', time: cutoff / 1000, content: 'before fixture' },
    { uin: 'friend', commentId: 'excluded', time: (cutoff + 1) / 1000, content: 'excluded fixture' },
    { uin: 'friend', commentId: 'new', time: (resumedAt + 1) / 1000, content: 'after fixture' },
    { uin: 'friend', commentId: 'undated', time: 0, content: 'unknown fixture' }
  ];
  manager.queueComments({ uin: 'self', tid: 'post', time: cutoff / 1000, comments });
  assert.deepEqual(manager.state.comments.map((item) => item.key), ['old', 'new']);
  assert.deepEqual(manager.state.comments[0].context.map((item) => item.commentId), ['old', 'new']);
  manager.queueComments({ uin: 'self', tid: 'excluded-post', time: (cutoff + 1) / 1000, comments });
  assert.equal(manager.state.comments.length, 2);
});

test('actual merged-forward expansion filters top-level and nested historical nodes', async (t) => {
  const dir = fixture(t);
  closeOpenHistoryExclusions(dir, resumedAt);
  const source = fs.readFileSync(new URL('../src/onebot/onebot.js', import.meta.url), 'utf8');
  const begin = source.indexOf('export async function expandForwardNodes');
  const functions = source.slice(begin).replace('export async function', 'async function');
  const expand = Function('sanitizeUserText', 'segmentsToText', 'extractMediaFromSegments', 'forwardIdFromData',
    `${functions}; return expandForwardNodes;`)((s) => s,
    async (segments) => segments.filter((s) => s.type === 'text').map((s) => s.data.text).join(''),
    () => [], (data) => data.id);
  const filterNode = (node) => historyAllowsSourceTime(dir, node.time);
  const result = await expand([
    { time: cutoff / 1000, sender: { nickname: 'before' }, message: 'before fixture' },
    { time: (cutoff + 1) / 1000, sender: { nickname: 'excluded' }, message: 'excluded fixture' },
    { time: 0, sender: { nickname: 'unknown' }, message: 'undated fixture' },
    { time: (resumedAt + 1) / 1000, sender: { nickname: 'new' }, message: [
      { type: 'text', data: { text: 'future fixture' } }, { type: 'forward', data: { id: 'nested' } }
    ] }
  ], { filterNode, fetchNested: async () => [
    { time: (cutoff + 1) / 1000, message: 'excluded nested fixture' },
    { time: (resumedAt + 1) / 1000, message: 'future nested fixture' }
  ] });
  assert.match(result.text, /before fixture/);
  assert.match(result.text, /future fixture/);
  assert.match(result.text, /future nested fixture/);
  assert.doesNotMatch(result.text, /excluded|undated/);
});

test('startup closes an open manual-use window before opening HTTP or OneBot', async (t) => {
  const dir = fixture(t);
  const reached = new Error('passed history guard before listening');
  let configReads = 0;
  const fn = instantiateFunction('start', {
    DATA_DIR: dir, readHistoryExclusions, closeOpenHistoryExclusions,
    getConfig: () => {
      configReads += 1;
      if (configReads > 1) throw reached;
      return { runtime: { paused: false } };
    }
  });
  await assert.rejects(fn(), (error) => error === reached);
  assert.ok(readHistoryExclusions(dir).intervals[0].throughInclusiveMs > cutoff);
});

function resumeFixture(dir, closeFn) {
  const start = orchSource.indexOf('  setPaused(paused, reason');
  const end = orchSource.indexOf('\n  async abortAll()', start);
  const method = orchSource.slice(start, end);
  const sequence = [];
  const Orchestrator = Function('closeOpenHistoryExclusions', 'DATA_DIR', 'updateConfig',
    `return class { ${method} };`)(closeFn, dir, () => sequence.push('config'));
  const instance = new Orchestrator();
  instance.paused = true;
  instance.controllers = new Map();
  instance.emit = () => sequence.push('status');
  return { instance, sequence };
}

test('actual resume closes exclusion before becoming active and accepts first future message', (t) => {
  const dir = fixture(t);
  const { instance, sequence } = resumeFixture(dir, (dataDir) => {
    assert.equal(instance.paused, true);
    closeOpenHistoryExclusions(dataDir, resumedAt);
  });
  instance.setPaused(false);
  assert.equal(instance.paused, false);
  assert.deepEqual(sequence, ['config', 'status']);
  assert.equal(historyExcludesOneBotEvent(dir, event(resumedAt + 1)), false);
  assert.equal(historyExcludesOneBotEvent(dir, event(resumedAt)), true);
});

test('resume IO failure leaves actual orchestrator paused and changes no config', (t) => {
  const dir = fixture(t);
  fs.writeFileSync(path.join(dir, 'history-exclusions.json'), '{');
  const { instance, sequence } = resumeFixture(dir, closeOpenHistoryExclusions);
  assert.throws(() => instance.setPaused(false), { code: 'HISTORY_EXCLUSION_STATE_ERROR' });
  assert.equal(instance.paused, true);
  assert.deepEqual(sequence, []);
});
