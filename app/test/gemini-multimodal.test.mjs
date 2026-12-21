import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { after, test } from 'node:test';
import { closeServer } from './helpers/cleanup.mjs';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-gemini-mm-'));
process.env.QQ_AGENT_DATA_DIR = dataDir;
process.on('exit', () => { try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* noop */ } });

const { DEFAULT_CONFIG, updateConfig } = await import('../src/core/config.js');
const cfg = structuredClone(DEFAULT_CONFIG);
cfg.security = { ...cfg.security, allowPrivateImageHosts: true };
cfg.api = { ...cfg.api, vision: true };
updateConfig(cfg);

const { convertVideoToStoryboard, convertGifToStillStrip, resolveFfmpeg } = await import('../src/tools/image-downsample.js');
const {
  buildMultimodalInitialContent,
  clearVisualMediaCache,
  getCachedVisual,
  setCachedVisual,
  visualCacheStats
} = await import('../src/llm/gemini-media-inline.js');
const { classifyAndReadFileBuffer } = await import('../src/tools/file-reader.js');
const { extractMediaFromSegments } = await import('../src/onebot/onebot.js');
const { buildToolDefs } = await import('../src/tools/tools.js');
const { buildQzoneMultimodalUserContent, sanitizeQzoneMessagesForSession } = await import('../src/llm/qzone-vision.js');

const hasFfmpeg = (await resolveFfmpeg()) !== null;
const TINY_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64');

function buildMinimalPdfBuffer(textLine = 'Gemini PDF Test 42') {
  const safe = String(textLine).replace(/[()\\]/g, '');
  const stream = `BT\n/F1 18 Tf\n72 720 Td\n(${safe}) Tj\nET\n`;
  const objs = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `5 0 obj\n<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}endstream\nendobj\n`
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const o of objs) {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += o;
  }
  const xrefPos = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

function makeTestVideo(seconds = 3) {
  const file = path.join(dataDir, `clip-${seconds}.mp4`);
  const res = spawnSync('ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', `testsrc=size=320x240:rate=10`,
    '-t', String(seconds), '-c:v', 'mpeg4', '-y', file
  ], { encoding: 'utf8' });
  if (res.status !== 0) return null;
  return fs.readFileSync(file);
}

function makeGif(frames = 20) {
  const dur = Math.max(1, Math.ceil(frames / 10));
  const res = spawnSync('ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', `testsrc=duration=${dur}:size=128x128:rate=10`,
    '-frames:v', String(frames), '-f', 'gif', 'pipe:1'
  ]);
  return res.status === 0 && res.stdout?.length ? Buffer.from(res.stdout) : null;
}

const servers = [];
after(async () => {
  for (const s of servers) await closeServer(s);
});

test('convertVideoToStoryboard 输出自适应高清 JPEG 故事板与元数据', { skip: hasFfmpeg ? false : '缺少 ffmpeg' }, async () => {
  const video = makeTestVideo(3);
  assert.ok(video?.length);
  const res = await convertVideoToStoryboard(video);
  assert.ok(res?.buffer?.length > 2000);
  assert.equal(res.buffer[0], 0xff);
  assert.equal(res.buffer[1], 0xd8);
  assert.equal(res.meta.cols, 3);
  assert.equal(res.meta.rows, 2);
  assert.equal(res.meta.frames, 6);
  assert.ok(res.meta.durationSec >= 2.5);
  assert.equal(res.meta.hasAudio, false);
});

test('GIF 智能帧条：1 帧静图与 20 帧动图均正常产出高清 JPEG', { skip: hasFfmpeg ? false : '缺少 ffmpeg' }, async () => {
  const one = makeGif(1);
  const twenty = makeGif(20);
  assert.ok(one?.length && twenty?.length);
  const j1 = await convertGifToStillStrip(one);
  const j20 = await convertGifToStillStrip(twenty);
  assert.ok(j1?.length > 200 && j1[0] === 0xff && j1[1] === 0xd8);
  assert.ok(j20?.length > 1000 && j20[0] === 0xff && j20[1] === 0xd8);
});

