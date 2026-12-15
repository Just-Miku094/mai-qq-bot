import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'visual-turn-'));
process.env.QQ_AGENT_DATA_DIR = root;
const { ChatStore } = await import('../src/core/store.js');
const { visualContinuityHint } = await import('../src/llm/visual-continuity.js');
const { buildMultimodalInitialContent } = await import('../src/llm/gemini-media-inline.js');
const { AcpSessionPool } = await import('../src/maibot/acp-session-pool.js');
const { buildAcpPromptBlocks } = await import('../src/maibot/acp-client.js');
after(() => fs.rmSync(root, { recursive: true, force: true }));

const now = Date.now();
const day = 86400000;
const png = 'base64://iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';
const photo = { kind: 'image', file: 'ab'.repeat(16) + '.png', url: png, summary: '[图片]' };
const current = { chatKey: 'group:12', mid: 80, senderId: '41', eventKind: 'message', ts: now, text: '[图片]', media: [{ ...photo, file: 'other.png' }] };

function scenario(context, chatKey = 'group:12') {
  const dataDir = fs.mkdtempSync(path.join(root, 'chat-'));
  const store = new ChatStore(0, { dataDir });
  context.after(() => store.close());
  const cfg = { api: { vision: true }, messageTypes: { images: true }, livingMemory: { enabled: true, mode: 'active', groups: ['12', '13'] } };
  const incoming = (ts, text, extra = {}) => store.appendIncoming(chatKey, { ts, text, senderId: '41', ...extra }, { recordOnly: true });
  const self = (ts, text, extra = {}) => store.appendSelf(chatKey, { ts, text, ...extra });
  const seed = (ts = now - day, tag = 'RK') => {
    const image = incoming(ts, '[图片]', { media: [photo], mid: ts });
    self(ts + 10000, '这个配色很亮眼');
    self(ts + 12000, '袖子上的' + tag + '是啥呀');
    incoming(ts + 26000, '[引用#30·我：袖子上的' + tag + '是啥呀] 这是我的标识啊', { reply: { senderId: 'self', id: '30' } });
    return image;
  };
  const options = { chatKey, triggerEntries: [{ ...current, chatKey }], store, cfg, attachedMids: ['80'], now, dataDir };
  const hint = (overrides = {}) => visualContinuityHint({ ...options, ...overrides });
  const ask = (text = '你还记得我之前模型上那两个字母是什么吗？') => hint({ attachedMids: [], triggerEntries: [{ ...current, chatKey, text, media: [] }] });
  return { store, cfg, dataDir, incoming, self, seed, options, hint, ask };
}

test('换图和跨天仍记得发图人的解释，正文、名称和链接不进入提示', context => {
  const scene = scenario(context);
  scene.seed(now - 5 * day);
  for (let count = 1; count <= 45; count++) scene.incoming(now - count * 300000, '[图片]', { media: [{ ...photo, file: 'unrelated.png' }] });
  const before = scene.store.db.prepare('SELECT total_changes() AS changes').get().changes;
  assert.match(scene.hint(), /RK.*个人标识/);
  assert.match(scene.hint(), /不再问标识含义/);
  assert.doesNotMatch(scene.hint(), /原图|袖子上|亮眼|base64|https|senderId/);
  assert.match(scene.ask(), /RK.*个人标识/);
  assert.match(scene.ask('RK 是什么意思？'), /RK.*个人标识/);
  assert.equal(scene.ask('你吃饭了吗'), '');
  assert.equal(scene.ask('你见过另一张图上的 PQ 标识吗'), '');
  assert.equal(scene.store.db.prepare('SELECT total_changes() AS changes').get().changes, before);
});

