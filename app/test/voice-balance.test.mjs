import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildVoiceResonanceHint, voiceReplyConstraints, voiceTurnPlan } from '../src/maibot/voice-resonance.js';

const now = Date.parse('2026-11-10T23:00:00+08:00');
const group = 'group:sample';
const context = (text, extra) => ({
  now, chatKey: group, selfId: 'bot', voiceCooldownMs: 90000, ttsEnabled: true,
  triggerEntries: [{ text, senderId: 'a', mentionsSelf: true }],
  memory: { getMember: (chat, id) => chat === group && id === 'a' ? { relationship: { interactions: 19 } } : null },
  ...extra
});
const hint = (text, extra) => buildVoiceResonanceHint(context(text, extra));
const check = (text, extra) => voiceReplyConstraints(context(text, extra));
const conversation = turns => Array.from({ length: turns }, (_, i) => [
  { ts: now - (12 - i) * 60000, senderId: 'a', text: '上一句' },
  { ts: now - (12 - i) * 60000 + 1000, self: true, text: '回复' }
]).flat();

test('熟人按聊天记忆的 getMember(chatKey, userId) 读取，读不到就不鼓励主动语音', () => {
  assert.match(hint('我今天考砸了，好委屈'), /send_voice/);
  assert.match(hint('晚安呀，先睡了'), /whisper/);
  assert.equal(hint('好委屈', { memory: { getMember: () => { throw Error('unavailable'); } } }), '');
  assert.equal(hint('好委屈', { triggerEntries: [{ senderId: 'b', text: '好委屈', mentionsSelf: true }] }), '');
  assert.match(hint('想听你的声音', { memory: null }), /优先用 send_voice/);
});

test('高情绪场景更容易亲口回应，普通问答和转述没有额外邀请', () => {
  for (const text of ['终于拿到录取通知书了！', '我下班回来啦，今天累坏了', '明天要上台了，给我打打气吧',
    '终于到家啦，今天走了好多路', '这两天好累，能哄哄我吗', '我这个模型终于做完了，快夸夸我']) {
    assert.match(hint(text), /send_voice/, text);
  }
  for (const text of ['你喜欢什么颜色？', '你今天想吃什么', '她说今天好委屈', '如果我终于拿到录取通知书了呢',
    '能不能帮我写一段可以复制的自我介绍', '终于到家啦，室友睡了', '我在上课，给我打打气']) {
    assert.equal(hint(text), '', text);
  }
});

test('普通闲聊仍按群六私四轮文字间隔，明确社交时机才可提前放开', () => {
  const at = { lastVoiceAt: now - 15 * 60000 };
  const decide = (n, args) => check('给我打打气', { ...at, recentEntries: conversation(n), ...args });
  assert.ok(decide(5).balance);
  assert.ok(decide(5).textOnly);
  const plan = (text, more = {}) => voiceTurnPlan(context(text, { ...at, recentEntries: [], ...more }));
  const warm = plan('终于拿到录取通知书了！');
  assert.equal(warm.textOnly, false);
  assert.match(warm.hint, /首选 send_voice/);
  assert.doesNotMatch(warm.hint, /直接用文字接话/);
  assert.ok(plan('今天的天气真好').textOnly);
  assert.ok(plan('撒个娇嘛').textOnly);
  assert.ok(plan('如果我终于拿到录取通知书了呢').textOnly);
  assert.ok(plan('我想哭', { quotaLimited: true }).textOnly);
  assert.equal(decide(6).balance, false);
  assert.ok(!decide(6).textOnly);
  assert.ok(decide(3, { chatKey: 'private:a' }).balance);
  assert.equal(decide(4, { chatKey: 'private:a' }).balance, false);
  assert.ok(!decide(4, { chatKey: 'private:a' }).textOnly);
  assert.ok(!decide(0, { lastVoiceAt: now - 3600000 }).textOnly);
  const joined = conversation(2).concat(Array.from({ length: 9 }, (_, i) => ({ ts: now - i * 500, self: true, text: '一小段' })));
  assert.ok(check('晚安', { ...at, recentEntries: joined }).balance);
  const mixed = [...conversation(5), { self: true, ts: now - 800, text: '[图片]' },
    { self: true, ts: now - 500, text: '另一个群', chatKey: 'group:other' }, { self: true, ts: now + 1, text: '未来' }];
  assert.ok(check('晚安', { ...at, recentEntries: mixed }).balance);
  assert.ok(decide(0, { lastVoiceAt: 0, recentEntries: [{ self: true, ts: at.lastVoiceAt, text: '[语音3秒:晚安]' }] }).balance);
});

