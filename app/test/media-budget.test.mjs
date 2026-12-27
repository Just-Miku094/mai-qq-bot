import assert from 'node:assert/strict';
import { EventEmitter, getEventListeners, once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, test } from 'node:test';
import { closeServer, rmDirBestEffort } from './helpers/cleanup.mjs';
import {
  MEDIA_START_BYTES, mediaBudgetStats, mediaDownload, mediaError, mediaStage, withMediaBudget
} from '../src/core/media-budget.js';

const dir = mkdtempSync(join(tmpdir(), 'budget-test-'));
process.env.QQ_AGENT_DATA_DIR = dir;
after(() => rmDirBestEffort(dir));
const { safeFetchBinary, readBounded } = await import('../src/llm/safe-fetch.js');
const MiB = 1024 * 1024;
const { limits } = mediaBudgetStats();

afterEach(() => {
  const { active, queued, reservedBytes, peakReservedBytes } = mediaBudgetStats();
  assert.deepEqual([active, queued, reservedBytes], [0, 0, 0]);
  assert.ok(peakReservedBytes <= limits.bytes);
});

async function serve(t, handler) {
  const server = http.createServer(handler);
  t.after(() => closeServer(server));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

function download(url, cap, signal, timeout) {
  return withMediaBudget({ bytes: MEDIA_START_BYTES, signal }, () =>
    mediaDownload(signal, (deadline, reserveBytes) =>
      safeFetchBinary(url, cap, deadline, { allowPrivate: true, reserveBytes }), timeout));
}

for (const declared of [false, true]) {
  test('media download enforces exact bounds with ' + (declared ? 'content length' : 'chunked data'), async t => {
    const url = await serve(t, (_req, res) => {
      if (declared) res.setHeader('Content-Length', 4);
      res.write('ab');
      res.end('cd');
    });
    const before = mediaBudgetStats();
    assert.equal((await download(url, 4)).buffer.toString(), 'abcd');
    await assert.rejects(download(url, 3), /响应体超过/);
    const after = mediaBudgetStats();
    assert.equal(after.failures.input - before.failures.input, 1);
    assert.equal(after.stages.download.bytes - before.stages.download.bytes, 4);
    assert.equal(after.stages.download.failed - before.stages.download.failed, 1);
  });
}

test('malformed length, truncated response and early close cannot return partial bytes', async () => {
  for (const [length, end] of [[1, 'end'], [4, 'end'], [undefined, 'close']]) {
    const res = new EventEmitter();
    let destroyed = false;
    res.destroy = () => { destroyed = true; };
    const result = readBounded(res, 32, false, () => {}, length);
    res.emit('data', Buffer.from('ab'));
    res.emit(end);
    await assert.rejects(result);
    if (length === 1) assert.equal(destroyed, true);
  }
});

test('two simultaneous inputs can reach the budget and only an overdrawn stream is closed', { timeout: 10000 }, async t => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const url = await serve(t, (_req, res) => {
    res.on('close', closed.resolve);
    // Reserve the declared size before allocating. A single actual byte suffices for this case.
    res.writeHead(200, { 'content-length': MEDIA_START_BYTES + 1 });
    res.write('a');
  });
  const other = withMediaBudget({ bytes: MEDIA_START_BYTES }, () =>
    mediaDownload(undefined, async (_, reserve) => {
      reserve(64 * MiB);
      started.resolve();
      await finish.promise;
      return { buffer: Buffer.from('ok') };
    }));
  try {
    await started.promise;
    const before = mediaBudgetStats();
    const excess = download(url, 64 * MiB);
    assert.equal(mediaBudgetStats().reservedBytes, limits.bytes);
    const next = withMediaBudget({ bytes: MEDIA_START_BYTES }, () => 'next');
    assert.equal(mediaBudgetStats().queued, 1);
    await assert.rejects(excess, { mediaReason: 'capacity' });
    assert.equal(await next, 'next');
    await closed.promise;
    const after = mediaBudgetStats();
    assert.equal(after.failures.capacity - before.failures.capacity, 1);
    assert.equal(after.reservedBytes, 64 * MiB);
    assert.equal(after.active, 1);
  } finally {
    finish.resolve();
    assert.equal((await other).buffer.toString(), 'ok');
  }
});