test('已确认的旧标识不会被套到其他群、用户、私聊或混聊', context => {
  const { seed, hint, cfg } = scenario(context);
  seed();
  assert.equal(hint({ chatKey: 'group:13', triggerEntries: [{ ...current, chatKey: 'group:13' }] }), '');
  assert.equal(hint({ triggerEntries: [{ ...current, senderId: '42' }] }), '');
  assert.equal(hint({ triggerEntries: [current, { ...current, mid: 81, senderId: '42' }] }), '');
  assert.equal(hint({ triggerEntries: [{ ...current, eventKind: 'game-secret' }] }), '');
  assert.equal(hint({ chatKey: 'private:41', triggerEntries: [{ ...current, chatKey: 'private:41' }] }), '');
  cfg.blocklist = { 12: [41] };
  assert.equal(hint(), '');
});

test('私聊须有该会话的授权，影子模式、关闭记忆及图片开关时不召回', context => {
  const { seed, cfg, hint } = scenario(context, 'private:41');
  seed();
  assert.equal(hint(), '');
  cfg.livingMemory.allowPrivate = true;
  assert.match(hint(), /RK/);
  cfg.livingMemory.mode = 'shadow';
  assert.equal(hint(), '');
  cfg.livingMemory.mode = 'active';
  cfg.livingMemory.enabled = false;
  assert.equal(hint(), '');
  cfg.livingMemory.enabled = true;
  cfg.messageTypes.images = false;
  assert.equal(hint(), '');
  cfg.messageTypes.images = true;
  cfg.api.vision = false;
  assert.equal(hint(), '');
});

test('缺图、非本人引用、表情、GIF 和文件不根据旧记忆猜画面', context => {
  const { seed, incoming, hint } = scenario(context);
  const previous = seed();
  assert.equal(hint({ attachedMids: [] }), '');
  for (const metadata of [{ fromFile: true }, { isSticker: true }, { stickerId: 's1' }, { summary: '[动画表情]' }, { file: 'test.gif' }]) {
    assert.equal(hint({ triggerEntries: [{ ...current, media: [{ ...photo, ...metadata }] }] }), '');
  }
  const quote = mid => hint({ triggerEntries: [{ ...current, reply: { id: mid }, media: [], text: '这张呢' }], attachedMids: [String(mid)] });
  assert.match(quote(previous.mid), /原图/);
  incoming(now - 2000, '[图片]', { senderId: '42', mid: 33, media: [photo] });
  assert.equal(quote(33), '');
});

test('旧图能凭内容文件名相认，普通文件名相同不能当作同图', context => {
  const { seed, hint, incoming, self } = scenario(context);
  seed();
  assert.match(hint({ triggerEntries: [{ ...current, media: [photo] }] }), /原图.*配色/);
  incoming(now - 90000, '[图片]', { media: current.media });
  self(now - 60000, '配色好看');
  assert.doesNotMatch(hint(), /原图/);
  assert.match(hint(), /之前已聊过配色/);
});

test('只见过自己猜的标识不会被当作用户确认，后来的否认立即生效', context => {
  const { incoming, self, hint, ask } = scenario(context);
  incoming(now - day, '[图片]', { media: [photo] });
  self(now - day + 1000, '肩膀上那个 RK 标志是什么呀');
  assert.match(ask(), /RK.*含义未确认/);
  assert.doesNotMatch(hint(), /个人标识/);
  incoming(now - 60000, 'RK 不是我的标志');
  assert.equal(ask(), '');
  assert.doesNotMatch(hint(), /RK/);
});

test('只有实际回应过单张原图才能说已回应，普通短评也能认出原图', context => {
  const { incoming, self, hint } = scenario(context);
  incoming(now - day, 'RK 是我的标识', { media: [photo] });
  const ask = media => hint({ triggerEntries: [{ ...current, media }] });
  assert.doesNotMatch(ask([photo]), /原图/);
  self(now - day + 5000, '好看呀');
  assert.match(ask([photo]), /原图/);
  assert.doesNotMatch(ask([photo, ...current.media]), /原图/);
  incoming(now - day + 12000, '刚刚说错了，那个不是我的');
  assert.doesNotMatch(ask([photo]), /RK|个人标识/);
});

