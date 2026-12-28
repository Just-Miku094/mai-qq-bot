import test from 'node:test';
import assert from 'node:assert/strict';
import { createVideoQueue } from './queue.mjs';

const A = 'BV1qqq000001', B = 'BV1qqq000002', C = 'BV1qqq000003';
const day = 86400000;
const canary = 'private-fixture';
const frame = Object.freeze({ kind: 'frame', durationSec: 65, seekSec: 10,
  sampled: 1, heardClip: true, subtitle: true, keywordCount: 2,
  inspected: true, complete: true, unsafe: canary });
const nextTurn = () => new Promise(resolve => setImmediate(resolve));
function form(input = A, scope = {}) {
  return { input, scope, signal: new AbortController().signal };
}
function make(overrides = {}) {
  const state = { now: 0, idle: true, allowed: true, picks: 0, watches: [] };
  const queue = createVideoQueue({
    now: () => state.now, canRun: () => state.allowed, isIdle: () => state.idle,
    nextRecommendation() { state.picks++; return { bvid: A }; },
    watch({ bvid }) { state.watches.push(bvid); return frame; },
    ...overrides
  });
  return { state, ...queue };
}

test('default is closed and read-only; no implicit background poll', async () => {
  const q = createVideoQueue({ watch: () => { throw Error('unexpected'); } });
  assert.deepEqual(Object.keys(q), ['tick','request','stop','stats']);
  assert.equal((await q.tick()).status,'inactive');
  assert.equal((await q.request(form())).status,'inactive');
  assert.equal(q.stats().watches, 0);
  const noSource = make({ nextRecommendation: undefined });
  assert.equal((await noSource.tick()).status,'empty');
  assert.equal(noSource.stats().watches, 0);
});

test('automatic activity requires both eligibility gates, manual still needs time permission', async () => {
  const q = make();
  q.state.idle = false;
  assert.equal((await q.tick()).status,'occupied');
  assert.equal((await q.request(form())).status,'ok');
  q.state.allowed = false;
  assert.equal((await q.tick()).status,'inactive');
  assert.equal((await q.request(form())).status,'inactive');
  assert.equal(q.state.picks,0);
  assert.equal(q.stats().auto,0);
  assert.equal((await make({ isIdle: () => 1 }).tick()).status,'occupied');
});

test('recommendations receive no chat inputs and no feedback; only allowlisted evidence leaves', async () => {
  const calls = [];
  const q = make({
    nextRecommendation: input => { calls.push(input); return { bvid: A, description: canary }; },
    watch: input => { calls.push(input); return frame; }
  });
  const r = await q.tick({ scope: canary, text: canary });
  assert.equal(r.status,'ok');
  assert.equal(r.kind,'frame');
  assert.equal(r.evidence.complete,false);
  assert.equal(r.evidence.sampled,1);
  assert.equal(r.evidence.inspected,true);
  assert.deepEqual(calls.map(x => Object.keys(x).sort()), [['signal','source'],['bvid','signal','source']]);
  assert.ok(calls.every(x => x.source === 'bilibili' && x.signal instanceof AbortSignal));
  assert.ok(!JSON.stringify([r,calls,q.stats()]).includes(canary));
  assert.ok(!JSON.stringify(q.stats()).includes(A));
  assert.ok(Object.isFrozen(r.evidence) && Object.isFrozen(q.stats()));
});

test('only standard BV links or IDs pass, tracking parameters never reach the adapter', async () => {
  const q = make();
  for (const input of [A,'https://www.bilibili.com/video/' + A + '/?p=1&query=' + canary,
    'https://m.bilibili.com/video/' + A + '#comments', 'http://bilibili.com/video/' + A]) {
    assert.equal((await q.request(form(input))).status,'ok');
  }
  for (const input of [A + 'X', ' ' + A + ' and others', A.slice(0,8), 'https://b23.tv/' + A,
    'https://www.bilibili.com/video/' + A + '?p=2', 'https://www.bilibili.com/video/' + A + '?p=1&p=3',
    'https://bilibili.com.invalid/video/' + A, 'https://x@www.bilibili.com/video/' + A,
    'https://invalid.test/?id=' + A, 1, [], '', canary, null]) {
    assert.equal((await q.request(form(input))).status,'invalid');
  }
  for (const req of [null, {}, { ...form(), scope: canary }, { ...form(), signal: null },
    { ...form(),source: 'douyin' }, { scope: {}, signal: form().signal }]) {
    assert.equal((await q.request(req)).status,'invalid');
  }
  assert.equal(q.state.picks,0);
  assert.deepEqual(q.state.watches,[A,A,A,A]);
});

test('independent conversation scope, background scope, seen TTL and cooldown', async () => {
  const q = make();
  const first = form(), second = form();
  assert.equal((await q.request(first)).status,'ok');
  assert.equal((await q.request(first)).status,'seen');
  assert.equal((await q.request(second)).status,'ok');
  assert.equal((await q.tick()).status,'ok');
  assert.equal((await q.tick()).status,'cooldown');
  q.state.now = 29999;
  assert.equal((await q.request(form(B, first.scope))).status,'cooldown');
  q.state.now++;
  assert.equal((await q.request(form(B, first.scope))).status,'ok');
  q.state.now = 3600000;
  assert.equal((await q.tick()).status,'seen');
  q.state.now = day;
  assert.equal((await q.tick()).status,'ok');
  assert.equal((await q.request(first)).status,'ok');
});