test('unknown length can grow across chunks and stale stream callbacks cannot debit another job', async () => {
  const response = new EventEmitter();
  let oldReserve;
  const ready = Promise.withResolvers();
  const job = withMediaBudget({ bytes: 1 }, () =>
    mediaDownload(undefined, async (_, reserve) => {
      oldReserve = reserve;
      const result = readBounded(response, 16, false, reserve);
      ready.resolve();
      return { buffer: (await result).body };
    }));
  await ready.promise;
  // These events deliberately run outside the lease's async context.
  response.emit('data', Buffer.from('abc'));
  assert.equal(mediaBudgetStats().reservedBytes, 3);
  response.emit('data', Buffer.from('def'));
  assert.equal(mediaBudgetStats().reservedBytes, 6);
  response.emit('end');
  assert.equal((await job).buffer.toString(), 'abcdef');
  await withMediaBudget({ bytes: 1 }, () => {
    assert.throws(() => oldReserve(5));
    assert.equal(mediaBudgetStats().reservedBytes, 1);
  });
});

test('download deadline interrupts an open body without cancelling the caller or a sibling', { timeout: 10000 }, async t => {
  const deadline = new AbortController();
  const parent = new AbortController();
  const closed = Promise.withResolvers();
  const url = await serve(t, (req, res) => {
    if (req.url === '/ok') return res.end('ok');
    res.on('close', closed.resolve);
    res.write('a');
    deadline.abort(new DOMException('expired', 'TimeoutError'));
  });
  const original = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', ms => ms === 1234 ? deadline.signal : original(ms));
  const before = mediaBudgetStats().failures.timeout;
  const slow = download(url + '/slow', 4, parent.signal, 1234);
  const healthy = download(url + '/ok', 4, parent.signal);
  await assert.rejects(slow, { name: 'TimeoutError' });
  assert.equal((await healthy).buffer.toString(), 'ok');
  await closed.promise;
  assert.equal(parent.signal.aborted, false);
  assert.equal(mediaBudgetStats().failures.timeout, before + 1);
});

test('queue timeout and cancellation release listeners and do not admit expired work', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const gate = Promise.withResolvers();
  const hold = withMediaBudget({ bytes: limits.bytes }, () => gate.promise);
  const cancelled = new AbortController();
  const alive = new AbortController();
  const work = t.mock.fn();
  try {
    const a = withMediaBudget({ bytes: 1, signal: cancelled.signal }, work);
    const b = withMediaBudget({ bytes: 1, signal: alive.signal }, work);
    assert.equal(mediaBudgetStats().queued, 2);
    cancelled.abort();
    await assert.rejects(a, { name: 'AbortError' });
    assert.equal(mediaBudgetStats().queued, 1);
    t.mock.timers.tick(limits.waitMs);
    await assert.rejects(b, { mediaReason: 'timeout' });
    assert.equal(mediaBudgetStats().queued, 0);
    for (const { signal } of [cancelled, alive]) assert.equal(getEventListeners(signal, 'abort').length, 0);
    assert.equal(work.mock.callCount(), 0);
  } finally {
    gate.resolve();
    await hold;
  }
});

test('statistics are detached numeric aggregates with fixed stage and reason names', async () => {
  const before = mediaBudgetStats();
  const marker = 'private-fixture-label';
  await assert.rejects(mediaStage(marker, () => {}));
  await assert.rejects(withMediaBudget({ bytes: 4 }, () => mediaStage('probe', () => {
    throw mediaError(marker, marker);
  })));
  const stats = mediaBudgetStats();
  assert.equal(stats.failures.probe, before.failures.probe + 1);
  assert.deepEqual(Object.keys(stats.failures), Object.keys(before.failures));
  assert.deepEqual(Object.keys(stats.stages), ['queue', 'download', 'probe', 'transcode']);
  assert.ok(!JSON.stringify(stats).includes(marker));
  const numeric = obj => Object.values(obj).every(v => Number.isFinite(v) || (v && typeof v === 'object' && numeric(v)));
  assert.ok(numeric(stats));
  stats.stages.probe.failed = -1;
  stats.failures.probe = -1;
  assert.equal(mediaBudgetStats().stages.probe.failed, before.stages.probe.failed + 1);
  assert.equal(mediaBudgetStats().failures.probe, before.failures.probe + 1);
});
