import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-reactions-'));
process.env.QQ_AGENT_DATA_DIR = root;
after(() => fs.rmSync(root, { recursive: true, force: true }));
const { buildVoiceResonanceHint, prefersTextReply } = await import('../src/maibot/voice-resonance.js');
const { reactionText } = await import('../src/onebot/sticker-reactions.js');
const { buildStickerContext } = await import('../src/onebot/stickers.js');
const { visualSignature, visuallyClose, fingerprintImage, StickerVisualIndex } = await import('../src/onebot/sticker-similarity.js');

const now = 1797120000000;
const chatKey = 'private:7';
const entry = (text, props = {}) => ({ text, senderId: '7', ...props });
const voice = (text, opts = {}) => buildVoiceResonanceHint({
  now, chatKey, ttsEnabled: true, voiceCooldownMs: 90000, triggerEntries: [entry(text)], ...opts
});

test('日常语音邀请、中文跟进、哼歌都遵守实际冷却', () => {
  for (const text of ['来条语音吧', '想听你叫我一声', '别打字，语音回复我吧', '用日语说句晚安给我听', '可以念给我听吗']) {
    assert.match(voice(text, { lastVoiceAt: now - 90000 }), /优先用 send_voice/, text);
    assert.equal(voice(text, { lastVoiceAt: now - 89999 }), '', text);
  }
  assert.match(voice('刚才没听懂，用中文语音再说一遍', { lastVoiceAt: now - 96000 }), /一句中文/);
  assert.match(voice('给我哼两句'), /humming/);
  assert.equal(voice('这串代码什么意思', { lastVoiceAt: now - 120000 }), '');
});

test('明确拒绝、引用、排错和设置问题不触发语音邀请', () => {
  for (const text of ['不要再发语音，我回来了', '我不方便听，想你了', '语音回复功能失败了', '她说想听你的声音', '我用语音回复你', '群友发了条语音', '刚才我发语音没声音',
    '“发个语音”', '语音转文字怎么设置', '怎么用语音回复', '请帮我查一下代码报错', '刚才有人说“来条语音吧”']) {
    assert.equal(voice(text), '', text);
  }
});

test('短期文字偏好按人和会话生效，可提前解除，不从他人或未来借用', () => {
  const muted = entry('只用文字，我在开会', { ts: now - 1000, mentionsSelf: true });
  const prefs = (recentEntries, text = '回来啦', more = {}) => prefersTextReply({
    now, chatKey, triggerEntries: [entry(text, { mentionsSelf: true })], recentEntries, ...more
  });
  assert.ok(prefs([muted]));
  assert.ok(!prefs([muted], '想听你的声音'));
  assert.ok(!prefs([entry('能听语音了', { ts: now - 100 }), muted]));
  assert.ok(!prefs([{ ...muted, ts: now - 900000 }]));
  assert.ok(!prefs([{ ...muted, ts: now + 5 }]));
  assert.ok(!prefs([{ ...muted, chatKey: 'private:4' }]));
  assert.ok(!prefs([{ ...muted, self: true }]));
  assert.ok(prefs([muted], '早安', { chatKey: 'group:1' }));
  assert.ok(!prefs([{ ...muted, senderId: '3' }], '早安', { chatKey: 'group:1' }));
  assert.ok(!prefs([{ ...muted, reply: { senderId: '8' } }], '早安', { chatKey: 'group:1' }));
  assert.equal(voice('好久不见', { recentEntries: [muted] }), '');
});

test('熟悉的语音来回与重逢可在四分钟后轻提示，普通闲聊仍有十二分钟间隔', () => {
  const audio = { triggerEntries: [entry('今天的天气真好', { media: [{ kind: 'audio' }] })] };
  const at = { lastVoiceAt: now - 240000 };
  assert.equal(voice('好久不见', { lastVoiceAt: now - 239999 }), '');
  assert.match(voice('我到家啦', at), /send_voice/);
  assert.match(voice('', { ...at, ...audio }), /听清内容/);
  assert.equal(voice('今天好烦', at), '');
  assert.equal(voice('', { ...at, triggerEntries: [entry('看看', { media: [{ kind: 'audio' }, { kind: 'video' }] })] }), '');
  assert.equal(voice('', { ...at, ...audio, chatKey: 'group:1' }), '');
  assert.equal(voice('好久不见', { ...at, ttsEnabled: false }), '');
});

const library = [
  { id: 'a', localNote: '坏笑', useCount: 88 },
  { id: 'b', localNote: '抱抱', useCount: 8 },
  { id: 'c', tags: ['安慰'], localNote: '摸头猫咪', lastContext: '私密内容' },
  { id: 'd', localNote: '小狗晚安', useCount: 1 },
  { id: 'e', localNote: '挥手', hidden: true },
  { id: 'f', localNote: '赞', usage: '鼓掌庆祝' },
  { id: 'g', localNote: '憋笑', tags: ['熊猫'] }
];
const context = (reaction, entries = library, max = 3) => buildStickerContext(entries, max, { reaction, now, rotationSeed: 'chat:1' });
const ids = text => [...text.matchAll(/stickerId：([a-z])/g)].map(x => x[1]);

test('先选合适的回应，再看使用量，支持备注、标签、用途且不泄露上次会话', () => {
  for (const [text, id] of [['今天考砸了', 'c'], ['我考过了', 'f'], ['晚安啦', 'd'], ['发个猫猫的表情包', 'c'], ['来个熊猫表情包', 'g']]) {
    const body = context(text);
    assert.equal(ids(body)[0], id, text);
    assert.equal(new Set(ids(body)).size, 3);
    assert.doesNotMatch(body, /私密内容|stickerId：e/);
    assert.equal(context(text), body);
  }
  assert.deepEqual(ids(context('想你了', library, 1)), ['c']);
  assert.equal(ids(context('好累', library.map(x => x.id === 'c' ? { ...x, lastUsedAt: now - 5 } : x)))[0], 'b');
  assert.equal(context('代码报错了好难过'), context(''));
  assert.equal(context('别发表情，晚安'), context(''));
  assert.equal(context('普通内容'), context(''));
});

