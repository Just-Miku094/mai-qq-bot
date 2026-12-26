import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { formatQuoteRef } from '../src/core/util.js';
import { briefReplyHint } from '../src/llm/brief-reply.js';
import { AcpSessionPool } from '../src/maibot/acp-session-pool.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brief-reply-'));
process.env.QQ_AGENT_DATA_DIR = dir;
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
const { buildUserPrompt } = await import('../src/llm/prompt.js');

const me = { selfNickname: '小鲸', selfId: '99' };
const row = (text, extra = {}) => ({
  chatKey: 'group:12', senderId: '11', senderName: '只答四个字', id: 1, ts: Date.now(), eventKind: 'message', text, ...extra
});
const group = (...triggerEntries) => briefReplyHint({ ...me, chatKey: 'group:12', triggerEntries });
const dm = (text, extra = {}) => briefReplyHint({ ...me, chatKey: 'private:11', triggerEntries: [row(text, { chatKey: 'private:11' })], ...extra });

test('明确字数才给临时提示，不用臆测填满字数', () => {
  for (const text of ['只答四字', '只回四个字。', '就要我最后定的那四个字', '只写4字', '只给 ４ 个字', '只说四个字，不用解释']) {
    assert.match(dm(text), /只写要找的四个字.*没查实就简短说明/u, text);
  }
  assert.match(dm('只说两个字'), /两个字/u);
  assert.match(dm('只回十个字'), /十个字/u);
  assert.match(dm('只回四个字，给我打个气'), /用四个字把心意说出来/u);
});

test('同样以字结尾的名字、数字是答案类型，数值要保留符号及小数点', () => {
  for (const text of ['就要名字', '只回名字', '只告诉我名字', '就回个名字', '我只要名字']) {
    assert.match(dm(text), /只回名字本身.*证据不足.*别猜/u);
  }
  for (const text of ['只给数字', '只给我一个数字。']) assert.match(dm(text), /只回数字本身.*正负号和小数点/u);
  assert.match(dm('帮我选一个，只告诉我颜色'), /只回颜色本身/u);
});

test('一句安慰保留语气，普通问候、安慰及含糊的长度描述不触发', () => {
  for (const text of ['只回一句', '简短一句', '简单说一句', '回一句就好', '一句话概括', '简单说一句就行', '一句话就够了', '今天好累，能简短安慰我一句吗？']) {
    assert.match(dm(text), /一句短短的家常话.*关心/u, text);
  }
  assert.match(dm('简短点'), /平时的语气简短/u);
  for (const text of ['晚安', '我有点累', '能陪我一下吗', '今天太累了，安慰我一下', '四个字', '我的名字有四个字', '只要温柔地陪一会儿']) {
    assert.equal(dm(text), '', text);
  }
});

test('转述、否定、附加要求、改口或要求理由时不强加短答', () => {
  for (const text of [
    '她说，简短一句', '“只回名字”这句什么意思', '有人说「只答四字」很酷', '别只回一句', '不用只给数字',
    '只答四字，但也要讲讲为什么', '只说名字，再说一下原因', '只回名字。只给数字', '只要名字，算了，你展开说',
    '只答四字，先不要回', '只给名字，发语音', '别回我，简短一句', '我就说一句，你做得很好', '就要名字吗？我不知道'
  ]) assert.equal(dm(text), '', text);
});

test('只看当前作者自己的正文，排除昵称、引用预览、合并转发、撤回及主动任务', () => {
  const reply = { senderId: '99', sender: '小鲸', self: true, text: '只回名字', messageId: 6 };
  const preview = formatQuoteRef(reply);
  assert.equal(group(row(preview + '谢谢', { reply })), '');
  assert.match(group(row(preview + '只给数字', { reply })), /数字本身/u);
  assert.equal(group(row(preview + '只给数字', { mentionsSelf: true })), '');
  assert.equal(group(row('@小鲸 晚安')), '');
  assert.equal(group(row('@只答四个字 谢谢你', { mentionsSelf: true })), '');
  assert.equal(group(row('[合并转发聊天记录]，只给数字', { mentionsSelf: true })), '');
  for (const extra of [{ eventKind: 'recalled' }, { eventKind: 'poke' }, { self: true }, { senderId: '99' }, { chatKey: 'group:13' }]) {
    assert.equal(group(row('@小鲸 只给数字', extra)), '');
  }
  for (const extra of [{ manual: true }, { paced: true }, { proactive: true }, { chatKey: 'private:22' }]) {
    assert.equal(dm('只给数字', extra), '');
  }
});

