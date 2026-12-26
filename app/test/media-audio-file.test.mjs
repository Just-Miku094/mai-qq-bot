import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { after, test } from 'node:test';
import { closeServer, rmDirBestEffort } from './helpers/cleanup.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-audio-file-'));
process.env.QQ_AGENT_DATA_DIR = dir;
after(() => rmDirBestEffort(dir));
const { DEFAULT_CONFIG, setRuntimeConfig } = await import('../src/core/config.js');
const { currentMessageAudioUrl, transcribeMessageAudio, resetAsrQuota, consumeAsrQuota, audioBufferToPcm } =
  await import('../src/tools/audio-transcribe.js');
const { pcmToWav } = await import('../src/llm/asr-openai.js');
const ffmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const file = data => ({ type: 'file', data: { name: 'demo.mp4', ...data } });
const archive = { kind: 'audio', file: 'demo.mp4', fileId: 'one', busid: 6 };
const entry = { mid: -2, media: [archive] };
const msg = data => async () => ({ message: [file(data)] });

async function setup(t, status = 403, fresh = '/ok') {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.security.allowPrivateImageHosts = true;
  Object.assign(cfg.asr, { provider: 'openai', enabled: true, apiKey: 'fixture', model: 'test',
    baseUrl: 'http://127.0.0.1:1', maxPerHour: 1, maxPerHourPerChat: 1 });
  setRuntimeConfig(cfg);
  resetAsrQuota();
  t.after(resetAsrQuota);
  const hits = [], calls = [];
  const controller = new AbortController();
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    if (req.url === '/off') setRuntimeConfig({ ...cfg, asr: { ...cfg.asr, enabled: false } });
    if (req.url === '/expired') return res.writeHead(status).end();
    res.end(pcmToWav(Buffer.alloc(32000)));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => closeServer(server));
  const base = 'http://127.0.0.1:' + server.address().port;
  const provider = t.mock.method(globalThis, 'fetch', async () => Response.json({ text: 'sample' }));
  const ctx = { signal: controller.signal, chatKey: 'group:8', onebot: {
    getMsg: msg({ url: base + '/expired' }),
    call: async (action, args) => { calls.push([action, args]); return { url: base + fresh }; }
  } };
  const quotaLeft = () => consumeAsrQuota(Date.now(), cfg, ctx.chatKey).ok;
  return { ctx, calls, hits, provider, controller, base, cfg, quotaLeft };
}

test('文件音轨按编号或唯一文件名补齐旧定位，不借用同名不同编号的地址', async () => {
  const ctx = { onebot: { getMsg: msg({ fileId: 'one' }) } };
  assert.equal((await currentMessageAudioUrl(ctx, entry)).busid, 6);
  ctx.onebot.getMsg = msg({});
  const target = await currentMessageAudioUrl(ctx, entry);
  assert.equal(target.fileSegId, 'one');
  assert.equal(target.busid, 6);
  const both = { ...entry, media: [archive, { ...archive, fileId: 'other' }] };
  assert.ok(!(await currentMessageAudioUrl(ctx, both)).fileSegId);
  ctx.onebot.getMsg = msg({ fileId: 'other' });
  const different = await currentMessageAudioUrl(ctx, { ...entry, media: [{ ...archive, url: 'http://localhost/old' }] });
  assert.equal(different.url, '');
  assert.equal(different.busid, undefined);
});

test('群文件音轨直链过期仅换一次，使用原业务号，只扣一次额度', { skip: !ffmpeg }, async t => {
  const f = await setup(t);
  const res = await transcribeMessageAudio(f.ctx, entry);
  assert.equal(res.text, 'sample', res.error);
  assert.deepEqual(f.calls, [['get_group_file_url', { group_id: 8, file_id: 'one', busid: 6 }]]);
  assert.deepEqual(f.hits, ['/expired', '/ok']);
  assert.equal(f.provider.mock.callCount(), 1);
  assert.equal(f.quotaLeft(), false);
});