test('生命周期续聊仅提供当轮相关的候选，不重复完整清单和旁人的话', async () => {
  const { buildUserPrompt } = await import('../src/llm/prompt.js');
  const ctx = {
    chatKey, kind: 'private', chatId: '7', selfId: '42', selfNickname: '小星', contextLimit: 0,
    memory: { formatForPrompt: () => '' }, store: { recent: () => [] }, lifecycleContinuation: true,
    triggerEntries: [entry('考砸了', { ts: now, id: 1 })], stickerEntries: library
  };
  const text = buildUserPrompt(ctx);
  assert.match(text, /【本轮表情候选】/);
  assert.equal(ids(text)[0], 'c');
  assert.ok(ids(text).length <= 2);
  assert.doesNotMatch(text, /【可用表情包】|stickerId：a/);
  const fresh = buildUserPrompt({ ...ctx, lifecycleContinuation: false });
  assert.equal(ids(fresh).filter(x => x === 'c').length, 1);
  assert.doesNotMatch(buildUserPrompt({ ...ctx, triggerEntries: [entry('语音回复功能失败了，怎么设置？')] }), /本轮表情候选/);
});

test('多人讨论仅取本轮明确对自己的话，多个对象不混用', () => {
  const directed = entry('考砸了', { mentionsSelf: true });
  const other = entry('笑死', { senderId: '8' });
  const read = (...triggerEntries) => reactionText({ chatKey: 'group:1', selfId: '9', triggerEntries });
  assert.equal(read(directed, other), '考砸了');
  assert.equal(read(directed, { ...other, mentionsSelf: true }), '');
  assert.equal(read({ ...other, reply: { senderId: '6' } }), '');
  assert.equal(read({ ...other, self: true }), '');
  assert.equal(read({ ...other, chatKey: 'group:3' }), '');
});

// 固定像素图案用于解码器和近似度回归，无真实群聊素材。
function pattern(change = '') {
  const rgb = Buffer.alloc(96 * 96 * 3, 230);
  for (let y = 0; y < 96; y++) for (let x = 0; x < 96; x++) {
    const i = (y * 96 + x) * 3;
    let value = Math.hypot(x - 48, y - 42) < 31 ? 70 : 230;
    if (y > 30 && y < 44 && ((x > 27 && x < 37) || (x > 59 && x < 69))) value = 200;
    if (change === 'caption' && y >= 78 && y < 89 && x > 20 && x < 74 && x % 5 < 3) value = 10;
    if (change === 'mark' && x < 7 && y < 6) value = 60;
    if (change === 'noise') value += i % 9 - 4;
    rgb.fill(value, i, i + 3);
    if (change === 'tone') rgb[i] = 20;
  }
  return rgb;
}

test('轻微噪声或角标保留同图判断；字幕变化、改色、空图不误拦', async () => {
  const sig = visualSignature(pattern());
  assert.ok(sig);
  for (const kind of ['noise', 'mark']) assert.ok(visuallyClose(sig, visualSignature(pattern(kind))), kind);
  for (const kind of ['caption', 'tone']) assert.ok(!visuallyClose(sig, visualSignature(pattern(kind))), kind);
  assert.equal(visualSignature(Buffer.alloc(96 * 96 * 3, 220)), null);
  assert.equal(await fingerprintImage(Buffer.from('GIF89a')), null);
  assert.equal(await fingerprintImage(Buffer.from('invalid')), null);
});

test('近似索引可跨重启，已删除、隐藏、换内容的旧条目不参与判断', () => {
  const e = { id: 'old', md5: 'abc' };
  new StickerVisualIndex(root).save(e, visualSignature(pattern()));
  const idx = new StickerVisualIndex(root);
  const sig = visualSignature(pattern('mark'));
  assert.ok(idx.matches(sig, [e]));
  assert.ok(!idx.matches(sig, []));
  assert.ok(!idx.matches(sig, [{ ...e, hidden: true }]));
  assert.ok(!idx.matches(sig, [{ ...e, md5: 'def' }]));
});

test('真实 FFmpeg 解码：PNG、压缩 JPEG 与微裁边仍能匹配', async (t) => {
  if (spawnSync('ffmpeg', ['-version'], { windowsHide: true }).status !== 0) {
    assert.equal(await fingerprintImage(Buffer.from('89504e470d0a1a0a', 'hex')), null);
    t.diagnostic('无 FFmpeg，验证缺失时降级为精确比对');
    return;
  }
  const encode = (codec, filter, kind) => {
    const run = spawnSync('ffmpeg', ['-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', '96x96',
      '-i', 'pipe:0', '-vf', filter, '-threads', '1', '-vcodec', codec, '-q:v', '6', '-f', 'image2pipe', 'pipe:1'],
    { input: pattern(kind), windowsHide: true });
    assert.equal(run.status, 0, String(run.stderr));
    return run.stdout;
  };
  const sig = await fingerprintImage(encode('png', 'null'));
  assert.ok(sig);
  assert.ok(visuallyClose(sig, await fingerprintImage(encode('mjpeg', 'scale=144:144'))));
  assert.ok(visuallyClose(sig, await fingerprintImage(encode('mjpeg', 'crop=92:92:2:2'))));
  assert.ok(!visuallyClose(sig, await fingerprintImage(encode('mjpeg', 'null', 'caption'))));
});
