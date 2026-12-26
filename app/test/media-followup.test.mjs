import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'visual-followup-'));
process.env.QQ_AGENT_DATA_DIR = root;
after(() => rmSync(root, { recursive: true, force: true }));
const { ChatStore } = await import('../src/core/store.js');
const { DEFAULT_CONFIG, setRuntimeConfig } = await import('../src/core/config.js');
const { createDeliveryGuard } = await import('../src/core/delivery-guard.js');
const { markRecalled } = await import('../src/console/recall-sync.js');
const { buildMultimodalInitialContent: build } = await import('../src/llm/gemini-media-inline.js');
const png = 'base64://iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';
const pic = { kind: 'image', fromFile: true, url: png, file: 'fixture.png' };
const bad = { kind: 'image', fromFile: true, url: 'base64://AQ==', file: 'bad.png' };
const ask = '刚才那张图上写了什么？';

function setup(t, { chatKey = 'group:1', source, input, between, age = 10000 } = {}) {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.api = { ...cfg.api, vision: true, model: 'mock' };
  cfg.messageTypes = { images: true, videoFrames: true };
  setRuntimeConfig(cfg);
  const store = new ChatStore(0, { dataDir: mkdtempSync(join(root, 'db-')) });
  t.after(() => store.close());
  const now = Date.now();
  const row = store.appendIncoming(chatKey, {
    senderId: '42', mid: -7, text: '[文件fixture.png]', media: [pic], ts: now - age, ...source
  }, { recordOnly: true });
  if (between) store.appendIncoming(chatKey, { mid: 8, ts: now - 3000, senderId: '7', text: '插话', ...between }, { recordOnly: true });
  const question = store.appendIncoming(chatKey, { senderId: '42', mid: 9, ts: now, text: ask, ...input });
  const opts = { store, cfg, chatKey, canSeeImages: true, baseText: 'test', triggerEntries: [question], mediaSources: new Set() };
  return { opts, row, question, store };
}