test('视觉 LRU 缓存与 Round-0 首轮触发图/引用图自动内联', async () => {
  clearVisualMediaCache();
  setCachedVisual('k1', { dataUrl: `data:image/png;base64,${TINY_PNG.toString('base64')}`, isGif: false });
  assert.ok(getCachedVisual('k1')?.dataUrl);
  assert.equal(visualCacheStats().entries, 1);

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'image/png' });
    res.end(TINY_PNG);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  const port = server.address().port;

  const store = {
    findByMid: (_chatKey, mid) => (String(mid) === '901'
      ? { mid: 901, text: '[图片]', media: [{ kind: 'image', url: `http://127.0.0.1:${port}/quoted.png` }] }
      : null),
    updateByMid: () => {}
  };

  // 纯文本不变成数组
  const plain = await buildMultimodalInitialContent({
    baseText: '你好呀',
    triggerEntries: [{ mid: 902, text: '你好呀', media: [] }],
    chatKey: 'group:1',
    store,
    cfg,
    canSeeImages: true
  });
  assert.equal(plain.attachedCount, 0);
  assert.equal(typeof plain.content, 'string');

  // 触发图 + 被引用消息图自动内联
  const rich = await buildMultimodalInitialContent({
    baseText: '看这两张图',
    triggerEntries: [{
      mid: 903,
      text: '[引用#901·群友：[图片]]看看这个[图片]',
      media: [{ kind: 'image', url: `http://127.0.0.1:${port}/trig.png` }]
    }],
    chatKey: 'group:1',
    store,
    cfg,
    canSeeImages: true
  });
  assert.equal(rich.attachedCount, 2);
  assert.ok(Array.isArray(rich.content));
  assert.equal(rich.content.filter((p) => p.type === 'image_url').length, 2);
  assert.match(rich.content[0].text, /无需再调 get_message_images/);
  assert.match(rich.content[0].text, /拼凑全图做旁白解说/);
  assert.match(rich.content[0].text, /看图排障/);
  const stickerInline = await buildMultimodalInitialContent({
    baseText: '发个贴纸',
    triggerEntries: [{
      mid: 904,
      text: '[动画表情]',
      media: [{ kind: 'image', isSticker: true, summary: '[动画表情]', url: `http://127.0.0.1:${port}/trig.png` }]
    }],
    chatKey: 'private:1',
    store,
    cfg,
    canSeeImages: true
  });
  assert.equal(stickerInline.attachedCount, 1);
  assert.match(stickerInline.content[0].text, /消息 #904 表情包\/动画表情/);
  assert.match(stickerInline.content[0].text, /勿把贴纸五官特效直译成台词/);
});

