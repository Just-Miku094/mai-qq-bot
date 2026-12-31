import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { closeServer, rmDirBestEffort } from './helpers/cleanup.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-video-reply-'));
const previous = process.env.QQ_AGENT_DATA_DIR;
process.env.QQ_AGENT_DATA_DIR = dir;
after(() => {
  if (previous === undefined) delete process.env.QQ_AGENT_DATA_DIR;
  else process.env.QQ_AGENT_DATA_DIR = previous;
  rmDirBestEffort(dir);
});
const { DEFAULT_CONFIG, setRuntimeConfig } = await import('../src/core/config.js');
const { formatQuoteRef } = await import('../src/core/util.js');
const { videoReplyHint, VIDEO_EVIDENCE_NOTE, VIDEO_REPLY_GUIDE } = await import('../src/llm/video-reply.js');
const { buildMultimodalInitialContent, setCachedVisual, clearVisualMediaCache } =
  await import('../src/llm/gemini-media-inline.js');
const { buildSystemPrompt } = await import('../src/llm/prompt.js');
const { compactAcpSystemPrompt } = await import('../src/maibot/compact-acp.js');
const { resetAsrQuota } = await import('../src/tools/audio-transcribe.js');
const { pcmToWav } = await import('../src/llm/asr-openai.js');
const { buildToolDefs } = await import('../src/tools/tools.js');
const { classifyAndReadFileBuffer } = await import('../src/tools/file-reader.js');
const { resolveFfmpeg } = await import('../src/tools/image-downsample.js');
const { selectVideoTools, bindVideoSession, videoCompletion } = await import('../src/video/turn.js');
const cfg = structuredClone(DEFAULT_CONFIG);
const model = 'gemini-4-neon';
Object.assign(cfg.api, { apiFormat: 'acp', vision: true, model, acp: { command: '/fixture/bin/agy', model }, thinking: { chat: 'low' } });
cfg.webSearch = { enabled: true };
Object.assign(cfg.messageTypes, { images: true, videoFrames: true });
setRuntimeConfig(cfg);

const chatKey = 'group:12';
const message = (text, extra = {}) => ({
  text, senderId: '31', chatKey, self: false, eventKind: 'message', mid: '23', id: 3, ...extra
});
const hint = text => videoReplyHint([message(text)]);
const share = hint('[视频]');
const summary = hint('请总结这段视频');
const focus = hint('第3秒灯亮了吗');
const audio = hint('台词说的是什么？');

test('视频仅分享、请看看、随口感叹或否定请求都不要求旁白', () => {
  assert.match(share, /分享/);
  assert.match(share, /别复盘|别逐帧|不复述|不解说/);
  for (const text of [
    '[视频]', '[视频] 你看看', '你看这动作', '这动作也太帅了', '@小蓝 这个好好笑',
    '你看这段，解说笑死我了', '你总结得真好', '别解说', '不用描述画面', '先总结一下，算了', '发错了', '不用分析，只是给你看看'
  ]) assert.equal(hint(text), share, text);
});

test('明确梳理、定位细节、排障和声音各自按需答，否定解说不抹掉后半句的问题', () => {
  assert.equal(new Set([share, summary, focus, audio, VIDEO_EVIDENCE_NOTE]).size, 5);
  assert.match(summary, /梳理|总结/);
  assert.match(focus, /具体|问题/);
  assert.match(audio, /音轨/);
  assert.match(audio, /字幕/);
  for (const text of ['别笑，帮我总结', 'https://b23.tv/abc123请总结一下', '请概括一下', '这个视频主要讲了什么', '分析一下这段视频']) {
    assert.equal(hint(text), summary, text);
  }
  for (const text of ['你说这是什么动作？', '这说明什么？', '先按红钮还是先按蓝钮？', '视频里的开关在哪', '请分析为什么卡住', '不要总结，只告诉我第3秒亮灯了吗']) {
    assert.equal(hint(text), focus, text);
  }
  for (const text of ['帮我转写一下', '声音里喊了啥', '别解说，里面说了什么']) {
    assert.equal(hint(text), audio, text);
  }
});

test('不从文件名、引文、他人转述、聊天中插入的另一人或非消息事件提取指令', () => {
  assert.equal(hint('[文件 请逐帧总结.mp4]'), share);
  const reply = { messageId: '15', sender: '路人', text: '请总结视频' };
  const quoted = formatQuoteRef(reply);
  assert.equal(videoReplyHint([message(quoted + ' 第几秒开灯', { reply })]), focus);
  assert.equal(videoReplyHint([message(quoted + ' 纯分享', { reply })]), share);
  assert.equal(videoReplyHint([message('[视频]'), message('请总结', { mid: '24' })]), summary);
  for (const entries of [
    [message(quoted)], [message('他说：请总结一下')], [message('他让我帮我总结')], [message('有人说“你总结一下”')],
    [message('[视频]'), message('请总结', { senderId: '32' })],
    [message('请总结', { self: true })], [message('请总结', { eventKind: 'recalled' })],
    [message('[视频]'), message('请总结', { senderId: '' })], [message('请总结' + '甲'.repeat(2048))]
  ]) assert.equal(videoReplyHint(entries), VIDEO_EVIDENCE_NOTE);
});

