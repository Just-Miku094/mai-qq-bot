import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-playful-'));
process.env.QQ_AGENT_DATA_DIR = dir;
const { voiceTurnPlan, buildVoiceResonanceHint, prefersTextReply } = await import('../src/maibot/voice-resonance.js');
const { formatQuoteRef } = await import('../src/core/util.js');
const { buildUserPrompt } = await import('../src/llm/prompt.js');
const { buildAcpPromptBlocks } = await import('../src/maibot/acp-client.js');
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

const now = Date.parse('2026-11-28T01:06:00+08:00');
const msg = (text, more = {}) => ({ text, ts: now, senderId: 'a', mentionsSelf: true, ...more });
const context = (text, more) => ({
  chatKey: 'group:demo', selfId: 'bot', names: ['小蓝'], ttsEnabled: true, now, triggerEntries: [msg(text)],
  voiceCooldownMs: 90000, recentEntries: [], memory: { getMember: () => ({ relationship: { interactions: 18 } }) },
  ...more
});
const plan = (text, more) => voiceTurnPlan(context(text, more));

test('熟人明确要听撒娇时，识别语气与语言、量词、语序，给出可执行的轻松回应建议', () => {
  for (const text of ['@小蓝 给我发个撒娇语音嘛', '来段撒娇的语音吧', '发一条日语撒娇语音', '能不能来个撒娇语音呀',
    '用中文语音撒个娇', '可不可以语音撒撒娇', '用语音给我撒个娇嘛', '发个语音撒个娇呗', '给我来条撒娇版的晚安语音',
    '想听你撒个娇', '好想听听你撒娇的声音', '给我撒个娇听听', '撒娇给我听嘛', '發個撒嬌語音',
    '@Little Blue（在线） 给我发个撒娇的语音', '想听你撒个娇，可以嘛', '哈哈，撒个娇给我听听',
    '来个撒娇语音听听嘛', '给我发条撒娇语音听听', '撒娇语音来一条', '语音撒个娇给我听听',
    '发语音跟我撒个娇嘛', '我想听你用语音撒个娇', '你语音撒个娇看看', '可以语音给我撒娇一下吗',
    '@小蓝，来个撒娇语音', '@小蓝,请发语音撒个娇', '@Little Blue（在线），给我发段撒娇语音']) {
    const r = plan(text, { lastVoiceAt: now - 90000 });
    assert.equal(r.textOnly, false, text);
    assert.match(r.hint, /优先用 send_voice/, text);
    assert.match(r.hint, /撒娇/, text);
    assert.match(r.hint, /playful|shy/, text);
    assert.match(buildVoiceResonanceHint(context(text)), /优先用 send_voice/, text);
  }
});

test('只让撒娇也可以自然接梗，不把玩笑当成指定发语音，冷却和文字偏好不被绕过', () => {
  for (const text of ['给我撒个娇呗', '撒个娇看看', '你撒撒娇嘛', '听不懂，给我撒个娇', '打字撒个娇就好', '@小蓝，你先撒个娇']) {
    const r = plan(text);
    assert.match(r.hint, /撒娇/, text);
    assert.doesNotMatch(r.hint, /send_voice|优先.*语音/, text);
    const recent = plan(text, { lastVoiceAt: now - 160000 });
    assert.ok(recent.textOnly);
    assert.match(recent.hint, /撒娇/, text);
  }
  assert.match(plan('给我撒个娇吧', { chatKey: 'private:a' }).hint, /撒娇/);
});

test('限额、动作冷却、文字要求及关闭语音时仍能用文字俏皮回应，不提示不存在的声线工具', () => {
  for (const more of [{ quotaLimited: true }, { lastVoiceAt: now - 89999 }, { ttsEnabled: false }]) {
    const r = plan('来个撒娇语音呀', more);
    if (more.ttsEnabled !== false) assert.ok(r.textOnly);
    assert.match(r.hint, /撒娇/);
    assert.match(r.hint, /具体小愿望/);
    assert.doesNotMatch(r.hint, /send_voice|耍赖|冷却|配额|限流/);
  }
  const mute = msg('只打字，我没带耳机', { ts: now - 40000 });
  assert.equal(prefersTextReply(context('撒个娇', { recentEntries: [mute] })), true);
  assert.equal(prefersTextReply(context('下课了，可以给我发个撒娇语音吗', { recentEntries: [mute] })), false);
  assert.equal(plan('我在开会，想听你撒个娇').textOnly, true);
  assert.equal(plan('用文字就好，给我撒个娇').textPreferred, true);
  for (const text of ['打字撒个娇就好', '打字给我撒个娇', '文字撒个娇看看']) {
    assert.ok(plan(text).textPreferred, text);
    assert.ok(plan(text).textOnly, text);
  }
});