test('extractMediaFromSegments 提取图片文件与 PDF/文本文件，classifyAndReadFileBuffer 与 read_file 正确读取', async () => {
  const segs = [
    { type: 'file', data: { name: 'report.pdf', url: 'https://example.com/report.pdf', file_id: 'f-pdf' } },
    { type: 'file', data: { name: 'shot.png', url: 'https://example.com/shot.png', file_id: 'f-img' } },
    { type: 'file', data: { name: 'app.py', url: 'https://example.com/app.py', file_id: 'f-py' } }
  ];
  const media = extractMediaFromSegments(segs);
  assert.deepEqual(media.map((m) => [m.kind, m.file, m.fileId]), [
    ['file', 'report.pdf', 'f-pdf'],
    ['image', 'shot.png', 'f-img'],
    ['file', 'app.py', 'f-py']
  ]);

  const pdfBuf = buildMinimalPdfBuffer('Gemini Native PDF Check');
  const parsedPdf = await classifyAndReadFileBuffer(pdfBuf, { fileName: 'report.pdf', visionEnabled: true });
  assert.equal(parsedPdf.kind, 'pdf');
  assert.match(parsedPdf.text, /Gemini Native PDF Check/);
  assert.ok(parsedPdf.dataUrls.length >= 1, 'pdftoppm 应渲染至少 1 页高清 JPEG');
  assert.match(parsedPdf.dataUrls[0], /^data:image\/jpeg;base64,/);

  const server = http.createServer((req, res) => {
    if (req.url === '/doc.pdf') {
      res.writeHead(200, { 'content-type': 'application/pdf' });
      res.end(pdfBuf);
    } else {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('print("hello gemini")');
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  const port = server.address().port;

  const tool = buildToolDefs({ kind: 'group', chatId: '1', cfg }).find((t) => t.name === 'read_file');
  assert.ok(tool);
  const ctx = {
    kind: 'group',
    chatKey: 'group:1',
    chatId: '1',
    signal: AbortSignal.timeout(30000),
    store: { findByMid: () => ({ mid: 55, media: [{ kind: 'file', file: 'note.py', url: `http://127.0.0.1:${port}/note.py` }] }) },
    onebot: {
      call: async (action) => (action === 'get_group_file_url' ? { url: `http://127.0.0.1:${port}/doc.pdf` } : {})
    }
  };
  const rPdf = await tool.execute(ctx, { fileId: 'f1' });
  assert.ok(Array.isArray(rPdf.content));
  assert.ok(rPdf.content.some((p) => p.type === 'image_url'));
  const rTxt = await tool.execute(ctx, { messageId: 55 });
  assert.match(String(rTxt.content), /hello gemini/);
});

test('send_message 支持 done: true 一步收尾（部分失败时不自动结束）', async () => {
  const sendTool = buildToolDefs({ kind: 'group', chatId: '1', cfg }).find((t) => t.name === 'send_message');
  assert.ok(sendTool);

  const sessionOk = { id: 's1', leaseId: 'l1', sent: [] };
  const ctxOk = {
    kind: 'group',
    chatKey: 'group:1',
    chatId: '1',
    behaviorProfile: 'card',
    session: sessionOk,
    emit: () => {},
    store: { recent: () => [], findByMid: () => null },
    sender: {
      sendTextBatch: async () => ({ sent: [{ text: '好呀', at: '12:00', messageId: 101 }], failed: [] })
    }
  };
  const okRes = await sendTool.execute(ctxOk, { messages: '好呀', done: true, clearHandoff: true });
  assert.equal(okRes.autoFinished, true);
  assert.equal(sessionOk.finishReason, '好呀');
  assert.equal(sessionOk.handoffDraft?.clearHandoff, true);

  const sessionFail = { id: 's2', leaseId: 'l2', sent: [] };
  const ctxFail = {
    ...ctxOk,
    session: sessionFail,
    sender: {
      sendTextBatch: async () => ({ sent: [{ text: '第一句', at: '12:00', messageId: 102 }], failed: [{ index: 1, text: '第二句', error: 'err' }] })
    }
  };
  const failRes = await sendTool.execute(ctxFail, { messages: ['第一句', '第二句'], done: true });
  assert.equal(failRes.partialFailure, true);
  assert.notEqual(failRes.autoFinished, true);
  assert.equal(sessionFail.finishReason, undefined);
});

test('Qzone 动态视觉内联与 session 审计脱敏', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'image/png' });
    res.end(TINY_PNG);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  const port = server.address().port;

  const mm = await buildQzoneMultimodalUserContent({
    userPrompt: '好友动态 JSON',
    feeds: [{ id: 'feed-1', data: { author: 'Alice' }, state: { post: { nickname: 'Alice', images: [`http://127.0.0.1:${port}/p1.png`] } } }],
    visionEnabled: true
  });
  assert.equal(mm.attachedCount, 1);
  assert.ok(Array.isArray(mm.content));
  const sanitized = sanitizeQzoneMessagesForSession([{ role: 'user', content: mm.content }]);
  const serialized = JSON.stringify(sanitized);
  assert.doesNotMatch(serialized, /data:image\/png;base64,/);
  assert.match(serialized, /omitted from session snapshot/);
});

test('Both Helium IDs expose vision in the built-in list and at runtime', async () => {
  const { builtinVisionResults } = await import('../src/llm/model-vision-docs.js');
  const { modelImageVerdict } = await import('../src/llm/vision-scan.js');
  const models = ['gemini-helium', 'gemini-4-helium'];
  const results = builtinVisionResults([{ id: 'test-acp', models }]);
  for (const id of models) {
    assert.equal(results['test-acp|||' + id].verdict, 'vision');
    assert.equal(modelImageVerdict('test-acp', id), 'vision');
  }
});