for (const chatKey of ['private:42', 'group:1']) {
  test(chatKey + ' 先发文件再问刚才那张图，取本人上一条并纳入撤回保护', async t => {
    const { opts, store } = setup(t, { chatKey });
    const result = await build(opts);
    assert.deepEqual(result.attachedMids, ['-7']);
    assert.match(result.content[0].text, /追问.*#-7/);
    assert.deepEqual([...opts.mediaSources], ['-7']);
    const guard = createDeliveryGuard({ store, chatKey, triggerEntries: [], mediaSources: opts.mediaSources });
    assert.equal(guard.current(), true);
    markRecalled(store, chatKey, -7);
    assert.equal(guard.current(), false);
    assert.equal((await build(opts)).attachedCount, 0);
  });
}

test('没有明确指向或有歧义时，不查协议也不沿用画面', async t => {
  for (const item of [
    { age: 91000 }, { age: -1000 }, { between: {} }, { between: { senderId: '42', text: '换个话题' } },
    { source: { senderId: '7' } }, { source: { eventKind: 'game-secret' } }, { source: { media: [pic, bad] } },
    { source: { media: [{ ...pic, isSticker: true }] } }, { source: { media: [{ ...pic, file: 'a.gif' }] } },
    { input: { text: '好看吗' } }, { input: { text: '这个呢' } }, { input: { text: '别看刚才那张图' } },
    { input: { text: '刚才那个视频呢？' } }, { input: { text: '那张图是别人的' } },
    { input: { text: '刚才那张图发给他看看' } }, { input: { text: '换个话题，别提刚才的图了' } },
    { input: { reply: { id: 88 } } }
  ]) {
    const { opts } = setup(t, item);
    const getMsg = t.mock.fn(async () => ({}));
    assert.equal((await build({ ...opts, onebot: { getMsg } })).attachedCount, 0, JSON.stringify(item));
    assert.equal(getMsg.mock.callCount(), 0);
  }
});

test('遵守视觉开关、黑名单、排除时段及不同的私聊身份', async t => {
  const { opts, row } = setup(t);
  for (const cfg of [{ api: { vision: false } }, { messageTypes: { images: false } },
    { blocklist: { '1': ['42'] } }, { store: { blacklistKeywords: ['fixture'] } }]) {
    assert.equal((await build({ ...opts, cfg })).attachedCount, 0);
  }
  assert.equal((await build({ ...opts, canSeeImages: false })).attachedCount, 0);
  assert.equal((await build(setup(t, { chatKey: 'private:7' }).opts)).attachedCount, 0);
  const path = join(root, 'history-exclusions.json');
  writeFileSync(path, JSON.stringify({ version: 1, intervals: [{ afterExclusiveMs: row.ts - 1, throughInclusiveMs: row.ts }] }));
  try { assert.equal((await build(opts)).attachedCount, 0); } finally { unlinkSync(path); }
});

test('追问视频仅在开启抽帧时取址，撤回中断取址且不污染原提问', async t => {
  const { opts, store } = setup(t, { source: { text: '[文件v.mp4]', media: [
    { kind: 'audio', fileId: 'v' }, { kind: 'video', fileId: 'v', fromFile: true, file: 'v.mp4' }
  ] }, input: { text: '刚刚那个视频里发生了什么？' } });
  let observed;
  opts.onebot = { call: t.mock.fn(async (_action, _params, _ms, signal) => {
    observed = signal;
    markRecalled(store, opts.chatKey, -7);
    return {};
  }) };
  opts.cfg.messageTypes.videoFrames = false;
  assert.equal((await build(opts)).attachedCount, 0);
  assert.equal(opts.onebot.call.mock.callCount(), 0);
  opts.cfg.messageTypes.videoFrames = true;
  await assert.rejects(build(opts), e => e.code === 'DELIVERY_CANCELLED' && e.invalidIds.length === 0);
  assert.equal(observed.aborted, true);
  assert.equal(store.findByMid(opts.chatKey, 9).state, 'pending');
});

test('首轮混合附件保留原序号，成功图顺序连续，无链接、文件名或错误泄露', async t => {
  const { opts } = setup(t, { input: { text: '[文件A.png][文件B.png][文件C.png]', media: [bad, pic, { ...bad, url: '' }] } });
  const { content, attachedCount } = await build(opts);
  assert.equal(attachedCount, 1);
  assert.match(content[0].text, /附图 1.*#9.*第2项/);
  assert.match(content[0].text, /第1项图片.*第3项图片.*未看到/);
  assert.doesNotMatch(content[0].text, /无需再调|base64|png|文件头|Error/);
});

test('追问未读到的附件时不猜内容，和正常文字保持区分', async t => {
  const { opts } = setup(t, { source: { media: [bad] } });
  const result = await build(opts);
  assert.equal(result.attachedCount, 0);
  assert.match(result.content, /#-7.*未看到.*不要猜/);
  assert.doesNotMatch(result.content, /base64|bad\.png|AQ==/);
  assert.equal((await build({ ...opts, triggerEntries: [] })).content, 'test');
});

test('纯文件占位查不回原件时给出缺失提示，关闭开关时不提示也不下载', async t => {
  const { opts } = setup(t, { input: { text: '[文件sample.MP4]', media: [] } });
  const call = t.mock.fn(async () => null);
  opts.onebot = { getMsg: call };
  assert.match((await build(opts)).content, /#9.*视频.*未看到/);
  opts.cfg.messageTypes.videoFrames = false;
  assert.equal((await build(opts)).content, 'test');
  assert.equal(call.mock.callCount(), 1);
});

test('群里问其他人、主动唤醒以及混合发言不自动补历史图', async t => {
  const { opts, question } = setup(t);
  assert.equal((await build({ ...opts, triggerEntries: [{ ...question, text: '@其他人 ' + ask }] })).attachedCount, 0);
  assert.equal((await build({ ...opts, allowFollowup: false })).attachedCount, 0);
  assert.equal((await build({ ...opts, triggerEntries: [question, { ...question, text: '嗯', senderId: '87' }] })).attachedCount, 0);
  assert.equal((await build({ ...opts, triggerEntries: [{ ...question, text: '@bot ' + ask, mentionsSelf: true }] })).attachedCount, 1);
});

test('只允许中间有一次给本人发的纯文字回复，不穿过机器人发给别人的话', async t => {
  for (const targetUserId of ['42', '79']) {
    const { opts, store } = setup(t);
    const { chatKey } = opts;
    store.appendSelf(chatKey, { text: '看到了', mid: 10, targetUserId });
    const next = store.appendIncoming(chatKey, { text: ask, senderId: '42', mid: 11 });
    // 单独建立连续的「图片 → 回复 → 追问」组合。
    store.appendIncoming(chatKey, { text: '[图片]', media: [pic], senderId: '42', mid: 12 }, { recordOnly: true });
    store.appendSelf(chatKey, { text: '看到了', mid: 13, targetUserId });
    const q = store.appendIncoming(chatKey, { text: ask, senderId: '42', mid: 14 });
    assert.equal((await build({ ...opts, triggerEntries: [next] })).attachedCount, 0);
    assert.equal((await build({ ...opts, triggerEntries: [q] })).attachedCount, targetUserId === '42' ? 1 : 0);
  }
});