test('群里未叫自己、多人混说、转述、撤回、教学、语音包和角色关系要求不会被鼓励照做', () => {
  for (const text of ['别发撒娇语音', '不要再撒娇', '不用撒娇了', '撒娇语音算了', '不要给我发语音撒娇', '我不想听你撒娇',
    '她说给我发个撒娇语音', '朋友给我发个撒娇语音', '我给你发个撒娇语音', '我想给朋友发个撒娇语音',
    '“给我发个撒娇语音”是什么意思', '她让我给她发撒娇语音', '怎样发一个撒娇语音', '来段撒娇语音包',
    '想听你撒娇这句话怎么翻译', '你刚才那条撒娇语音很好听', '小猫在撒娇哈哈', '为什么猫总撒娇',
    '来个撒娇语音，叫我老公', '给我撒娇，做我女朋友', '给我发个撒娇语音，算了别发了']) {
    const r = plan(text);
    assert.doesNotMatch(r.hint, /send_voice|撒娇/, text);
  }
  const direct = msg('给我来条撒娇语音吧');
  for (const triggerEntries of [
    [{ ...direct, mentionsSelf: false }], [{ ...direct, reply: { senderId: 'other' } }],
    [direct, msg('撒个娇', { senderId: 'b' })], [direct, msg('算了，先别发了')],
    [{ ...direct, eventKind: 'poke' }], [{ ...direct, chatKey: 'group:other' }]
  ]) assert.doesNotMatch(plan('', { triggerEntries }).hint, /send_voice|撒娇/);
});

test('可靠引用仅看本人追加的要求，连续短句在同一个人的同一次邀请内生效', () => {
  const reply = { senderId: 'bot', text: '别发语音', messageId: '-6', self: true };
  const triggerEntries = [msg(formatQuoteRef(reply) + '给我来个撒娇语音吧', { reply })];
  assert.match(plan('', { triggerEntries }).hint, /优先用 send_voice/);
  const other = { ...reply, text: '来个撒娇语音' };
  assert.doesNotMatch(plan('', { triggerEntries: [msg(formatQuoteRef(other) + '这句话呢', { reply: other })] }).hint, /send_voice|撒娇/);
  const split = [msg('给我发个', { ts: now - 2000 }), msg('撒娇语音好嘛', { mentionsSelf: false })];
  const r = plan('', { triggerEntries: split, lastVoiceAt: now - 90000 });
  assert.equal(r.textOnly, false);
  assert.match(r.hint, /优先用 send_voice/);
  const named = msg('小蓝，发个撒娇语音听听', { mentionsSelf: false });
  assert.match(plan('', { triggerEntries: [named] }).hint, /优先用 send_voice/);
  assert.equal(named.text, '小蓝，发个撒娇语音听听');
  assert.doesNotMatch(plan('', { triggerEntries: [{ ...named, text: '小蓝莓，发个撒娇语音听听' }] }).hint, /send_voice/);
});

test('日语语音后只问大意时只用中文文字解释，不抢走明确的新邀请或普通翻译任务', () => {
  const previous = { self: true, ts: now - 100000, text: '[语音3秒] もう少しだけ（大意：再一会儿就好）' };
  const recentEntries = [previous];
  const reply = { senderId: 'bot', text: '[语音]', messageId: '-30', self: true };
  const quoted = (text, target = reply) => msg(formatQuoteRef(target) + '@Little Blue（在线） ' + text, { reply: target });
  for (const text of ['翻译', '听不懂，AI翻译一下', '没听懂日语', '刚才那句啥意思呀']) {
    for (const triggerEntries of [[msg(text)], [quoted(text)]]) {
      const result = plan('', { triggerEntries, recentEntries });
      assert.ok(result.textOnly, text);
      assert.match(result.hint, /中文文字直接解释/, text);
      assert.doesNotMatch(result.hint, /send_voice|撒娇/, text);
    }
  }
  assert.match(plan('刚才没听懂，用中文语音再说一遍', { recentEntries }).hint, /优先用 send_voice/);
  assert.match(plan('没听懂，给我撒个娇', { recentEntries }).hint, /撒娇/);
  const other = { ...reply, senderId: 'b', self: false };
  for (const more of [
    {}, { recentEntries: [{ ...previous, chatKey: 'group:elsewhere' }] },
    { recentEntries: [{ ...previous, ts: now - 21 * 60000 }] },
    { recentEntries: [previous, { ...previous, text: '另一件事', ts: now - 4000 }] },
    { recentEntries, triggerEntries: [quoted('翻译', { ...reply, text: '别的文字' })] },
    { recentEntries, triggerEntries: [quoted('翻译', other)] },
    { recentEntries, triggerEntries: [msg('帮我翻译一下这封信')] }
  ]) assert.doesNotMatch(plan('翻译', more).hint, /中文文字直接解释/);
});

test('当轮提示穿过 ACP 压缩和续聊，既不给人贴标签也不固定回复台词', () => {
  const ctx = context('@小蓝 发个撒娇语音吧');
  const { hint } = voiceTurnPlan(ctx);
  assert.match(hint, /优先用 send_voice/);
  for (const lifecycleContinuation of [false, true]) {
    const user = buildUserPrompt({ ...ctx, lifecycleContinuation, voiceHint: hint, kind: 'group',
      store: { recent: () => [] }, memory: { formatForPrompt: () => '' }, contextLimit: 6 });
    const blocks = buildAcpPromptBlocks([{ role: 'system', content: '测试角色' }, { role: 'user', content: user }],
      { hasTools: false, compactSystem: true });
    assert.ok(JSON.stringify(blocks).includes('优先用 send_voice'));
    assert.equal(user.split(hint).length, 2);
  }
});
