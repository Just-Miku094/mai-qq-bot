import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-sticker-vision-'));
process.env.QQ_AGENT_DATA_DIR = dataDir;
process.on('exit', () => {
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
});

const { DEFAULT_CONFIG, updateConfig } = await import('../src/core/config.js');
const { isStickerImageData, segmentsToText, extractMediaFromSegments } = await import('../src/onebot/onebot.js');
const { buildToolDefs } = await import('../src/tools/tools-core.js');
const { buildSystemPrompt } = await import('../src/llm/prompt.js');

const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const TINY_GIF_B64 = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

const textOf = (res) => (Array.isArray(res?.content)
  ? res.content.filter((p) => p?.type === 'text').map((p) => p.text).join('\n')
  : String(res?.content ?? ''));

test('segmentsToText 与 extractMediaFromSegments：动画表情/sub_type=1 与普通图片严格区分', async () => {
  assert.equal(isStickerImageData({ summary: '[动画表情]' }), true);
  assert.equal(isStickerImageData({ sub_type: 1, summary: '' }), true);
  assert.equal(isStickerImageData({ subType: '1', summary: '' }), true);
  assert.equal(isStickerImageData({ sub_type: 0, summary: '' }), false);
  assert.equal(isStickerImageData({ summary: '[图片]' }), false);

  const stickerTxt = await segmentsToText([
    { type: 'image', data: { file: 'a.gif', summary: '[动画表情]' } }
  ]);
  assert.equal(stickerTxt, '[动画表情]');

  const subTypeTxt = await segmentsToText([
    { type: 'image', data: { file: 'b.jpg', sub_type: 1, summary: '' } }
  ]);
  assert.equal(subTypeTxt, '[动画表情]');

  const photoTxt = await segmentsToText([
    { type: 'image', data: { file: 'c.jpg', summary: '' } }
  ]);
  assert.equal(photoTxt, '[图片]');

  const media = extractMediaFromSegments([
    { type: 'image', data: { file: 's.gif', url: 'https://x/s.gif', summary: '[动画表情]' } },
    { type: 'image', data: { file: 'p.jpg', url: 'https://x/p.jpg', summary: '' } }
  ]);
  assert.equal(media[0].isSticker, true);
  assert.equal('isSticker' in media[1], false, '普通图片不应附带 isSticker 属性');
});

test('get_message_images：动画表情/GIF 返回情绪引导与反解说护栏，普通静图保留正常看图语义', async () => {
  const tool = buildToolDefs().find((t) => t.name === 'get_message_images');
  const mkCtx = (entry) => ({
    chatKey: 'group:1',
    store: { findByMid: () => entry, updateByMid: () => {} },
    stickers: { find: async () => null }
  });

  // 1) 静态动画表情（PNG + text:[动画表情] / summary:[动画表情]）
  const staticStickerRes = await tool.execute(mkCtx({
    mid: '101', ts: 1, senderId: '2', senderName: '群友', self: false, eventKind: 'message',
    text: '[动画表情]',
    media: [{ kind: 'image', file: 's.png', summary: '[动画表情]', isSticker: true, url: `base64://${TINY_PNG_B64}` }]
  }), { messageId: '101' });
  const staticStickerText = textOf(staticStickerRes);
  assert.match(staticStickerText, /的表情包\/动画表情/);
  assert.match(staticStickerText, /不要专门引用纯表情包消息去评图/);
  assert.doesNotMatch(staticStickerText, /2×2 四宫格/);

  // 2) GIF 动画表情
  const gifStickerRes = await tool.execute(mkCtx({
    mid: '102', ts: 2, senderId: '2', senderName: '群友', self: false, eventKind: 'message',
    text: '[动画表情]',
    media: [{ kind: 'image', file: 's.gif', summary: '', url: `base64://${TINY_GIF_B64}` }]
  }), { messageId: '102' });
  const gifStickerText = textOf(gifStickerRes);
  assert.match(gifStickerText, /的表情包\/动画表情/);
  assert.match(gifStickerText, /2×2/);
  assert.match(gifStickerText, /不是让你当看图解说员/);

  // 3) 普通静态图片（作品/截图/照片）
  const photoRes = await tool.execute(mkCtx({
    mid: '103', ts: 3, senderId: '2', senderName: '群友', self: false, eventKind: 'message',
    text: '[图片]',
    media: [{ kind: 'image', file: 'p.png', summary: '', url: `base64://${TINY_PNG_B64}` }]
  }), { messageId: '103' });
  const photoText = textOf(photoRes);
  assert.match(photoText, /的图片内容/);
  assert.match(photoText, /分享日常照片\/作品\/截图或正经求助看图/);
});

test('buildSystemPrompt：card 模式下包含动画表情反解说与免引用规则', () => {
  updateConfig({
    api: { vision: true },
    messageTypes: { images: true, stickers: true, videoFrames: true }
  });
  const prompt = buildSystemPrompt({
    persona: { ...DEFAULT_CONFIG.persona, behaviorProfile: 'card', roleText: '你是02。' }
  });
  assert.match(prompt, /【看图先读情绪，别描述画面】/);
  assert.match(prompt, /不是请你当解说员/);
  assert.match(prompt, /严禁为了“证明看懂了图”而专门引用纯表情包去解说画面/);
});