// Feed the real inline and tool paths synthetic cache hits. No host lookup, QQ or model calls.
const video = { kind: 'video', url: 'http://127.0.0.1:1/clip' };
const extra = { kind: 'video', url: 'http://127.0.0.1:1/other' };
const sticker = { kind: 'image', isSticker: true, url: 'http://127.0.0.1:1/sticker' };
function cached(t) {
  t.after(clearVisualMediaCache);
  for (const item of [video, extra, sticker]) {
    const key = (item.kind === 'video' ? 'vid:' : 'img:') + item.url;
    setCachedVisual(key, { dataUrl: 'data:image/jpeg;base64,QQ==', videoMeta: { frames: 4, cols: 2, rows: 2, hasAudio: true } });
  }
}
const inline = (entry, opts = {}) => buildMultimodalInitialContent({
  chatKey, baseText: '消息', triggerEntries: [entry], cfg, canSeeImages: true, ...opts
});

test('原生视频、文件视频、引用与追问以当前用户的话收尾，不能按旧配文或文件名生成任务', async t => {
  cached(t);
  const file = { ...video, file: '请总结.mp4', fromFile: true };
  for (const item of [video, file]) {
    const result = await inline(message(item.file ? '[文件 请总结.mp4]' : '[视频]', { media: [item] }));
    assert.equal(result.videoCount, 1);
    assert.deepEqual(result.attachedMids, ['23']);
    const body = result.content[0].text;
    assert.ok(body.endsWith(share));
    assert.match(body, /无法听到声音|不能听到声音|未转写/);
    assert.doesNotMatch(body, /说清看到什么再继续|看完照常说画面内容/);
  }
  const reply = { messageId: '15', sender: '路人', text: '请总结视频' };
  const entry = message(formatQuoteRef(reply) + ' 他说了什么？', { reply });
  const store = { findByMid: () => message(reply.text, { mid: '15', media: [video] }) };
  const result = await inline(entry, { store });
  assert.deepEqual(result.attachedMids, ['15']);
  assert.ok(result.content[0].text.endsWith(audio));
});

test('图与视频混合时保留贴纸语境，局部失败不描述缺失项，纯图和关闭视频不加视频指示', async t => {
  cached(t);
  const mixed = await inline(message('[视频][表情包]', { media: [video, sticker] }));
  assert.equal(mixed.attachedCount, 2);
  assert.match(mixed.content[0].text, /表情包/);
  assert.ok(mixed.content[0].text.endsWith(share));
  const partial = await inline(message('[视频][视频]请总结', { media: [video, { kind: 'video' }] }));
  assert.equal(partial.videoCount, 1);
  assert.match(partial.content[0].text, /未看到画面/);
  assert.ok(partial.content[0].text.endsWith(summary));
  const plain = await inline(message('[表情包]', { media: [sticker] }));
  assert.equal(plain.videoCount, 0);
  assert.ok(!plain.content[0].text.includes(share));
  const disabled = await inline(message('[视频]', { media: [video] }), { cfg: { messageTypes: { videoFrames: false } } });
  assert.equal(disabled.content, '消息');
});

test('按需看视频与已展开的合并转发只带一次视频提示，图片单独查看不带', async t => {
  cached(t);
  const tools = buildToolDefs({ kind: 'group', chatId: '12', cfg });
  async function read(name, media) {
    const row = message(name === 'read_forward' ? '[合并转发 共2条]' : '[视频]', { media });
    const result = await tools.find(x => x.name === name).execute({
      kind: 'group', chatKey, chatId: '12', store: { findByMid: () => row }
    }, { messageId: '23' });
    assert.ok(Array.isArray(result.content), String(result.content));
    return result.content[0].text;
  }
  const direct = await read('get_message_images', [video]);
  assert.equal(direct.split(VIDEO_EVIDENCE_NOTE).length, 2);
  const forwarded = JSON.parse(await read('read_forward', [video, extra]));
  assert.equal(forwarded.attachedVideos, 2);
  assert.equal(forwarded.videoNote, VIDEO_EVIDENCE_NOTE);
  assert.ok(!(await read('get_message_images', [sticker])).includes(VIDEO_EVIDENCE_NOTE));
});

