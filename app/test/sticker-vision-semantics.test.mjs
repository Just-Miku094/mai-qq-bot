import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-sticker-vision-'));
process.env.QQ_AGENT_DATA_DIR = dataDir;
process.on('exit', () => {
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* 退出时临时目录可能仍有打开的句柄 */ }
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

test('看图只给加载成功的素材附备注，失败表情不能改变截图语义', async () => {
  const tool = buildToolDefs().find((t) => t.name === 'get_message_images');
  const invalid = { kind: 'image', file: 'missing.png', isSticker: true, url: 'invalid-media' };
  const photo = { kind: 'image', file: 'shot.png', url: 'base64://' + TINY_PNG_B64 };
  const seen = [];
  const read = (media, extra = {}) => tool.execute({
    chatKey: 'group:1',
    store: { findByMid: () => ({ mid: '51', text: '帮我看一下截图', media }) },
    stickers: { find: async (key) => {
      seen.push(key);
      return key === invalid.file ? { localNote: '不可见的备注' } : null;
    } },
    ...extra
  }, { messageId: '51' });
  const mixed = await read([invalid, photo]);
  assert.equal(mixed.content.filter((p) => p.type === 'image_url').length, 1);
  assert.match(textOf(mixed), /图片内容.*第1项.*失败/);
  assert.doesNotMatch(textOf(mixed), /不可见的备注|的表情包\/动画表情/);
  assert.ok(!seen.includes(invalid.file));
  const pair = await read([photo, { ...photo, isSticker: true, file: invalid.file }]);
  assert.match(textOf(pair), /图片内容/);
  assert.doesNotMatch(textOf(pair), /不可见的备注/);
  const stale = await read([invalid], { onebot: { getMsg: async () => ({
    message: [{ type: 'image', data: { file: 'fresh.png', url: photo.url } }]
  }) } });
  assert.match(textOf(stale), /图片内容/);
  assert.doesNotMatch(textOf(stale), /不可见的备注/);
  const capped = await read([photo, photo, photo, photo, invalid]);
  assert.match(textOf(capped), /最多.*4/);
  assert.doesNotMatch(textOf(capped), /不可见的备注/);
  const failed = await read([invalid]);
  assert.equal(failed.isError, true);
  assert.match(textOf(failed), /未看到/);
  assert.doesNotMatch(textOf(failed), /invalid-media/);
  const empty = await read([]);
  assert.match(textOf(empty), /没有可查看的图片.*未看到/);
});