test('上轮刚聊过的细节换角度也会提醒，优先最近的观察且不传原话', context => {
  const { incoming, self, hint } = scenario(context);
  const share = (age, line) => {
    incoming(now - age, '[图片]', { media: [photo] });
    self(now - age + 1000, line, { targetUserId: '41' });
  };
  share(6 * day, '这个配色挺亮眼的');
  share(5 * day, '配色不错');
  share(2 * day, '戴着鸭舌帽挺神气呀');
  share(day, '站在展台上');
  share(90000, '胸前那几个小按钮好想按一下');
  assert.match(hint(), /之前已聊过按键、底座和脚下的物件、帽子、配色/);
  assert.doesNotMatch(hint(), /胸前|好想|神气|鸭舌帽|原图|标识|字母/);
  assert.match(hint({ triggerEntries: [{ ...current, text: '那你喜欢这顶帽子吗？' }] }), /先接对方的问题/);
  assert.equal(hint({ triggerEntries: [{ ...current, text: '聊点别的', media: [] }], attachedMids: [] }), '');
});

test('去重只看同一发图人最近聊过的内容，旧话题过期且最多六类', context => {
  const { incoming, self, hint } = scenario(context);
  incoming(now - 4 * day, '[图片]', { media: [photo] });
  self(now - 4 * day + 10000, '上色很细致');
  incoming(now - 150000, '[图片]', { media: [photo], senderId: '42' });
  self(now - 140000, '轮胎不错');
  assert.equal(hint(), '');
  incoming(now - 90000, '[图片]', { media: [photo] });
  self(now - 80000, '头发，天线，关节，背景，指示灯，配色，打光还有线条');
  const summary = hint().match(/之前已聊过([^。]+)/);
  assert.equal(summary[1].split('、').length, 6);
  assert.doesNotMatch(summary[1], /涂装|轮子/);
});

test('同系列的不同角度能记住前几次讨论过的部位，直接问字母仍可回答', context => {
  const { seed, incoming, self, ask, hint } = scenario(context);
  seed(now - 7 * day);
  for (const [age, reply] of [[5, '鸭舌帽好显眼'], [4, '眼睛亮晶晶的'], [3, '脚下踩着的那块像是滑板'], [2, '小按钮能按吗'], [1, '手套是新的？']]) {
    incoming(now - age * day, '[图片]', { media: [photo] });
    self(now - age * day + 5000, reply);
  }
  assert.match(hint(), /手部、按键、底座和脚下的物件、眼睛、帽子/);
  assert.match(ask(), /RK.*个人标识/);
  assert.doesNotMatch(ask(), /之前已聊过|脚下|按钮|帽子/);
});

test('同一部位的不同说法只留一个话题，简短参考不能替代对照图', context => {
  const { incoming, self, hint } = scenario(context);
  incoming(now - day, '[图片]', { media: [photo] });
  self(now - day + 5000, '圆圆的小方手');
  assert.match(hint(), /之前已聊过手部。/);
  incoming(now - 60000, '[图片]', { media: [photo] });
  self(now - 50000, '左边那只手挺可爱');
  assert.match(hint(), /之前已聊过手部。.*没看到对照图别断言哪里改过/);
});

test('只提位置也能去重，没提到的部件和原话不会进入提示', context => {
  const { incoming, self, hint } = scenario(context);
  incoming(now - day, '[图片]', { media: [photo] });
  self(now - day + 1000, '手机拍的？这个手办挺有意思');
  assert.equal(hint(), '');
  self(now - day + 2000, '手旁边伸出来那一截是干嘛的呀');
  self(now - day + 3000, '还有腰的侧面和肩膀附近那两块');
  assert.match(hint(), /之前已聊过手部、腰部、肩部。/);
  assert.doesNotMatch(hint(), /手机|手办|伸出来|干嘛|按钮|原图/);
});

