import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import test from 'node:test';
import { createWatchLane } from './priority.mjs';

const fresh = () => new AbortController().signal;
const tick = () => new Promise(resolve => setImmediate(resolve));
const idle = { active: 'idle', waiting: false, stopped: false };

test('only success exposes a value, errors are fixed and listeners always detach', async () => {
  const lane = createWatchLane();
  const signal = fresh();
  assert.deepEqual(lane.stats(), idle);
  for (const submit of [lane.foreground, lane.background]) {
    assert.deepEqual(await submit(signal, s => {
      assert.ok(s instanceof AbortSignal && s !== signal && !s.aborted);
      return 123;
    }), { status: 'ok', value: 123 });
    assert.deepEqual(await submit(signal, () => { throw Error('private'); }), { status: 'failed' });
    assert.deepEqual(await submit(signal, () => Promise.reject(Error('private'))), { status: 'failed' });
    assert.equal(getEventListeners(signal, 'abort').length, 0);
    assert.deepEqual(lane.stats(), idle);
  }
});

test('invalid or already cancelled tasks never displace the active background', async () => {
  const lane = createWatchLane();
  const hold = Promise.withResolvers();
  let linked;
  const bg = lane.background(fresh(), s => { linked = s; return hold.promise; });
  const aborted = AbortSignal.abort('private');
  let calls = 0;
  assert.deepEqual(await lane.foreground(aborted, () => calls++), { status: 'cancelled' });
  assert.deepEqual(await lane.foreground(null, () => calls++), { status: 'failed' });
  assert.deepEqual(await lane.foreground(fresh(), null), { status: 'failed' });
  assert.deepEqual(await lane.background(fresh(), () => calls++), { status: 'busy' });
  assert.equal(calls, 0);
  assert.equal(linked.aborted, false);
  hold.resolve(5);
  assert.deepEqual(await bg, { status: 'ok', value: 5 });
});

test('one foreground preempts background, waits through async accounting, no late value', async () => {
  const lane = createWatchLane();
  const hold = Promise.withResolvers();
  const cleanup = Promise.withResolvers();
  const order = [];
  const bg = lane.background(fresh(), async s => {
    s.addEventListener('abort', () => order.push('abort'));
    await hold.promise;
    order.push('close');
    await cleanup.promise;
    order.push('accounted');
    return 'private';
  });
  const fg = lane.foreground(fresh(), () => { order.push('foreground'); return 7; });
  assert.deepEqual(await bg, { status: 'preempted' });
  assert.deepEqual(lane.stats(), { ...idle, active: 'background', waiting: true });
  for (const submit of [lane.foreground, lane.background])
    assert.deepEqual(await submit(fresh(), () => order.push('unexpected')), { status: 'busy' });
  hold.resolve();
  await tick();
  assert.deepEqual(order, ['abort', 'close']);
  cleanup.resolve();
  assert.deepEqual(await fg, { status: 'ok', value: 7 });
  assert.deepEqual(order, ['abort', 'close', 'accounted', 'foreground']);
  assert.deepEqual(lane.stats(), idle);
});

test('cancelling a waiter frees only its queue slot; replacement waits for an actual exit', async () => {
  const lane = createWatchLane();
  const hold = Promise.withResolvers();
  let called = 0;
  const bg = lane.background(fresh(), () => hold.promise);
  const c = new AbortController();
  const first = lane.foreground(c.signal, () => ++called);
  c.abort('private');
  assert.deepEqual(await first, { status: 'cancelled' });
  assert.deepEqual(await bg, { status: 'preempted' });
  assert.deepEqual(lane.stats(), { ...idle, active: 'background' });
  const second = lane.foreground(fresh(), () => ++called);
  assert.equal(called, 0);
  hold.reject(Error('private'));
  assert.deepEqual(await second, { status: 'ok', value: 1 });
  assert.deepEqual(lane.stats(), idle);
});

test('external abort suppresses late fulfillment even with a blocking event listener', async () => {
  const lane = createWatchLane();
  const c = new AbortController();
  const hold = Promise.withResolvers();
  c.signal.addEventListener('abort', e => e.stopImmediatePropagation());
  let linked;
  const run = lane.foreground(c.signal, s => { linked = s; return hold.promise; });
  c.abort('private');
  assert.deepEqual(await run, { status: 'cancelled' });
  assert.ok(linked.aborted);
  assert.notEqual(linked.reason, 'private');
  assert.deepEqual(lane.stats(), { ...idle, active: 'foreground' });
  for (const submit of [lane.foreground, lane.background])
    assert.deepEqual(await submit(fresh(), () => 1), { status: 'busy' });
  hold.resolve('private');
  await tick();
  assert.deepEqual(lane.stats(), idle);
});

test('stop cancels the waiter, is idempotent and waits for physical drain', async () => {
  const lane = createWatchLane();
  const hold = Promise.withResolvers();
  let calls = 0, drained = false;
  const bg = lane.background(fresh(), () => hold.promise);
  const fg = lane.foreground(fresh(), () => ++calls);
  const drain = lane.stop();
  drain.then(() => { drained = true; });
  assert.equal(lane.stop(), drain);
  assert.deepEqual(await bg, { status: 'preempted' });
  assert.deepEqual(await fg, { status: 'stopped' });
  await tick();
  assert.equal(drained, false);
  assert.deepEqual(lane.stats(), { active: 'background', waiting: false, stopped: true });
  hold.resolve('private');
  await drain;
  assert.equal(drained, true);
  assert.deepEqual(lane.stats(), { ...idle, stopped: true });
  for (const submit of [lane.foreground, lane.background])
    assert.deepEqual(await submit(fresh(), () => ++calls), { status: 'stopped' });
  assert.equal(calls, 0);
});

test('stop interrupts an active job of either kind and drops late failure', async () => {
  for (const kind of ['foreground', 'background']) {
    const lane = createWatchLane();
    const result = lane[kind](fresh(), s => new Promise((resolve, reject) => {
      s.addEventListener('abort', () => reject(Error('private')));
    }));
    await lane.stop();
    assert.deepEqual(await result, { status: 'stopped' });
    assert.deepEqual(lane.stats(), { ...idle, stopped: true });
  }
  await createWatchLane().stop();
});

test('reentrant abort listeners cannot steal a waiting place or resurrect work on stop', async () => {
  const lane = createWatchLane();
  const hold = Promise.withResolvers();
  let nested, calls = 0;
  const bg = lane.background(fresh(), s => {
    s.addEventListener('abort', () => {
      nested = lane.foreground(fresh(), () => ++calls);
      void lane.stop();
    });
    return hold.promise;
  });
  const fg = lane.foreground(fresh(), () => ++calls);
  assert.deepEqual(await nested, { status: 'busy' });
  assert.deepEqual(await bg, { status: 'preempted' });
  assert.deepEqual(await fg, { status: 'stopped' });
  hold.resolve();
  await lane.stop();
  assert.equal(calls, 0);
});