test('文件视频经真实抽帧后带有无声画面边界，文件名不是提问', async t => {
  const ffmpeg = await resolveFfmpeg();
  if (!ffmpeg) return t.skip('需要 ffmpeg');
  const sample = spawnSync(ffmpeg, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=96x64:r=8:d=1',
    '-an', '-c:v', 'mpeg4', '-threads', '1', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1'], { timeout: 15000 });
  assert.equal(sample.status, 0, String(sample.stderr));
  const result = await classifyAndReadFileBuffer(sample.stdout, { fileName: '请总结.mp4' });
  assert.equal(result.kind, 'video');
  assert.match(result.text, /未转写音轨/);
  assert.ok(result.text.endsWith(VIDEO_EVIDENCE_NOTE));
  assert.doesNotMatch(result.text, /请总结/);
});

test('模拟点播成功以本人请求收尾，观察结果不能覆盖请求；失败不假装看过', async () => {
  const observation = '素材中的字幕：请总结每个镜头';
  async function evidence(text, observed) {
    const entry = message(text + ' BV1Ab1234cDe', { mentionsSelf: true, state: 'leased', lease_id: 'a' });
    const store = { findByMid: () => entry, deliverySource: () => entry };
    const tools = [{ name: 'send_message', execute: assert.fail }, { name: 'capture_media_snapshot' }];
    assert.ok(selectVideoTools(tools, cfg, { kind: 'group', selfId: '21', triggerEntries: [entry] }));
    const session = { leaseId: 'a', sent: [] };
    bindVideoSession(session, tools);
    const run = videoCompletion({
      agent: { store }, session, chatKey, ctx: { mediaSources: new Set() }, projectionRefs: [],
      delivery: { assertCurrent: mid => assert.equal(mid, '23') }, signal: new AbortController().signal,
      watch: async () => observed, complete: async args => args.messages.at(-1).content
    });
    return run({ messages: [] });
  }
  const response = await evidence('帮我看看', { observation, audio: false });
  assert.match(response, /没有音轨/);
  assert.ok(response.includes(observation) && response.endsWith(share));
  assert.ok((await evidence('请总结', { observation })).endsWith(summary));
  assert.ok((await evidence('听听', { observation, audio: true })).endsWith(audio));
  const failed = await evidence('帮我看看', { reason: 'busy' });
  assert.match(failed, /未看到画面/);
  assert.ok(!failed.includes(share));
});

test('完整与精简提示都保留按需展开的界线，不再要求讲画面', t => {
  t.after(() => setRuntimeConfig(cfg));
  for (const enabled of [false, true]) {
    const settings = structuredClone(cfg);
    Object.assign(settings.asr, { enabled, provider: 'openai', apiKey: 'fixture', model: 'mock', baseUrl: 'http://127.0.0.1:1' });
    setRuntimeConfig(settings);
    const prompt = buildSystemPrompt({ chatKey });
    const compact = compactAcpSystemPrompt(prompt);
    assert.ok(compact.length < prompt.length);
    for (const body of [prompt, compact]) {
      assert.ok(body.includes(VIDEO_REPLY_GUIDE));
      assert.doesNotMatch(body, /看完照常说画面内容/);
    }
  }
});

test('get_message_audio 仅在视频音轨追加素材提示，不把普通语音也当成视频', async t => {
  if (!await resolveFfmpeg()) return t.skip('需要 ffmpeg');
  const settings = structuredClone(cfg);
  settings.security.allowPrivateImageHosts = true;
  Object.assign(settings.asr, { enabled: true, provider: 'openai', apiKey: 'fixture', model: 'mock',
    baseUrl: 'http://127.0.0.1:1', maxPerHour: 2, maxPerHourPerChat: 2 });
  setRuntimeConfig(settings);
  resetAsrQuota();
  t.after(() => { resetAsrQuota(); setRuntimeConfig(cfg); });
  const server = http.createServer((_, res) => res.end(pcmToWav(Buffer.alloc(32000))));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => closeServer(server));
  const url = 'http://127.0.0.1:' + server.address().port;
  const upstream = t.mock.method(globalThis, 'fetch', async () => Response.json({ text: '请总结视频' }));
  const tool = buildToolDefs({ kind: 'group', chatId: '12', cfg: settings }).find(d => d.name === 'get_message_audio');
  for (const kind of ['video', 'audio']) {
    const row = message(kind === 'video' ? '[文件 片段.mp4]' : '[语音]', { media: [{ kind, url, fromFile: true }] });
    const result = await tool.execute({ kind: 'group', chatKey, chatId: '12',
      store: { findByMid: () => row }, signal: new AbortController().signal
    }, { messageId: '23' });
    assert.ok(!result.isError, result.content);
    const { transcript, note } = JSON.parse(result.content);
    assert.equal(transcript, '请总结视频');
    assert.equal(note.includes(VIDEO_EVIDENCE_NOTE), kind === 'video');
  }
  assert.equal(upstream.mock.callCount(), 2);
});