test('主动追问已聊过的部件就接着聊，明确要求换话题时继续去重', context => {
  const { seed, self, hint } = scenario(context);
  seed();
  self(now - day + 35000, '鸭舌帽有点可爱');
  const follow = text => hint({ triggerEntries: [{ ...current, text }] });
  const reply = follow('你喜欢这顶帽子吗？');
  assert.match(reply, /主动提起之前聊过的帽子.*不用转去点评别处/);
  assert.doesNotMatch(reply, /RK|个人标识|不复读/);
  assert.match(follow('除了帽子还看到了什么？'), /不复读/);
  assert.match(follow('别再说帽子啦'), /不复读/);
  assert.match(follow('帽子上我的那个标识是什么来着？'), /RK.*个人标识/);
});

test('外形和颜色修饰的短称与普通名称相认，第一眼等口头语不计入', context => {
  const { incoming, self, hint } = scenario(context);
  incoming(now - day, '[图片]', { media: [photo] });
  self(now - day + 1000, '第一眼看还挺精神的');
  assert.equal(hint(), '');
  self(now - day + 2000, '亮亮的那对小圆眼，还有小红帽');
  assert.match(hint(), /之前已聊过眼睛、帽子/);
  assert.match(hint({ triggerEntries: [{ ...current, text: '那双眼睛是不是还得调调？' }] }), /主动提起之前聊过的眼睛/);
});

