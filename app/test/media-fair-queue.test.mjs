import assert from 'node:assert/strict';
import { test, afterEach } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { createMediaQueue } from '../src/core/media-fair-queue.js';
import { mediaBudgetStats, mediaDiagnostics, settleMediaInput, withMediaBudget, withMediaConversation } from '../src/core/media-budget.js';
import { cancelMessageReads, withMediaSources } from '../src/core/media-reads.js';

const { limits } = mediaBudgetStats();
const run = (chatKey, task, bytes = 1, signal) => withMediaConversation(chatKey,
  () => withMediaBudget({ bytes, signal }, task));

afterEach(() => {
  const { active, queued, reservedBytes, peakReservedBytes } = mediaBudgetStats();
  assert.deepEqual([active, queued, reservedBytes], [0, 0, 0]);
  assert.ok(peakReservedBytes <= limits.bytes);
});

function clockQueue() {
  let time = 0;
  const q = createMediaQueue({ waitMs: limits.waitMs, now: () => time });
  const push = (key, bytes = 1) => {
    const item = { key, bytes };
    q.push(item);
    return item;
  };
  return { q, push, tick: ms => { time += ms; } };
}

test('fair lanes rotate in FIFO order even after every head was promoted', () => {
  const { q, push, tick } = clockQueue();
  const lanes = ['a', 'b', 'c'].map(k => [push(k), push(k), push(k)]);
  tick(limits.waitMs / 2 + 1);
  for (let i = 0; i < 3; i++) {
    for (const lane of lanes) {
      const { item } = q.next(1);
      assert.equal(item, lane[i]);
      q.take(item);
      q.release(item.key);
    }
  }
  assert.equal(q.length, 0);
});

test('the oldest promoted head reserves bytes, expired heads cannot start after event loop lag', () => {
  const { q, push, tick } = clockQueue();
  const big = push('a', 30);
  push('a', 1);
  tick(limits.waitMs / 2 - 1);
  const tiny = push('b', 1);
  assert.equal(q.next(1).item, tiny);
  tick(1);
  assert.deepEqual(q.next(1), {});
  assert.equal(q.next(30).item, big);
  tick(limits.waitMs / 2);
  assert.equal(q.next(30).expired, big);
  assert.ok(q.remove(big));
  assert.equal(q.next(30).expired.key, 'a');
});

test('a chat may borrow both slots after a bounded grace and long waits outrank fresh arrivals', () => {
  const { q, push, tick } = clockQueue();
  q.take(push('a'));
  const other = push('a');
  const { delay } = q.next(1);
  assert.equal(delay, 24);
  tick(delay);
  assert.equal(q.next(1).item, other);
  const next = push('b');
  assert.equal(q.next(1).item, next);
  q.take(next);
  q.release('b');
  tick(limits.waitMs / 2);
  push('c');
  assert.equal(q.next(1).item, other);
  q.take(other);
  q.release('a');
  q.release('a');
});

test('independent reads retain their lane across awaits, then recall and anonymous diagnostics stay isolated', async () => {
  const store = {};
  const gate = Promise.withResolvers();
  const order = [];
  const key = 'group:17';
  const submit = (chatKey, mid) => withMediaSources({ store, chatKey }, [{ mid }], async signal => {
    await Promise.resolve();
    return withMediaBudget({ bytes: 1, signal }, () => {
      order.push(chatKey);
      return gate.promise;
    });
  });
  const first = submit(key, 1);
  const cancelled = assert.rejects(submit(key, 2), { code: 'DELIVERY_CANCELLED' });
  const second = submit('private:17', 2);
  try {
    await turn();
    assert.deepEqual(order, [key, 'private:17']);
    assert.equal(mediaBudgetStats().queued, 1);
    cancelMessageReads(store, key, 2);
    await cancelled;
    assert.equal(mediaBudgetStats().queued, 0);
    assert.doesNotMatch(JSON.stringify(mediaDiagnostics()), /group:17|private:17/);
  } finally {
    gate.resolve();
    await Promise.all([first, second]);
  }
});

test('one active lane can really borrow the second slot, while another waits for a release', async () => {
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const first = run('a', () => gate.promise);
  const borrowed = run('a', () => { started.resolve(); return gate.promise; });
  try {
    await started.promise;
    assert.equal(mediaBudgetStats().active, 2);
    const next = run('b', () => 42);
    assert.equal(mediaBudgetStats().queued, 1);
    gate.resolve();
    assert.equal(await next, 42);
  } finally {
    gate.resolve();
    await Promise.all([first, borrowed]);
  }
});

test('new work may use spare bytes without overtaking a blocked sibling; shrinking wakes the head', async () => {
  const shrink = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const holder = run('x', async () => {
    await shrink.promise;
    settleMediaInput(1);
    await finish.promise;
  }, limits.bytes - 1);
  const order = [];
  const big = run('a', () => order.push('a1'), 2);
  const sibling = run('a', () => order.push('a2'));
  const tiny = run('b', () => order.push('b1'));
  try {
    await tiny;
    assert.deepEqual(order, ['b1']);
    shrink.resolve();
    await Promise.all([big, sibling]);
    assert.deepEqual(order, ['b1', 'a1', 'a2']);
  } finally {
    shrink.resolve();
    finish.resolve();
    await holder;
  }
});

test('queue cap is global and a cancelled waiter returns exactly one place', async () => {
  assert.deepEqual(limits, { slots: 2, bytes: 80 * 1024 * 1024, queue: 32, waitMs: 8000 });
  const gate = Promise.withResolvers();
  const holder = run('held', () => gate.promise, limits.bytes);
  const controllers = Array.from({ length: limits.queue }, () => new AbortController());
  const jobs = controllers.map((c, i) => assert.rejects(
    run('lane-' + i, () => assert.fail('cancelled waiter admitted'), 1, c.signal), { name: 'AbortError' }));
  try {
    await assert.rejects(run('new', () => 1), { mediaReason: 'queue_full' });
    controllers[0].abort();
    const entered = run('new', () => 7);
    assert.equal(mediaBudgetStats().queued, 32);
    for (const c of controllers) c.abort();
    await Promise.all(jobs);
    assert.equal(mediaBudgetStats().queued, 1);
    gate.resolve();
    assert.equal(await entered, 7);
  } finally {
    for (const c of controllers) c.abort();
    gate.resolve();
    await holder;
  }
});
