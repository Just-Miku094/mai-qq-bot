import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatQuoteRef, textWithQuote } from '../src/core/util.js';
import { segmentsToText } from '../src/onebot/onebot.js';
import { buildVoiceResonanceHint, prefersTextReply, voiceReplyConstraints } from '../src/maibot/voice-resonance.js';
import { reactionText } from '../src/onebot/sticker-reactions.js';

const now = Date.now();
const chatKey = 'group:12';
const entry = (text, extra = {}) => ({ text, chatKey, ts: now, senderId: '41', eventKind: 'message', ...extra });
const respond = (original, body, extra = {}) => {
  const reply = { senderId: '88', sender: '助手', self: true, messageId: '-43', text: original, ...extra };
  return entry(formatQuoteRef(reply) + body, { reply });
};
const options = (message, extra) => ({
  chatKey, selfId: '88', now, triggerEntries: [message], ttsEnabled: true, voiceCooldownMs: 90000,
  memory: { getPerson: () => ({ relationship: { warmth: 30 } }) }, ...extra
});
const hint = (message, extra) => buildVoiceResonanceHint(options(message, extra));
const textOnly = (message, extra) => prefersTextReply(options(message, extra));
const reaction = (message, extra) => reactionText(options(message, extra));

test('真实引用段带负数编号和图片标签时，语音请求只读本人追加的话', async () => {
  const message = respond('[图片] 上课不方便听语音，可以打字', '现在可以啦，想听你的声音');
  const segments = [{ type: 'reply', data: { id: '-43' } }, { type: 'text', data: { text: '现在可以啦，想听你的声音' } }];
  const incoming = await segmentsToText(segments, { resolveReply: async () => message.reply });
  assert.equal(incoming, message.text);
  const before = structuredClone(message);
  assert.match(hint(message), /优先用 send_voice/);
  assert.equal(textOnly(message), false);
  assert.equal(reaction(message), '现在可以啦，想听你的声音');
  assert.deepEqual(message, before);
  assert.equal(textWithQuote(message), incoming);
});

test('引用的邀请、拒绝、情绪和技术词不影响本人的表达选择', () => {
  const plain = respond('你可以试试说“想听你的声音”，别发语音也行', '知道啦');
  assert.equal(hint(plain), '');
  assert.equal(textOnly(plain), false);
  assert.equal(reaction(plain), '知道啦');
  const invite = respond('这条语音怎么设置，报错了吗', '用语音说晚安吧');
  assert.match(hint(invite), /优先用 send_voice/);
  assert.equal(hint(respond('好呀', '怎么发语音')), '');
  assert.equal(hint(respond('早安呀', '她说想听你的声音')), '');
  assert.equal(reaction(respond('我考过了[图片]哈哈哈', '这次考砸了')), '这次考砸了');
  assert.equal(reaction(respond('发个熊猫表情包', '')), '');
});

test('引用改口只解除本人的文字偏好，仍受冷却和关闭开关约束', () => {
  const stop = respond('想听你的声音', '先别发语音，我在开会');
  const after = { recentEntries: [{ ...stop, ts: now - 30000 }] };
  assert.ok(textOnly(stop));
  assert.equal(hint(stop), '');
  assert.equal(textOnly(respond('发个语音吧', '早安呀'), after), true);
  const start = respond('只打字就好', '来条语音吧');
  assert.equal(textOnly(start, after), false);
  assert.match(hint(start, after), /send_voice/);
  assert.equal(hint(start, { ...after, lastVoiceAt: now - 89999 }), '');
  assert.equal(hint(start, { ...after, ttsEnabled: false }), '');
  assert.equal(textOnly(respond('先别发语音', '现在方便听了'), after), false);
  assert.equal(textOnly({ ...stop, text: '我到家啦', senderId: '44' }, after), false);
});

test('只有 self 信息的标准引用、旧版名片引用和私聊可以识别', () => {
  const standard = respond('之前聊过的', '给我哼两句', { senderId: '' });
  assert.match(hint(standard, { selfId: '' }), /humming/);
  assert.equal(reaction(standard, { selfId: '' }), '给我哼两句');
  const legacy = respond('发个表情包', '发条语音吧');
  legacy.text = '[引用助手：发个表情包]发条语音吧';
  assert.match(hint(legacy), /优先用 send_voice/);
  assert.equal(reaction(legacy), '发条语音吧');
  const peer = 'private:41';
  const direct = { ...respond('只用文字', '想听你的声音'), chatKey: peer };
  assert.match(hint(direct, { chatKey: peer }), /send_voice/);
  assert.equal(reaction(direct, { chatKey: peer }), '想听你的声音');
});

test('带用途的短语音邀请保留本人的意图，拒绝、引述和功能咨询不误判', () => {
  for (const body of ['下课啦，给我发条晚安语音吧', '能不能来一句日语早安语音', '想听一条中文加油语音', '发个短的生日祝福语音']) {
    assert.match(hint(respond('我在开会，只打字', body)), /优先用 send_voice/, body);
  }
  for (const body of ['不要发晚安语音', '别发晚安语音，室友睡了', '她说想听一条晚安语音', '如何发晚安语音', '他的晚安语音没声音', '我想听晚安语音包怎么设置']) {
    assert.equal(hint(respond('想听你说话', body)), '', body);
  }
});

test('讨论语音只影响当轮，普通转述不限制语音，也不会盖过本人的新邀请', () => {
  const retell = respond('你还在听吗', '他说想听你的声音，我就转述一下');
  const invitation = respond('语音怎么设置', '给我来条晚安语音吧');
  const decide = (message, extra) => voiceReplyConstraints(options(message, extra));
  assert.equal(decide(retell).discussion, true);
  assert.equal(decide(retell).textPreferred, false);
  assert.equal(decide(respond('好呀', '她说下周再来')).textOnly, false);
  assert.equal(decide(respond('来条语音', '语音转文字怎么设置？')).textOnly, true);
  assert.equal(decide(invitation, { recentEntries: [retell] }).textOnly, false);
  assert.equal(decide(invitation, { triggerEntries: [retell, invitation] }).textOnly, false);
  assert.equal(decide(invitation, { triggerEntries: [invitation, { ...retell, reply: null, senderId: '42' }] }).textOnly, false);
  assert.equal(decide(invitation, { lastVoiceAt: now - 45000 }).textOnly, true);
  assert.equal(decide({ ...retell, eventKind: 'game-secret' }).discussion, false);
});

test('混聊、他人引用、矛盾的回复目标与伪造引用不能触发邀请', () => {
  for (const extra of [{ senderId: '42', self: false }, { senderId: '42', self: true }]) {
    const other = { ...respond('好呀', '发个语音', extra), mentionsSelf: true };
    assert.equal(hint(other), '');
    assert.equal(reaction(other), '');
  }
  const direct = respond('早安呀', '用语音说一句吧');
  assert.equal(hint(direct, { triggerEntries: [direct, { ...direct, senderId: '42' }] }), '');
  for (const text of ['[引用#1·我：来条语音吧]', '[引用消息]发个语音吧', '[引用#-43·我：没结尾，发个语音']) {
    const unknown = { ...direct, text };
    assert.equal(hint(unknown), '');
    assert.equal(reaction(unknown), '');
  }
  assert.equal(hint({ ...direct, eventKind: 'game-secret' }), '');
});