test('私聊文件换址不传群业务号，重复失效不重试并退回额度', async t => {
  const f = await setup(t, 410, '/expired');
  f.ctx.chatKey = 'private:9';
  assert.equal((await transcribeMessageAudio(f.ctx, entry)).ok, false);
  assert.deepEqual(f.calls, [['get_private_file_url', { user_id: 9, file_id: 'one' }]]);
  assert.deepEqual(f.hits, ['/expired']);
  assert.equal(f.quotaLeft(), true);
});

test('编号已换址后再过期不重查，服务错误也不换址', async t => {
  const f = await setup(t, 500, '/expired');
  await transcribeMessageAudio(f.ctx, entry);
  assert.equal(f.calls.length, 0);
  f.ctx.onebot.getMsg = msg({ file_id: 'one' });
  await transcribeMessageAudio(f.ctx, entry);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.hits, ['/expired', '/expired']);
  assert.equal(f.quotaLeft(), true);
});

test('撤回的语音不调用协议，不采纳迟到的协议端转写', async t => {
  const f = await setup(t);
  f.ctx.onebot.getMsg = t.mock.fn(async () => ({ message: [{ type: 'record', data: { file: 'a.amr' } }] }));
  assert.equal(await currentMessageAudioUrl(f.ctx, { ...entry, eventKind: 'recalled' }), null);
  assert.equal(f.ctx.onebot.getMsg.mock.callCount(), 0);
  f.ctx.onebot.call = async () => { f.controller.abort(new Error('cancelled')); return { text: 'late' }; };
  await assert.rejects(transcribeMessageAudio(f.ctx, entry), /cancelled/);
  assert.equal(f.quotaLeft(), true);
});

test('换址时取消，停止下载且退回额度', async t => {
  const f = await setup(t);
  f.ctx.onebot.call = async () => { f.controller.abort(new Error('stop')); return { url: f.base + '/ok' }; };
  await assert.rejects(transcribeMessageAudio(f.ctx, entry), /stop/);
  assert.deepEqual(f.hits, ['/expired']);
  assert.equal(f.quotaLeft(), true);
});

test('取文件中途关闭转写不请求供应商，后续也不再查文件', async t => {
  const f = await setup(t);
  f.ctx.onebot.getMsg = t.mock.fn(msg({ url: f.base + '/off' }));
  assert.equal((await transcribeMessageAudio(f.ctx, entry)).ok, false);
  assert.equal((await transcribeMessageAudio(f.ctx, entry)).ok, false);
  assert.equal(f.ctx.onebot.getMsg.mock.callCount(), 1);
  assert.equal(f.provider.mock.callCount(), 0);
  assert.equal(f.quotaLeft(), true);
});

test('取消后不再启动解码', async () => {
  await assert.rejects(audioBufferToPcm(Buffer.alloc(0), { signal: AbortSignal.abort(new Error('stop')) }), /stop/);
});

test('刷新只保留文件编号时从原消息补齐名称和业务号', async () => {
  const ctx = { onebot: { getMsg: msg({ name: '', fileId: 'one' }) } };
  const target = await currentMessageAudioUrl(ctx, entry);
  assert.equal(target.name, 'demo.mp4');
  assert.equal(target.busid, 6);
});

test('已向转写端提交则取消不退还额度，迟到结果也不再采用', { skip: !ffmpeg }, async t => {
  const f = await setup(t);
  f.ctx.onebot.getMsg = msg({ url: f.base + '/ok' });
  f.provider.mock.mockImplementation(async () => {
    f.controller.abort(new Error('stop'));
    return Response.json({ text: 'late' });
  });
  await assert.rejects(transcribeMessageAudio(f.ctx, entry), /stop/);
  assert.equal(f.provider.mock.callCount(), 1);
  assert.equal(f.quotaLeft(), false);
});
