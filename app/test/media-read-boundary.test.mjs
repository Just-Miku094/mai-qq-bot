import assert from 'node:assert/strict';
import { TINY_PNG64 } from './helpers/media-fixtures.mjs';
import { after, test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';

const root = mkdtempSync(join(tmpdir(), 'media-read-'));
process.env.QQ_AGENT_DATA_DIR = root;
after(() => rmSync(root, { recursive: true, force: true }));
const { DEFAULT_CONFIG, setRuntimeConfig } = await import('../src/core/config.js');
const { ChatStore } = await import('../src/core/store.js');
const { SessionRegistry } = await import('../src/core/sessions.js');
const { Orchestrator } = await import('../src/core/orchestrator.js');
const { markRecalled } = await import('../src/console/recall-sync.js');
const { buildMultimodalInitialContent, clearVisualMediaCache, downloadImageWithMeta,
  visualCacheStats, toVisionImage } = await import('../src/llm/gemini-media-inline.js');
const { extractMediaFromSegments, segmentsToText, OneBotClient } = await import('../src/onebot/onebot.js');
const { createMidRunGuard } = await import('../src/llm/midrun-inbox.js');
const { buildToolDefs } = await import('../src/tools/tools.js');
const { currentMessageAudioUrl, resolveFileSegmentUrl } = await import('../src/tools/audio-transcribe.js');
const key = 'group:1';
const png = Buffer.from(TINY_PNG64, 'base64');
const image = 'base64://' + png.toString('base64');

function setup(t, chatKey = key) {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.runtime = { ...cfg.runtime, paused: false, mode: 'active' };
  cfg.api = { ...cfg.api, vision: true, model: 'mock', baseUrl: 'http://localhost' };
  cfg.security = { ...cfg.security, allowPrivateImageHosts: true };
  cfg.allow.groups = ['1'];
  cfg.messageTypes = { ...cfg.messageTypes, images: true, videoFrames: true };
  cfg.conversation.mode = 'legacy';
  cfg.memory.consolidateEnabled = false;
  cfg.sticker.enabled = false;
  setRuntimeConfig(cfg);
  clearVisualMediaCache();
  const store = new ChatStore(0, { dataDir: mkdtempSync(join(root, 'db-')) });
  t.after(() => store.close());
  const [kind, chatId] = chatKey.split(':');
  const tool = name => buildToolDefs({ kind, chatId, cfg }).find(d => d.name === name);
  const onebot = { selfId: '88', selfNickname: 'bot', getGroupInfo: async () => ({ group_name: 'test' }) };
  return { cfg, store, chatKey, kind, chatId, onebot, tool, canSeeImages: true, baseText: 'test' };
}

function incoming(ctx, props = {}) {
  const { store, chatKey } = ctx;
  const record = { mid: -7, text: '[图片]', senderId: '42', mentionsSelf: true, ...props };
  store.appendIncoming(chatKey, record);
  return store.findByMid(chatKey, record.mid);
}

async function local(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return 'http://127.0.0.1:' + server.address().port;
}

test('文件段保留编号、名称、业务号，视频音轨与画面共享定位，MIME 可补无扩展名图片', async () => {
  const segs = [
    { type: 'file', data: { file_name: 'Walk.M4V', fileId: 'movie', bus_id: '9' } },
    { type: 'file', data: { name: 'photo', mime_type: 'image/png', file_id: 'img' } }
  ];
  const media = extractMediaFromSegments(segs);
  assert.deepEqual(media.map(x => [x.kind, x.fileId]), [['audio', 'movie'], ['video', 'movie'], ['image', 'img']]);
  assert.equal(media[1].busid, 9);
  assert.ok(media[2].fromFile);
  assert.match(await segmentsToText(segs), /Walk\.M4V/);
  assert.doesNotMatch(await segmentsToText([{ type: 'file', data: { file: 'http://localhost/hidden' } }]), /hidden/);
});

test('get_msg 传递取消信号，预取消不访问协议端', async t => {
  const client = new OneBotClient({});
  const ctrl = new AbortController();
  const call = t.mock.method(client, 'call', async () => ({}));
  await client.getMsg('-7', ctrl.signal);
  assert.equal(call.mock.calls[0].arguments[3], ctrl.signal);
  ctrl.abort();
  await assert.rejects(client.getMsg(-7, ctrl.signal), { name: 'AbortError' });
  assert.equal(call.mock.callCount(), 1);
});

for (const peer of [key, 'private:2']) {
  test(peer + ' 过期附件仅换链一次，首轮与按需读取都能看图，保持会话隔离', async t => {
    const ctx = setup(t, peer);
    const requests = [];
    const base = await local(t, (req, res) => {
      requests.push(req.url);
      if (req.url === '/expired') return res.writeHead(403).end();
      res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(png);
    });
    const media = [{ kind: 'image', fromFile: true, url: base + '/expired', file: 'a.png', fileId: 'id', busid: 3 }];
    const entry = incoming(ctx, { media, text: '[文件a.png]' });
    const calls = [];
    ctx.onebot.call = async (action, params) => {
      calls.push([action, params]);
      return { data: { url: base + '/new' } };
    };
    const first = await buildMultimodalInitialContent({ ...ctx, triggerEntries: [entry] });
    assert.equal(first.attachedCount, 1);
    assert.match(first.content[1].image_url.url, /^data:image\/png/);
    assert.deepEqual(requests, ['/expired', '/new']);
    assert.deepEqual(calls, peer === key
      ? [['get_group_file_url', { group_id: 1, file_id: 'id', busid: 3 }]]
      : [['get_private_file_url', { user_id: 2, file_id: 'id' }]]);
    const result = await ctx.tool('get_message_images').execute(ctx, { messageId: -7 });
    assert.equal(result.content[1].type, 'image_url');
    assert.equal(calls.length, 2);
    assert.equal(requests.filter(r => r === '/new').length, 1);
  });
}

test('消息文件缺 URL 仍可用旧档案里的视频编号定位音轨，停用视频时不取画面', async t => {
  const ctx = setup(t);
  const entry = incoming(ctx, { text: '[文件v.mp4]', media: extractMediaFromSegments([
    { type: 'file', data: { name: 'v.mp4', file_id: 'video', busid: 8 } }
  ]) });
  ctx.onebot.call = t.mock.fn(async () => ({ url: 'http://localhost/video' }));
  const source = await currentMessageAudioUrl(ctx, entry);
  assert.equal(source.fileSegId, 'video');
  assert.equal(source.busid, 8);
  ctx.cfg.messageTypes.videoFrames = false;
  setRuntimeConfig(ctx.cfg);
  assert.equal((await buildMultimodalInitialContent({ ...ctx, triggerEntries: [entry] })).attachedCount, 0);
  await ctx.tool('get_message_images').execute(ctx, { messageId: -7 });
  assert.equal(ctx.onebot.call.mock.callCount(), 0);
});

test('过期链接以外的错误不会另开下载，伪装成图片的网页不能进入缓存', async t => {
  const ctx = setup(t);
  const url = await local(t, (_, res) => res.writeHead(200, { 'content-type': 'image/png' }).end('<html>error</html>'));
  const entry = incoming(ctx, { media: [{ kind: 'image', fromFile: true, url, fileId: 'id' }] });
  ctx.onebot.call = t.mock.fn();
  const result = await buildMultimodalInitialContent({ ...ctx, triggerEntries: [entry] });
  assert.equal(result.attachedCount, 0);
  assert.equal(visualCacheStats().entries, 0);
  assert.equal(ctx.onebot.call.mock.callCount(), 0);
});

test('图片与动图取消后不降级、不缓存，文件解析预取消没有后续请求', async t => {
  const ctx = setup(t);
  const c = new AbortController();
  const pending = downloadImageWithMeta(image, c.signal);
  c.abort(new Error('stop'));
  await assert.rejects(pending, /stop/);
  assert.equal(visualCacheStats().entries, 0);
  await assert.rejects(toVisionImage(Buffer.from('GIF89a'), 'image/gif', c.signal), /stop/);
  ctx.onebot.call = t.mock.fn();
  await assert.rejects(resolveFileSegmentUrl(ctx, { fileSegId: 'id' }, { signal: c.signal }), /stop/);
  assert.equal(ctx.onebot.call.mock.callCount(), 0);
});

test('首轮取原图时撤回，中止下载，忽略迟到响应，不进入模型和发送', async t => {
  const ctx = setup(t);
  const { store, onebot } = ctx;
  incoming(ctx);
  let observed;
  onebot.getMsg = async (_, signal) => {
    observed = signal;
    markRecalled(store, key, -7);
    return { message: [{ type: 'image', data: { url: image } }] };
  };
  const send = t.mock.fn(async () => ({ sent: [], failed: [] }));
  const model = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected request'); });
  const runner = new Orchestrator({
    store, onebot, sessions: new SessionRegistry(), stickers: {}, sender: { sendTextBatch: send },
    memory: { formatForPrompt: () => '', formatHandoffForPrompt: () => '' }
  });
  try {
    assert.equal((await runner.wake(key)).status, 'aborted');
    assert.equal(observed?.aborted, true);
    assert.equal(store.findByMid(key, -7).state, 'acked');
    assert.deepEqual(store.findByMid(key, -7).media, []);
    assert.equal(visualCacheStats().entries, 0);
    assert.equal(send.mock.callCount() + model.mock.callCount(), 0);
  } finally { await runner.abortAll(); }
});

test('历史附件下载中，跨会话同号撤回不误停，本会话撤回会关闭 HTTP 连接', { timeout: 5000 }, async t => {
  const ctx = setup(t);
  const other = { ...ctx, chatKey: 'private:9' };
  incoming(other);
  let closed;
  const base = await local(t, (_, res) => {
    res.writeHead(200, { 'content-type': 'image/png' });
    res.write(png);
    closed = once(res, 'close');
    markRecalled(ctx.store, other.chatKey, -7);
    setImmediate(() => markRecalled(ctx.store, key, -7));
    const timer = setTimeout(() => res.end(), 900);
    res.once('close', () => clearTimeout(timer));
  });
  incoming(ctx, { media: [{ kind: 'image', url: base + '/file' }] });
  const result = await ctx.tool('get_message_images').execute(ctx, { messageId: '#-7' });
  assert.equal(result.isError, true);
  assert.equal(result.reportIncident, false);
  assert.ok(closed);
  await closed;
  assert.equal(visualCacheStats().entries, 0);
  assert.equal(ctx.store.findByMid(key, -7).eventKind, 'recalled');
});

test('撤回后禁止重新取图、语音、文件、合并转发或以图搜图', async t => {
  const ctx = setup(t);
  incoming(ctx);
  markRecalled(ctx.store, key, -7);
  ctx.onebot.getMsg = t.mock.fn(async () => ({}));
  ctx.onebot.call = t.mock.fn(async () => ({}));
  for (const name of ['get_message_images', 'get_message_audio', 'read_file', 'read_forward', 'reverse_image_search']) {
    const result = await ctx.tool(name).execute(ctx, { messageId: -7 });
    assert.equal(result.isError, true, name);
    assert.equal(result.reportIncident, false, name);
  }
  assert.equal(ctx.onebot.call.mock.callCount() + ctx.onebot.getMsg.mock.callCount(), 0);
});

test('补充的引用图被撤回，不提交草稿或补图，不影响原有任务', async t => {
  const ctx = setup(t);
  incoming(ctx, { text: 'hello' });
  const lease = ctx.store.claimUnread(key);
  incoming(ctx, { mid: 8, text: '看图', reply: { messageId: '-7' } });
  const messages = [];
  const controller = new AbortController();
  const guard = createMidRunGuard({ ...ctx, leaseId: lease.id, nextIncomingId: lease.nextIncomingId,
    signal: controller.signal, triggerEntries: lease.messages, session: { sent: [] }, ctx: {} });
  ctx.onebot.getMsg = async () => ({});
  const ref = ctx.store.findByMid(key, -7);
  ctx.store.updateByMid(key, -7, { text: '[图片]' });
  let cancelled = false;
  ctx.onebot.getMsg = async (_, signal) => {
    markRecalled(ctx.store, key, ref.mid);
    cancelled = signal?.aborted;
    return { message: [] };
  };
  await guard.flushBatch(false, messages);
  assert.equal(cancelled, true);
  assert.equal(controller.signal.aborted, false);
  assert.equal(guard.readyForRequest(), false);
  assert.deepEqual(messages, []);
  assert.equal(ctx.store.findByMid(key, 8).state, 'pending');
});