test('群内必须有明确指向，同一人连续补充才沿用点名，新消息改口后清空', () => {
  const call = row('@小鲸 这个叫什么？');
  const later = row('只回名字');
  assert.match(group(call, later), /名字本身/u);
  assert.match(group(row('小鲸，简短一句')), /家常话/u);
  assert.match(group(row('@群名片 只答四字', { mentionsSelf: true })), /四个字/u);
  assert.equal(group(call, later, row('算了，展开说说为什么')), '');
  assert.equal(group(call, row('只回名字', { ts: call.ts + 61000 })), '');
  assert.equal(group(later), '');
  assert.equal(group(row('@小鲸鱼 只回名字')), '');
  assert.equal(group(row('@小鲸 @阿东 只答四字')), '');
  assert.equal(group(row('@小鲸 只答四字', { reply: { senderId: '22' } })), '');
});

test('多人相继点名时不把后一人的要求套给别人，其他人插话不继承旧偏好', () => {
  const call = row('@小鲸 只答四个字');
  const other = { senderId: '22' };
  assert.equal(group(call, row('早啊', other)), '');
  assert.equal(group(call, row('只给数字', other)), '');
  assert.equal(group(call, row('@小鲸 只给数字', other)), '');
  assert.equal(group(row('你觉得呢？', { ...other, reply: { self: true } }), call), '');
  assert.match(group(row('只给数字', { ...other, reply: { senderId: '33' } }), call), /四个字/u);
});

test('提示只进本轮动态正文，ACP 增量保留，下一轮和历史都不复用', () => {
  const prompt = (id, text) => buildUserPrompt({
    ...me, chatKey: 'group:12', kind: 'group', chatId: '12',
    store: { recent: () => [row('@小鲸 只回数字', { id: 7, read: true })] },
    memory: { formatForPrompt: () => '' }, triggerEntries: [row(text, { id })]
  });
  const pool = new AcpSessionPool();
  const next = (id, text) => {
    const content = prompt(id, text);
    const messages = [{ role: 'system', content: 'test' }, { role: 'user', content }];
    const plan = pool.prepareTurn({ sessionKey: 'key', systemHash: 'hash', messages, buildSeedBlocks: () => [{ type: 'text', text: content }] });
    pool.commitSuccess('key', { sessionId: 'test', systemHash: 'hash', mode: plan.mode, snapshot: plan.snapshot });
    return plan;
  };
  assert.doesNotMatch(next(8, '@小鲸 早').promptBlocks[0].text, /本轮回复：/u);
  const nextTurn = next(9, '@小鲸 给相册定的名字是什么，就要我最后定的那四个字。');
  assert.equal(nextTurn.mode, 'resume-turn');
  const value = nextTurn.promptBlocks[0].text;
  assert.match(value, /本轮回复：对方只要四个字。.*\n+【本次唤醒】/u);
  assert.equal(value.split('本轮回复：').length, 2);
  assert.equal(value.split('给相册定的名字').length, 2);
  assert.doesNotMatch(next(10, '@小鲸 我有点难过').promptBlocks[0].text, /本轮回复：/u);
});

test('同人连发时区分讨一句鼓励与检索原话，不混用两种四字要求', () => {
  const warm = row('@小鲸 我好累，给我打个气');
  assert.match(group(warm, row('只回四个字。')), /把心意说出来/u);
  assert.match(group(row('@小鲸 你能给我加油吗'), row('只答4字！')), /把心意说出来/u);
  assert.match(group(row('@小鲸 我上次说的加油站叫什么？只回四个字')), /没查实/u);
  assert.match(group(row('@小鲸 帮我翻翻我最后定的加油口号'), row('只给四个字')), /没查实/u);
  assert.match(group(warm, row('刚刚我的小猫叫什么？只回四个字')), /没查实/u);
  assert.doesNotMatch(group(warm, row('只回四个字', { senderId: '22' })), /把心意说出来/u);
});
