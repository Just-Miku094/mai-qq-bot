import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test, after } from 'node:test';
import { closeServer } from './helpers/cleanup.mjs';
import { mediaBudgetStats, withMediaBudget, mediaDownload, MEDIA_START_BYTES } from '../src/core/media-budget.js';
import { useMediaSource } from '../src/core/media-source.js';
import { withMediaSpool, mediaPrefix } from '../src/core/media-spool.js';
import { startMediaWorkspace, stopMediaWorkspace } from '../src/core/media-workspace.js';
import { detectVideoContainer } from '../src/core/media-file.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-source-'));
process.env.QQ_AGENT_DATA_DIR = dir;
after(() => fs.rmSync(dir, { force: true, recursive: true }));
const { safeFetchBinary } = await import('../src/llm/safe-fetch.js');
const { withMediaInput } = await import('../src/tools/media-process.js');
const MiB = 1024 * 1024;

async function serve(t, handler) {
  startMediaWorkspace(dir);
  const server = http.createServer(handler);
  t.after(async () => {
    await closeServer(server);
    stopMediaWorkspace();
    const stats = mediaBudgetStats();
    assert.deepEqual([stats.active, stats.queued, stats.reservedBytes, stats.spool.active, stats.spool.reservedBytes], [0, 0, 0, 0, 0]);
    assert.deepEqual(fs.readdirSync(path.join(dir, '.media-workspace')), []);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

const fetcher = (url, cap = 8 * MiB) => (signal, reserveBytes, createSink) =>
  safeFetchBinary(url, cap, signal, { allowPrivate: true, reserveBytes, createSink });

test('spooled media protects disk space without losing the neighboring small image', async t => {
  const url = await serve(t, (req, res) => {
    if (req.url === '/clip') res.write(Buffer.alloc(1024));
    res.end('small');
  });
  t.mock.method(fs.promises, 'statfs', async () => ({ bavail: 512n, bsize: BigInt(MiB) }));
  const start = mediaBudgetStats();
  const read = (key, kind) => withMediaBudget({ bytes: MEDIA_START_BYTES }, signal =>
    useMediaSource(signal, kind, fetcher(url + key), file => file.buffer.toString()));
  const items = await Promise.allSettled([read('/clip', 'video'), read('/still', 'image')]);
  assert.equal(items[0].reason.mediaReason, 'disk_space');
  assert.equal(items[1].value, 'small');
  const stats = mediaBudgetStats();
  assert.equal(stats.spool.writtenBytes, start.spool.writtenBytes);
  assert.equal(stats.failures.disk_space - start.failures.disk_space, 1);
  assert.equal(stats.spool.lowSpace - start.spool.lowSpace, 1);
  assert.ok(Object.values(stats.spool).every(n => Number.isSafeInteger(n) && n >= 0));
});

test('downloaded large atom is checked against complete length, probe and consumer share one input', async t => {
  let hits = 0;
  const clip = Buffer.alloc(2 * MiB);
  clip.writeUInt32BE(clip.length);
  clip.write('free', 4);
  const url = await serve(t, (_req, res) => {
    hits++;
    res.write(clip.subarray(0, MiB));
    res.end(clip.subarray(MiB));
  });
  const start = mediaBudgetStats();
  await withMediaBudget({ bytes: MEDIA_START_BYTES }, signal =>
    useMediaSource(signal, 'video', fetcher(url), async ({ buffer }) => {
      assert.equal(Buffer.isBuffer(buffer), false);
      const prefix = mediaPrefix(buffer);
      assert.ok(prefix.length < buffer.length);
      assert.ok(detectVideoContainer(prefix, buffer.length));
      assert.ok(!detectVideoContainer(prefix, buffer.length - 1));
      const stat = () => withMediaInput(buffer, signal, file => {
        const s = fs.statSync(file);
        assert.equal(s.size, clip.length);
        return s.ino;
      });
      assert.equal(await stat(), await stat());
    }));
  const stats = mediaBudgetStats();
  assert.equal(stats.spool.writtenBytes - start.spool.writtenBytes, clip.length);
  assert.equal(stats.spool.streamed - start.spool.streamed, 1);
  assert.equal(hits, 1);
});

test('download timeout releases an incomplete stream before the next slot is used', async t => {
  const url = await serve(t, (_req, res) => res.write(Buffer.alloc(1024)));
  await assert.rejects(withMediaBudget({ bytes: MEDIA_START_BYTES }, signal =>
    withMediaSpool({ signal, kind: 'video' }, createSink =>
      mediaDownload(signal, (s, reserve) => fetcher(url)(s, reserve, createSink), 250))),
  { name: 'TimeoutError' });
  assert.equal(mediaBudgetStats().spool.active, 0);
});
