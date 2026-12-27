import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setImmediate as nextTick } from 'node:timers/promises';
import { closeServer, rmDirBestEffort } from './helpers/cleanup.mjs';

const root = mkdtempSync(join(tmpdir(), 'media-queue-'));
process.env.QQ_AGENT_DATA_DIR = root;
after(() => rmDirBestEffort(root));
const { DEFAULT_CONFIG, setRuntimeConfig } = await import('../src/core/config.js');
const { ChatStore } = await import('../src/core/store.js');
const { markRecalled } = await import('../src/console/recall-sync.js');
const { withMediaBudget, mediaBudgetStats } = await import('../src/core/media-budget.js');
const { buildMultimodalInitialContent, visualCacheStats, clearVisualMediaCache } =
  await import('../src/llm/gemini-media-inline.js');
const { absorbMidRunInbox } = await import('../src/llm/midrun-inbox.js');
const { buildToolDefs } = await import('../src/tools/tools.js');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64');

function idle() {
  const { active, queued, reservedBytes } = mediaBudgetStats();
  assert.deepEqual({ active, queued, reservedBytes }, { active: 0, queued: 0, reservedBytes: 0 });
}

async function fixture(t, serve) {
  idle();
  clearVisualMediaCache();
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.api.vision = true;
  cfg.security.allowPrivateImageHosts = true;
  Object.assign(cfg.messageTypes, { images: true, videoFrames: true });
  setRuntimeConfig(cfg);
  const store = new ChatStore(0, { dataDir: mkdtempSync(join(root, 'db-')) });
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(req.url);
    if (serve) return serve(req, res);
    res.writeHead(200, { 'content-type': 'image/png' }).end(png);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await closeServer(server);
    store.close();
    clearVisualMediaCache();
    idle();
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  const chatKey = 'group:17';
  const ctx = {
    chatKey, store, cfg, kind: 'group', chatId: '17', onebot: {}, baseText: 'test',
    canSeeImages: true, signal: new AbortController().signal, mediaSources: new Set()
  };
  const image = { kind: 'image', file: 'still.png', url: base + '/still', fromFile: true };
  const video = { kind: 'video', file: 'clip.mp4', url: base + '/clip', fromFile: true };
  function add(mid, fields = {}, key = chatKey) {
    store.appendIncoming(key, { mid, senderId: '42', text: '[图片]', media: [image], ...fields });
    return store.findByMid(key, mid);
  }
  const recall = (mid, key = chatKey) => markRecalled(store, key, mid);
  return { ctx, add, recall, image, video, hits };
}

// Hold only a byte reservation. Start each reader outside the holder's async context.
async function whileFull(action) {
  const { limits } = mediaBudgetStats();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const holder = withMediaBudget({ bytes: limits.bytes }, () => gate);
  try {
    await nextTick();
    assert.equal(mediaBudgetStats().reservedBytes, limits.bytes);
    await action();
    assert.equal(mediaBudgetStats().active, 1);
    assert.equal(mediaBudgetStats().queued, 0);
  } finally {
    release();
    await holder;
  }
}

async function queued(n) {
  const deadline = performance.now() + 2000;
  while (mediaBudgetStats().queued !== n && performance.now() < deadline) await nextTick();
  assert.equal(mediaBudgetStats().queued, n);
}

test('recall drops both queued visuals synchronously, only for the originating conversation', async t => {
  const { ctx, add, recall, image, video, hits } = await fixture(t);
  const entry = add(-7, { media: [image, video] });
  add(-7, {}, 'private:17');
  const initial = mediaBudgetStats().failures.recalled;
  await whileFull(async () => {
    const result = buildMultimodalInitialContent({ ...ctx, triggerEntries: [entry] });
    await queued(2);
    recall(-7, 'private:17');
    assert.equal(mediaBudgetStats().queued, 2);
    recall(-7);
    assert.equal(mediaBudgetStats().queued, 0);
    await assert.rejects(result, { code: 'DELIVERY_CANCELLED', invalidIds: [entry.id] });
  });
  assert.equal(mediaBudgetStats().failures.recalled, initial + 2);
  assert.equal(ctx.signal.aborted, false);
  assert.equal(visualCacheStats().entries, 0);
  assert.deepEqual(hits, []);
  assert.equal((await buildMultimodalInitialContent({ ...ctx, triggerEntries: [add(8)] })).attachedCount, 1);
  assert.deepEqual(hits, ['/still']);
});