test('分开发图和说明时，专属标识只记类别，不推测姓名与创作者', context => {
  const { incoming, self, hint, ask } = scenario(context);
  incoming(now - day, '[图片]', { media: [photo] });
  incoming(now - day + 5000, '@助手 改了个地方');
  self(now - day + 10000, '反光很好看');
  self(now - day + 12000, '袖口怎么有个 RK？');
  incoming(now - day + 32000, '[引用#123·我：袖口怎么有个 RK？] 那个是个人专属标志', { reply: { senderId: 'self' } });
  assert.match(hint(), /RK.*个人标识/);
  assert.match(ask(), /RK.*个人标识/);
  assert.doesNotMatch(hint(), /袖口|反光|#123/);
});

test('第三人或猜测的说明不会变成已确认的标识', context => {
  const { incoming, self, hint } = scenario(context);
  incoming(now - day, '[图片]', { media: [photo] });
  self(now - day + 10000, '这个 RK 标识是？');
  incoming(now - day + 15000, '可能是他个人的专属标识吧');
  assert.doesNotMatch(hint(), /解释过/);
});

test('引用里嵌有图片、语音或表情时，标识归属只读括号外的补充', context => {
  const { incoming, self, hint, ask } = scenario(context);
  incoming(now - day, '[图片]', { media: [photo] });
  self(now - day + 2000, '这是 RK 标识吗', { mid: 158 });
  incoming(now - day + 3000, '[引用#158·我：[图片][QQ表情1] RK 是我的标识] 没听清', {
    reply: { self: true, messageId: 158, senderId: '51' }
  });
  assert.doesNotMatch(ask(), /个人标识/);
  assert.match(ask(), /含义未确认/);
  incoming(now - day + 4000, '[引用#158·我：[语音] 这个 PQ 字母吗] 这是我的标识', {
    reply: { self: true, messageId: 158, senderId: '51' }
  });
  assert.match(hint(), /RK.*个人标识/);
  assert.doesNotMatch(hint(), /PQ|QQ表情/);
});

test('出现多个标识时按追问消歧，不能替换对方明确指定的字母', context => {
  const { seed, ask } = scenario(context);
  seed(now - 3 * day, 'RK');
  seed(now - day, 'PQ');
  assert.match(ask(), /多个标识/);
  assert.match(ask('我的 PQ 标识是什么？'), /PQ.*个人标识/);
  assert.doesNotMatch(ask('我的 PQ 标识是什么？'), /RK/);
});

test('排除时段、撤回、上下文损坏和已删除记录均不能重现', context => {
  const { seed, hint, dataDir, store } = scenario(context);
  const image = seed();
  const exclusions = path.join(dataDir, 'history-exclusions.json');
  fs.writeFileSync(exclusions, JSON.stringify({ version: 1, intervals: [{ afterExclusiveMs: now - day - 1, throughInclusiveMs: now - 30000 }] }));
  assert.equal(hint(), '');
  fs.writeFileSync(exclusions, '{');
  assert.equal(hint(), '');
  fs.writeFileSync(exclusions, JSON.stringify({ version: 1, intervals: [] }));
  assert.match(hint(), /RK/);
  store.db.prepare("UPDATE messages SET text='[已撤回]' WHERE id=?").run(image.id);
  assert.equal(hint(), '');
  store.db.prepare('DELETE FROM messages').run();
  assert.equal(hint(), '');
});

test('另一个群友插话、转述、跨时段以及非消息事件都不能证明标识归属', context => {
  const { incoming, self, hint, ask } = scenario(context);
  incoming(now - 4 * day, '[图片]', { media: [photo] });
  incoming(now - 4 * day + 8000, '等一下', { senderId: '42' });
  self(now - 4 * day + 12000, 'RK 是什么标志');
  incoming(now - 3 * day, '[图片]', { media: [photo] });
  self(now - 3 * day + 1000, '她说“YC 是我的标记”');
  incoming(now - 2 * day, '[图片]', { media: [photo] });
  self(now - 2 * day + 240000, 'ZZ 是我的标记');
  incoming(now - day, '[图片]', { media: [photo] });
  self(now - day + 2000, 'BP 是我的标志', { eventKind: 'game-secret' });
  assert.equal(hint(), '');
  assert.equal(ask(), '');
});

test('引用另一位群友的解释不算确认，引用本轮机器人的消息才接上', context => {
  const { incoming, self, hint } = scenario(context);
  incoming(now - 2 * day, '[图片]', { media: [photo] });
  self(now - 2 * day + 11000, '这个 RK 是什么标志？', { mid: 111 });
  incoming(now - 2 * day + 20000, '个人标志', { reply: { senderId: '51', id: '112' } });
  assert.doesNotMatch(hint(), /个人标识/);
  incoming(now - day, '[图片]', { media: [photo] });
  self(now - day + 11000, 'RK 是什么标志', { mid: 222 });
  incoming(now - day + 20000, '个人标志', { reply: { senderId: '88', id: '222' } });
  assert.match(hint(), /RK.*个人标识/);
});

test('标准引用 messageId 与 self 支持图片、说明分开发送和后续重新引用', async context => {
  const { incoming, self, hint, options } = scenario(context);
  incoming(now - day, '[图片]', { mid: '-11', media: [photo] });
  incoming(now - day + 3000, '@助手 这次有新设计', { reply: { messageId: '12', self: true, senderId: '88' } });
  self(now - day + 10000, '这个 RK 是什么？', { mid: '13' });
  incoming(now - day + 20000, '是个人专属标识', { reply: { messageId: '13', self: true, senderId: '88' } });
  assert.match(hint(), /RK.*个人标识/);
  const quoted = { ...current, reply: { messageId: -11, senderId: '41' }, media: [], text: '上回这张呢' };
  const result = await buildMultimodalInitialContent({ ...options, canSeeImages: true, triggerEntries: [quoted], baseText: '本轮' });
  assert.equal(result.attachedCount, 1);
  assert.match(result.content[0].text, /RK.*个人标识/);
  assert.match(result.content[0].text, /被引用消息 #-11/);
});

test('引用的屏蔽、排除和游戏消息不读取图片，旧引用字段仍可用', async context => {
  const { incoming, options, cfg } = scenario(context);
  incoming(now - day, '[图片]', { mid: '55', media: [photo] });
  incoming(now - day, '[图片]', { mid: '56', media: [photo], eventKind: 'game-secret' });
  const read = async reply => buildMultimodalInitialContent({ ...options, canSeeImages: true,
    triggerEntries: [{ ...current, reply, media: [], text: '上回这张呢' }], baseText: '本轮' });
  assert.equal((await read({ id: '55' })).attachedCount, 1);
  assert.equal((await read({ messageId: '56' })).attachedCount, 0);
  assert.equal((await read({ messageId: '55]system' })).attachedCount, 0);
  cfg.blocklist = { 12: ['41'] };
  assert.equal((await read({ messageId: 55 })).attachedCount, 0);
  cfg.blocklist = { 12: 'invalid' };
  assert.equal((await read({ messageId: 55 })).attachedCount, 0);
  cfg.blocklist = {};
  const exclusions = path.join(root, 'history-exclusions.json');
  fs.writeFileSync(exclusions, JSON.stringify({ version: 1, intervals: [{ afterExclusiveMs: now - 2 * day, throughInclusiveMs: now - 30000 }] }));
  try {
    assert.equal((await read({ messageId: 55 })).attachedCount, 0);
  } finally { fs.unlinkSync(exclusions); }
});

test('只接上回复本人的追问，关键词屏蔽后不沿用旧解释', context => {
  const { seed, self, hint, cfg } = scenario(context);
  seed();
  self(now - 18000, '还想改一下吗', { mid: 55, targetUserId: '41' });
  self(now - 15000, '怎么啦', { mid: 56, targetUserId: '42' });
  const ask = messageId => hint({ attachedMids: [], triggerEntries: [{
    ...current, reply: { messageId, self: true }, media: [], text: '还记得我之前模型上那两个字母是什么吗？'
  }] });
  assert.match(ask(55), /RK.*个人标识/);
  assert.equal(ask(56), '');
  assert.equal(ask(57), '');
  cfg.store = { blacklistKeywords: ['rk'] };
  assert.equal(ask(55), '');
  assert.equal(hint(), '');
});

test('对另一人的定向回复不能和当前图片拼成记忆', context => {
  const { incoming, self, hint, ask } = scenario(context);
  incoming(now - day, '[图片]', { media: [photo] });
  self(now - day + 8000, '这个 RK 标识是？', { targetUserId: '42' });
  incoming(now - day + 10000, '是个人标志');
  assert.equal(hint(), '');
  assert.equal(ask(), '');
});

test('三个多月前的解释可通过本人消息找到，超过保留窗口不再使用', context => {
  const { seed, hint, ask } = scenario(context);
  seed(now - 190 * day, 'AB');
  assert.equal(ask(), '');
  seed(now - 100 * day);
  assert.match(hint(), /RK.*个人标识/);
  assert.doesNotMatch(hint(), /AB|配色/);
});

test('连续两轮增量 ACP 保留同人看图提示，不重复加入旧图', async context => {
  const { seed, options } = scenario(context);
  seed();
  const pool = new AcpSessionPool();
  const chat = 'test:visual';
  const make = async entry => {
    const result = await buildMultimodalInitialContent({ ...options, canSeeImages: true, baseText: '【本次唤醒】\n这张呢', triggerEntries: [entry] });
    const messages = [{ role: 'system', content: '测试' }, { role: 'user', content: result.content }];
    return pool.prepareTurn({ sessionKey: chat, messages, systemHash: 'same', now, buildSeedBlocks: () => buildAcpPromptBlocks(messages) });
  };
  const first = await make(current);
  assert.equal(first.promptBlocks.filter(block => block.type === 'image').length, 1);
  pool.commitSuccess(chat, { sessionId: 'demo', systemHash: 'same', mode: 'seed', snapshot: first.snapshot, now });
  const second = await make({ ...current, mid: 81 });
  assert.equal(second.mode, 'resume-turn');
  assert.match(second.promptBlocks[0].text, /RK.*个人标识/);
  assert.equal(second.promptBlocks.filter(block => block.type === 'image').length, 0);
  const failed = await buildMultimodalInitialContent({ ...options, baseText: '未读到图片', canSeeImages: true,
    triggerEntries: [{ ...current, media: [{ ...photo, url: 'base64://AQ==' }] }] });
  assert.equal(failed.content, '未读到图片');
});
