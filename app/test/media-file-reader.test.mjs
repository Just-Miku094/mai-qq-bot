import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { after, test } from 'node:test';
import { closeServer, rmDirBestEffort } from './helpers/cleanup.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-file-vision-'));
process.env.QQ_AGENT_DATA_DIR = dir;
after(() => rmDirBestEffort(dir));
const { DEFAULT_CONFIG, setRuntimeConfig } = await import('../src/core/config.js');
const { classifyAndReadFileBuffer } = await import('../src/tools/file-reader.js');
const { buildToolDefs } = await import('../src/tools/tools.js');
const { resolveFfmpeg } = await import('../src/tools/image-downsample.js');
const ffmpeg = await resolveFfmpeg();
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64');

async function fixture(t, { kind = 'group', media = [], handle, settings = {} } = {}) {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.security.allowPrivateImageHosts = true;
  cfg.api.vision = true;
  Object.assign(cfg.messageTypes, { images: true, videoFrames: true }, settings);
  setRuntimeConfig(cfg);
  const calls = [];
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    if (handle) return handle(req, res);
    if (req.url === '/expired') return res.writeHead(403).end();
    res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(png);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => closeServer(server));
  const base = 'http://127.0.0.1:' + server.address().port;
  const controller = new AbortController();
  const ctx = {
    kind, chatId: '17', chatKey: kind + ':17', signal: controller.signal,
    store: { findByMid: () => ({ mid: -3, media, senderId: '4' }) },
    onebot: {
      call: async (action, params, _timeout, signal) => {
        calls.push({ action, params, signal });
        return { url: base + '/ok' };
      }
    }
  };
  const tool = buildToolDefs({ kind, chatId: '17', cfg }).find(d => d.name === 'read_file');
  return { ctx, calls, hits, base, controller, read: (args = { messageId: -3 }) => tool.execute(ctx, args) };
}

function checkVisual(result, kind, mime) {
  assert.ok(Array.isArray(result.content), String(result.content));
  const meta = JSON.parse(result.content[0].text);
  assert.equal(meta.kind, kind);
  assert.ok(result.content[1].image_url.url.startsWith('data:' + mime + ';base64,'));
  return meta;
}

test('私聊图片附件仅有编号，走私聊文件接口并按内容识图', async t => {
  const { read, calls } = await fixture(t, { kind: 'private', media: [{ kind: 'image', fileId: 'p', file: 'pic.png' }] });
  checkVisual(await read(), 'image', 'image/png');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].action, 'get_private_file_url');
  assert.deepEqual(calls[0].params, { user_id: 17, file_id: 'p' });
  assert.ok(calls[0].signal);
  assert.ok((await read({ fileId: 'group-only' })).isError);
  assert.equal(calls.length, 1);
});

test('过期图片直链只换一次，重复过期也不循环', async t => {
  const media = [];
  const { read, base, calls, hits, ctx } = await fixture(t, { media });
  media.push({ kind: 'image', fileId: 'a', url: base + '/expired', file: 'a.png' });
  checkVisual(await read(), 'image', 'image/png');
  assert.deepEqual(hits, ['/expired', '/ok']);
  assert.equal(calls.length, 1);
  let refresh = 0;
  ctx.onebot.call = async () => { refresh++; return { url: base + '/expired' }; };
  assert.ok((await read()).isError);
  assert.equal(refresh, 1);
  assert.equal(hits.length, 3);
});

test('取回的同名图片链接失效时仍能使用原档案中的文件号', async t => {
  const { read, base, calls, ctx } = await fixture(t, { media: [{ kind: 'image', fileId: 'a', file: 'a.png' }] });
  ctx.onebot.getMsg = async () => ({ message: [{ type: 'file', data: { name: 'a.png', url: base + '/expired' } }] });
  checkVisual(await read(), 'image', 'image/png');
  assert.equal(calls[0].params.file_id, 'a');
});