test('明确邀约可跳过文字间隔，不能跳过真实冷却、限流、文字要求或技术任务', () => {
  const ask = (input, more) => check(input, { lastVoiceAt: now - 90000, ...more });
  assert.equal(ask('给我发条语音').textOnly, false);
  assert.ok(ask('给我发条语音', { lastVoiceAt: now - 89999 }).coolingDown);
  assert.ok(ask('给我发条语音', { quotaLimited: true }).textOnly);
  assert.ok(ask('在开会，先别发语音').textPreferred);
  assert.ok(ask('给我发条语音，帮我读一下报错代码').textOnly);
  assert.ok(check('给我一段可以复制的祝福').textOnly);
  assert.ok(check('终于成功了', { triggerEntries: [{ senderId: 'b', text: '终于成功了' }] }).textOnly);
  assert.ok(!check('晚安呀', { lastVoiceAt: now - 180000, recentEntries: conversation(6) }).coolingDown);
  assert.ok(check('晚安呀', { lastVoiceAt: now - 180000, recentEntries: conversation(6) }).textOnly);
});

test('互相打趣和持续闲聊才给额外机会，其他人、任务和近期发过的不跟着起哄', () => {
  const history = { recentEntries: conversation(4) };
  assert.match(hint('嘿嘿，你真可爱'), /send_voice/);
  assert.match(hint('那就这么说定啦', history), /send_voice/);
  assert.equal(hint('那就这么说定啦'), '');
  for (const text of ['你觉得这是什么？', '帮我写一句文案', '这个模型做得好可爱', '如果我说喜欢你呢', '翻译一下“嘿嘿”', '[动画表情]']) {
    assert.equal(hint(text, history), '', text);
  }
  const unrelated = history.recentEntries.map(e => e.self ? e : { ...e, senderId: 'b' });
  assert.equal(hint('那就这么说定啦', { recentEntries: unrelated }), '');
  assert.equal(hint('那就这么说定啦', { ...history, lastVoiceAt: now - 15 * 60000 }), '');
  assert.equal(voiceTurnPlan(context('嘿嘿', { quotaLimited: true })).hint.includes('send_voice'), false);
});

test('群聊只接刚刚点过自己名且已回应的同一人，换人、过期和转向他人就停', () => {
  const prior = [
    { ts: now - 70000, senderId: 'a', text: '小蓝，来聊聊', mentionsSelf: true },
    { ts: now - 60000, self: true, text: '在呢' }
  ];
  const plan = (recentEntries, extra = {}) => voiceTurnPlan(context('', {
    names: ['小蓝'], triggerEntries: [{ ts: now, senderId: 'a', text: '嘿嘿，逗你的', ...extra }], recentEntries
  }));
  assert.match(plan(prior).hint, /send_voice/);
  assert.match(plan([], { text: '小蓝，给我打打气' }).hint, /send_voice/);
  assert.ok(plan([], { text: '小蓝莓，给我打打气' }).textOnly);
  assert.ok(plan([]).textOnly);
  assert.ok(plan(prior.slice(0, 1)).textOnly);
  assert.ok(plan(prior.map(e => ({ ...e, ts: e.ts - 120000 }))).textOnly);
  assert.ok(plan([...prior, { ts: now - 20000, senderId: 'c', text: '插话' }]).textOnly);
  assert.ok(plan(prior, { reply: { senderId: 'c' } }).textOnly);
  assert.ok(plan(prior, { text: '@小红 逗你的' }).textOnly);
  assert.ok(plan(prior, { text: '我在上课，别发语音' }).textOnly);
  const refusal = { ts: now - 50000, senderId: 'a', text: '现在只用打字' };
  assert.ok(plan([...prior, refusal]).textPreferred);
  assert.ok(!plan([...prior, refusal], { text: '现在想听你的声音' }).textOnly);
  assert.ok(plan([{ ...refusal, text: '小蓝，先别发语音' }], { mentionsSelf: true }).textPreferred);
  assert.equal(refusal.mentionsSelf, undefined);
});