test('queued follow-up aborts when the earlier image is recalled, never records it as a source', async t => {
  const { ctx, add, recall, hits } = await fixture(t);
  const source = add(1);
  ctx.store.markRead(ctx.chatKey, [source.id]);
  const question = add(2, { text: '刚才那张图上写的什么？', media: [] });
  await whileFull(async () => {
    const result = buildMultimodalInitialContent({ ...ctx, triggerEntries: [question] });
    await queued(1);
    recall(1);
    assert.equal(mediaBudgetStats().queued, 0);
    await assert.rejects(result, { code: 'DELIVERY_CANCELLED' });
  });
  assert.equal(ctx.mediaSources.size, 0);
  assert.deepEqual(hits, []);
});

test('midrun quoted source withdrawn in the queue leaves the new question pending', async t => {
  const { ctx, add, recall, hits } = await fixture(t);
  add(-7);
  const lease = ctx.store.claimUnread(ctx.chatKey);
  add(8, { text: 'look', media: [], reply: { messageId: '-7' } });
  await whileFull(async () => {
    const result = absorbMidRunInbox({ ...ctx, leaseId: lease.id, nextIncomingId: lease.nextIncomingId });
    await queued(1);
    recall(-7);
    assert.equal(mediaBudgetStats().queued, 0);
    assert.equal((await result).userMessage, null);
  });
  assert.equal(ctx.store.findByMid(ctx.chatKey, 8).state, 'pending');
  assert.equal(ctx.signal.aborted, false);
  assert.deepEqual(hits, []);
});

for (const name of ['get_message_images', 'read_file', 'read_forward']) {
  test(name + ' cancels before opening HTTP for a queued archived attachment', async t => {
    const { ctx, add, recall, hits } = await fixture(t);
    add(-7, { text: name === 'read_forward' ? '[合并转发 共1条]' : '[文件still.png]' });
    const tool = buildToolDefs({ kind: ctx.kind, chatId: ctx.chatId, cfg: ctx.cfg }).find(d => d.name === name);
    await whileFull(async () => {
      const result = tool.execute(ctx, { messageId: '#-7' });
      await queued(1);
      recall(-7);
      assert.equal(mediaBudgetStats().queued, 0);
      const value = await result;
      assert.equal(value.isError, true);
      assert.equal(value.reportIncident, false);
    });
    assert.equal(ctx.mediaSources.size, 0);
    assert.deepEqual(hits, []);
  });
}

test('a damaged attachment does not hide its valid sibling or leak identifiers into telemetry', async t => {
  const { ctx, add, image, video, hits } = await fixture(t, (req, res) => {
    if (req.url.startsWith('/clip')) return res.end('bad container');
    res.end(png);
  });
  const entry = add(1, { media: [{ ...video, url: video.url + '?fixture=private-test-value' }, image] });
  const result = await buildMultimodalInitialContent({ ...ctx, triggerEntries: [entry] });
  assert.equal(hits.length, 2);
  assert.equal(result.attachedCount, 1);
  assert.equal(result.videoCount, 0);
  assert.equal(visualCacheStats().entries, 1);
  assert.doesNotMatch(JSON.stringify(mediaBudgetStats()), /private-test-value|group:17|clip\.mp4|127\.0\.0\.1|bad container/);
});

test('in-flight recall closes the socket and admits an unrelated queued chat', { timeout: 7000 }, async t => {
  const started = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const { ctx, add, recall, image, hits } = await fixture(t, (req, res) => {
    if (req.url === '/other') return res.end(png);
    res.writeHead(200, { 'content-type': 'image/png' });
    res.write(png.subarray(0, 8));
    res.once('close', () => closed.resolve());
    started.resolve();
  });
  const gate = Promise.withResolvers();
  const holder = withMediaBudget({ bytes: 1 }, () => gate.promise);
  try {
    const active = buildMultimodalInitialContent({ ...ctx, triggerEntries: [add(5)] });
    await started.promise;
    assert.equal(mediaBudgetStats().active, 2);
    const key = 'group:19';
    const item = { ...image, url: image.url.replace('/still', '/other') };
    const peer = add(5, { media: [item] }, key);
    const waiting = buildMultimodalInitialContent({ ...ctx, chatKey: key, triggerEntries: [peer] });
    await queued(1);
    recall(5);
    await assert.rejects(active, { code: 'DELIVERY_CANCELLED' });
    await closed.promise;
    assert.equal((await waiting).attachedCount, 1);
    assert.equal(ctx.signal.aborted, false);
    assert.deepEqual(hits, ['/still', '/other']);
    assert.equal(visualCacheStats().entries, 1);
  } finally {
    gate.resolve();
    await holder;
  }
});