test('视频文件支持私聊消息号、群聊消息号和无名称的群文件号', { skip: !ffmpeg }, async t => {
  const video = path.join(dir, 'sample.mp4');
  const run = spawnSync(ffmpeg, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=96x64:r=8:d=2',
    '-an', '-c:v', 'mpeg4', '-threads', '1', video], { timeout: 15000 });
  assert.equal(run.status, 0, String(run.stderr));
  const bytes = fs.readFileSync(video);
  const handle = (_, res) => res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(bytes);
  for (const kind of ['group', 'private']) {
    const { read, calls } = await fixture(t, { kind, media: [{ kind: 'video', fileId: 'v', file: 'clip.MP4' }], handle });
    const meta = checkVisual(await read(), 'video', 'image/jpeg');
    assert.ok(meta.videoMeta.frames >= 4);
    assert.match(meta.text, /帧/);
    assert.equal(calls[0].action, kind === 'group' ? 'get_group_file_url' : 'get_private_file_url');
    if (kind === 'group') checkVisual(await read({ fileId: 'opaque-id' }), 'video', 'image/jpeg');
  }
});

test('图片与视频开关作用于文件，已知不允许的类型不下载', async t => {
  for (const [kind, file, settings] of [
    ['image', 'a.png', { images: false }],
    ['video', 'a.mp4', { images: false }],
    ['video', 'a.mp4', { videoFrames: false }]
  ]) {
    const { read, hits, calls } = await fixture(t, { settings, media: [{ kind, file, fileId: 'f' }] });
    assert.ok((await read()).isError);
    assert.deepEqual(hits, []);
    assert.deepEqual(calls, []);
  }
});

test('协议返回的 HTML 不能凭图片或视频后缀当画面交给模型', async () => {
  for (const [fileName, mime] of [['pic.jpg', 'image/jpeg'], ['video.mp4', 'video/mp4']]) {
    await assert.rejects(classifyAndReadFileBuffer(Buffer.from('<html>expired</html>'), { fileName, mime }), /文件内容/);
  }
});

test('查消息时已取消，不能再取文件链接、下载或读取旧存档', async t => {
  const { read, ctx, calls, hits, controller } = await fixture(t, { media: [{ kind: 'image', fileId: 'x', file: 'x.png' }] });
  let seen;
  ctx.onebot.getMsg = async (_, signal) => { seen = signal; controller.abort(); throw new Error('cancel'); };
  await assert.rejects(read(), { name: 'AbortError' });
  assert.ok(seen?.aborted);
  assert.deepEqual(calls, []);
  assert.deepEqual(hits, []);
});

test('明确拒绝以外的错误不换源，文本继续按原有入口读取', async t => {
  const media = [];
  const { read, hits, base, calls } = await fixture(t, {
    media,
    handle: (req, res) => req.url === '/fail' ? res.writeHead(500).end() : res.writeHead(200).end('note')
  });
  media.push({ kind: 'file', file: 'note.txt', url: base + '/fail', fileId: 'z' });
  assert.ok((await read()).isError);
  assert.equal(calls.length, 0);
  media[0].url = base + '/text';
  assert.match(String((await read()).content), /note/);
  assert.deepEqual(hits, ['/fail', '/text']);
});

test('群文件别名保留 busid，工具回执隐藏本地路径或下载参数', async t => {
  const { read, ctx, calls } = await fixture(t);
  ctx.onebot.getMsg = async () => ({
    message: [{ type: 'file', data: { file_name: 'folder/photo.png', id: 'image', bus_id: 7 } }]
  });
  const meta = checkVisual(await read(), 'image', 'image/png');
  assert.equal(meta.fileName, 'photo.png');
  assert.deepEqual(calls[0].params, { group_id: 17, file_id: 'image', busid: 7 });
});

test('档案已撤回时不会再请求协议端', async t => {
  const { read, ctx, calls, hits } = await fixture(t);
  ctx.store.findByMid = () => ({ mid: -3, eventKind: 'recalled' });
  ctx.onebot.getMsg = t.mock.fn();
  assert.ok((await read()).isError);
  assert.equal(ctx.onebot.getMsg.mock.callCount(), 0);
  assert.deepEqual(calls, []);
  assert.deepEqual(hits, []);
});

test('文件号没有后缀时也要在读取后尊重图片开关', async t => {
  const { read } = await fixture(t, { settings: { images: false } });
  const result = await read({ fileId: 'opaque-file' });
  assert.ok(result.isError);
  assert.match(result.content, /图片输入已关闭/);
});