test('rolling budgets include failures, are split by mode and resist clock rollback', async () => {
  const q = make({ autoLimit: 1, requestLimit: 1, nextRecommendation: () => ({ bvid: canary }),
    watch: () => { throw Error(canary); } });
  assert.equal((await q.tick()).status,'empty');
  assert.deepEqual(await q.request(form()),{ status:'unavailable' });
  q.state.now = day - 1;
  assert.equal((await q.tick()).status,'budget');
  q.state.now = 1;
  assert.equal((await q.request(form(B))).status,'budget');
  q.state.now = day;
  assert.equal((await q.request(form())).status,'unavailable');
  assert.equal((await q.tick()).status,'empty');
  assert.equal(q.stats().watches,2);
  assert.equal((await make({ autoLimit: 0 }).tick()).status,'budget');
  assert.throws(() => make({ requestLimit: Infinity }),RangeError);
});

test('a cover, metadata, wrong video, or invalid frame cannot mark footage seen', async () => {
  const req = form();
  for (const kind of ['cover','metadata']) {
    const q = make({ requestCooldownMs: 0, watch: () => ({ ...frame, kind }) });
    const r = await q.request(req);
    assert.equal(r.evidence.kind,kind);
    assert.equal(r.evidence.inspected,false);
    assert.equal(r.evidence.heardClip,false);
    assert.equal(r.evidence.sampled,0);
    assert.equal((await q.request(req)).status,'ok');
  }
  for (const bad of [{...frame,bvid:B},{...frame,sampled:0},{...frame,kind:'video'},null]) {
    const q = make({ watch: () => bad });
    assert.deepEqual(await q.request(req),{status:'unavailable'});
  }
});

test('revocation before dispatch or between recommendation and capture', async () => {
  const off = new AbortController();
  off.abort(canary);
  const q = make();
  assert.equal((await q.request({ ...form(), signal:off.signal })).status,'cancelled');
  assert.equal(q.stats().request,0);
  const mid = new AbortController();
  const q2 = make({ nextRecommendation() { mid.abort(canary); return { bvid: A }; } });
  assert.deepEqual(await q2.tick({signal:mid.signal}),{status:'cancelled'});
  assert.equal(q2.stats().auto,1);
  assert.equal(q2.stats().watches,0);
});

test('changed eligibility is rechecked before capture and again before delivery', async () => {
  const q = make({ nextRecommendation() { q.state.idle = false; return { bvid:A }; } });
  assert.equal((await q.tick()).status,'occupied');
  assert.equal(q.stats().watches,0);
  const q2 = make({ watch() { q2.state.allowed = false; return frame; } });
  assert.deepEqual(await q2.request(form()), {status:'inactive'});
  assert.equal(q2.stats().frame,0);
});

test('a burst consumes one physical slot; cancellation suppresses late results even if adapter ignores it', async () => {
  const wait = Promise.withResolvers();
  const rev = new AbortController();
  let received;
  const q = make({ watch({signal}) { received = signal; return wait.promise; } });
  const owner = q.request({ ...form(), signal: rev.signal });
  const other = await Promise.all(Array.from({ length: 31 },() => q.request(form(B))));
  assert.ok(other.every(x => x.status === 'busy'));
  assert.equal(q.stats().request,1);
  rev.abort(canary);
  assert.equal((await owner).status,'cancelled');
  assert.ok(received.aborted);
  assert.equal(q.stats().active,1);
  assert.equal((await q.request(form(C))).status,'busy');
  wait.resolve(frame);
  await nextTurn();
  assert.equal(q.stats().active,0);
  assert.equal(q.stats().frame,0);
});

test('foreground preempts background without overlapping physical calls', async () => {
  const wait = Promise.withResolvers();
  let background;
  const q = make({ nextRecommendation({signal}) { background = signal; return wait.promise; } });
  const first = q.tick();
  const preferred = q.request(form(B));
  assert.ok(background.aborted);
  assert.equal((await first).status,'occupied');
  assert.equal((await q.request(form(C))).status,'busy');
  assert.equal(q.stats().waiting,1);
  assert.equal(q.stats().watches,0);
  wait.resolve({bvid:A});
  assert.equal((await preferred).bvid,B);
  assert.deepEqual(q.state.watches,[B]);
  assert.equal(q.stats().waiting,0);
});

test('queued withdrawal consumes no foreground budget; stop is idempotent and suppresses pending work', async () => {
  const wait = Promise.withResolvers();
  const q = make({ nextRecommendation: () => wait.promise });
  const first = q.tick();
  const off = new AbortController();
  const second = q.request({ ...form(), signal:off.signal });
  off.abort(canary);
  assert.equal((await second).status,'cancelled');
  const third = q.request(form(B));
  q.stop();
  q.stop();
  assert.equal((await first).status,'occupied');
  assert.equal((await third).status,'stopped');
  assert.equal(q.stats().request,0);
  wait.resolve({ bvid:A });
  await nextTurn();
  assert.equal((await q.tick()).status,'stopped');
  assert.equal(q.stats().active,0);
  assert.equal(q.stats().watches,0);
});

test('virtual timeout is bounded; no results or retries after a late return', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const wait = Promise.withResolvers();
  const q = make({ timeoutMs: 50, watch: () => wait.promise });
  const first = q.request(form());
  t.mock.timers.tick(50);
  assert.deepEqual(await first,{ status:'timeout' });
  wait.resolve(frame);
  await nextTurn();
  assert.equal(q.stats().frame,0);
  assert.equal(q.stats().active,0);
  const q2 = make({ timeoutMs: 50, watch() { q2.state.now += 50; return frame; } });
  assert.equal((await q2.request(form())).status,'timeout');
});
