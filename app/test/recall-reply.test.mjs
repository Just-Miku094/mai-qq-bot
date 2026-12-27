import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { briefReplyHint, replyStyleHint } from '../src/llm/brief-reply.js';
import { buildExpressionFeedback, collectUnits } from '../src/llm/expression-drift.js';
import { createReadEvidenceHint } from '../src/llm/read-evidence.js';
import { formatQuoteRef } from '../src/core/util.js';

const dir = mkdtempSync(join(tmpdir(), 'recall-phrasing-'));
process.env.QQ_AGENT_DATA_DIR = dir;
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const { buildUserPrompt } = await import('../src/llm/prompt.js');

const ts = Date.now() - 60000;
const chatKey = 'group:31';
const q = '还记得我上次说的松果屋门票多少钱吗？';
const input = (text = q, props = {}) => ({
  text, ts, chatKey, eventKind: 'message', senderId: '12', senderName: '小雨', id: 5, mentionsSelf: true, ...props
});
const ctx = (...triggerEntries) => ({ triggerEntries, chatKey, selfId: '99', kind: 'group', chatId: '31', botName: '小风' });
const ask = (...rows) => replyStyleHint(ctx(...rows));
const dm = (text, who = '12') => replyStyleHint({ ...ctx(input(text, { chatKey: 'private:12', senderId: who,
  mentionsSelf: false })), kind: 'private', chatKey: 'private:12', chatId: '12' });

test('personal recall questions get conditional guidance without copying any subject, answer or stock phrase', () => {
  const cue = ask(input());
  assert.match(cue, /回想旧事时.*确认.*若.*别猜.*没查/);
  assert.match(dm('你还记得我之前提过的猫叫什么吗？我有点想它。'), /说心情.*别替人/);
  assert.doesNotMatch(cue, /没记准|哎呀|小雨|松果屋|门票|小风|【|#|[0-9]/);
  for (const text of ['我上次提过的动物叫什么？', '你还记得我吗？', '之前我说的时间是几点来着？',
    '上回说的地方是哪儿？', '你记不记得那只狗叫什么？', '我上次说的地方呢？']) {
    assert.equal(dm(text), cue);
  }
  assert.equal(ask(input('@小风 ' + q)), cue);
  assert.equal(ask(input('小风'), input(q, { mentionsSelf: false, ts: ts + 500 })), cue);
  assert.equal(briefReplyHint(ctx(input())), '');
});

test('skip other speakers, unseen, non-message, future jobs and unaddressed group chatter', () => {
  for (const props of [{ eventKind: 'recalled' }, { eventKind: 'notice' }, { recalled: true }, { revoked: true },
    { blocked: true }, { self: true }, { senderId: '99' }, { chatKey: 'private:12' }, { senderId: '' },
    { media: [{ kind: 'image' }] }, { mentionsSelf: false }, { reply: { senderId: '17' } }]) {
    assert.equal(ask(input(q, props)), '');
  }
  for (const prop of ['manual', 'paced', 'proactive']) assert.equal(replyStyleHint({ ...ctx(input()), [prop]: true }), '');
  assert.equal(ask(input(), input(q, { senderId: '13' })), '');
  assert.equal(dm(q, '13'), '');
  assert.equal(ask(input(), input('换个话题吧')), '');
  assert.equal(replyStyleHint(), '');
});

test('quotes, creative requests and ordinary care do not imply a memory problem', () => {
  const reply = { senderId: '99', sender: '小风', text: q, messageId: '41' };
  assert.equal(ask(input(formatQuoteRef(reply) + ' 早安', { reply })), '');
  for (const text of ['你还记得这句话吗？请翻译', '你记得吃晚饭了吗？', '我说个笑话好吗？',
    '哎呀，好开心！', '明天记得叫醒我', '我之前说的台词可以改写吗？', '还记得吗？不用回答',
    '我之前说的事', '别人说“还记得我吗”', '之前说的事你觉得呢？', '我想它了']) {
    assert.equal(dm(text), '', text);
  }
});

test('an explicit format outranks a recall cue, including first-person prompts with a time marker', () => {
  for (const text of ['还记得我之前说的画室在哪吗？只回名字。', '我刚才说的地点叫什么？只回名字']) {
    assert.match(dm(text), /只回名字本身/);
    assert.doesNotMatch(dm(text), /回想旧事/);
  }
  for (const text of ['之前说只回名字', '她之前说的只回名字', '我之前说的只回名字是什么意思？',
    '他刚才说，只答四字']) assert.doesNotMatch(dm(text), /只回名字本身|只写要找/);
  assert.match(ask(input(), input('只给数字')), /只回数字本身/);
});

const self = (text, id, props = {}) => input(text, {
  ts: ts + id * 100, id, read: true, self: true, senderId: 'self', mentionsSelf: false, ...props
});
const history = [self('哎呀，我迷路了。', 1), input('往左走。', { id: 2, ts: ts + 200, read: true }), self('哎呀那就好。', 3)];
const drift = rows => buildExpressionFeedback(collectUnits(rows));

test('short openers are counted per exchange even when punctuation and next words differ', () => {
  assert.match(drift(history), /刚用过的起句/);
  assert.match(drift([history[0], history[1], self('哎呀票价还挺贵。', 3)]), /刚用过的起句/);
  assert.doesNotMatch(drift(history), /哎呀|迷路|往左/);
  assert.match(drift([history[0], history[1], self('唔，这个我想想。', 3)]), /刚用过的起句/);
  assert.doesNotMatch(drift([history[0], history[2]]), /刚用过的起句/);
  assert.doesNotMatch(drift([input('哎呀！'), history[0]]), /刚用过的起句/);
  assert.doesNotMatch(drift([history[0], history[1], self('我说的是「哎呀」。', 3)]), /刚用过的起句/);
});

function prompt(rows, latest = q, extra = {}) {
  return buildUserPrompt({ ...ctx(input(latest, { ts: ts + 1000 })), store: { recent: () => rows },
    memory: { formatForPrompt: () => '' }, ...extra });
}

test('drift only considers visible, same-chat replies since the last persona switch', () => {
  assert.match(prompt(history), /刚用过的起句/);
  for (const props of [{ chatKey: 'group:2' }, { eventKind: 'recalled' }, { eventKind: 'game-secret' },
    { read: false }, { revoked: true }, { blocked: true }, { ts: ts + 120000 }, { ts: ts - 13 * 3600000 }]) {
    assert.doesNotMatch(prompt([{ ...history[0], ...props }, ...history.slice(1)]), /刚用过的起句/);
  }
  assert.doesNotMatch(prompt(history, q, { personaChangedAt: ts + 150 }), /刚用过的起句/);
});

test('the conditional cue is local to this prompt and never appended to old history or the next message', () => {
  assert.match(prompt([]), /回想旧事时.*\n+【本次唤醒】/u);
  assert.doesNotMatch(prompt([input(q, { id: 2, read: true })], '今天好开心！'), /回想旧事时/);
});

test('an incomplete lookup does not establish that someone never said it or all history is inaccessible', () => {
  const hint = createReadEvidenceHint();
  const miss = { name: 'memory_query', content: JSON.stringify({ query: '山间的约定', impressions: [] }) };
  const answer = hint([miss]);
  assert.match(answer, /先翻聊天记录.*用自己的话.*哪一点.*别断言/);
  assert.doesNotMatch(answer, /山间的约定|哎呀/);
  const page = { name: 'get_recent_messages', content: JSON.stringify({ count: 0, messages: [] }) };
  assert.match(hint([page]), /没新线索.*补查.*别断言/);
  assert.equal(hint([page], 1), '');
});

test('a recurring reply frame matters only on a new recall question and never becomes prompt text', () => {
  const repeated = [self('我这边记不清枫林路。', 1), history[1], self('票价我这里不确定。', 3)];
  assert.match(prompt(repeated), /前几轮说法雷同/);
  const cue = replyStyleHint(ctx(input()), collectUnits(repeated));
  assert.doesNotMatch(cue, /枫林路|我这边|票价/);
  assert.doesNotMatch(prompt(repeated, '我到了。'), /前几轮说法雷同/);
  assert.doesNotMatch(prompt([repeated[0], repeated[2]]), /前几轮说法雷同/);
  assert.doesNotMatch(prompt([repeated[0], repeated[1], self('我这里阳光很好。', 3)]), /前几轮说法雷同/);
  assert.doesNotMatch(prompt([repeated[0], repeated[1], self('[引用：我这边没记住] 早。', 3)]), /前几轮说法雷同/);
});

test('respect a request not to follow up without dismissing the person or assigning a mood from a title', () => {
  assert.match(dm(q + '别再追问啦。'), /不想再被问/);
  assert.doesNotMatch(dm('你还记得我之前说的开心剧场在哪吗？'), /对方在说心情/);
  assert.match(dm(q + '我好想它。'), /对方在说心情/);
});

test('name only an explicitly stated current feeling, not an event or a guess', () => {
  for (const line of ['我有点想它。', '今天听见新歌，好开心。', '有点想家，陪我说两句就好。',
    '我今天又梦见它了，有点想它。', '我这会儿有点紧张，不用给建议。', '我真的很舍不得。']) {
    const cue = dm(q + line);
    assert.match(cue, /对方在说心情.*别替人/u, line);
    assert.doesNotMatch(cue, /松果屋|想家|想它|紧张|好开心|舍不得/u);
  }
  for (const line of ['我又梦见它了。', '我好想它快点修好。', '能想象她很伤心。', '很喜欢《我很开心》。',
    '之前我很难过，现在好多了。', '朋友倒是很开心。', '妹妹说，有点想它。', '我没难过。',
    '我只是想核对名字。', '我不想家。', '我想它，但不用安慰。', '有点失落，没事了。',
    '你是不是有点难过？', '猜猜我开心吗？', '我想他明天能来。', '我有点难过吗？', '听说它叫开心。']) {
    assert.doesNotMatch(dm(q + line), /对方在说心情/u, line);
  }
});

test('do not repurpose a quoted or fictional regional phrase as repeated padding', () => {
  const frame = '我这边没记住票价';
  const check = (first, second) => replyStyleHint(ctx(input()), [
    { parts: first }, { parts: second }
  ]);
  assert.match(check([frame], ['下车地点我这里也记不清了。']), /前几轮说法雷同/);
  for (const row of [['我这边下雨。', '我忘了。'], ['我这边又下雨了。票价记不清。'], ['我这边下雨，票价记不清。'],
    ['我这边又下雨了。', '票价记不清。'], ['《我这边没记住票价》'], ['“我这边没记住票价”'],
    ['「我这边没记住票价」'], ['[引用：我这边没记住票价]']]) {
    assert.doesNotMatch(check([frame], row), /前几轮说法雷同/);
  }
  assert.doesNotMatch(replyStyleHint(ctx(input()), [{ parts: [frame, frame] }]), /前几轮说法雷同/);
});

test('literal retelling and changes of topic keep their own wording', () => {
  assert.equal(dm('还记得我给照片写的标题吗？照原样回复就好。'), '');
  assert.equal(dm('你能把「我这边记不清」原样复述吗？'), '');
  assert.equal(dm('我这边刚停雨，你呢？'), '');
  assert.doesNotMatch(dm(q + '我这边正在下雨。'), /我这边|下雨|对方在说心情/);
  assert.match(dm(q + '我有点想家。别再问我啦。'), /对方在说心情.*不想再被问/);
  assert.doesNotMatch(dm('上次说的街叫什么？只回名字'), /说心情|回想旧事时/);
  assert.doesNotMatch(ask(input(q + '我很难过。'), input('其实我已经好啦。')), /说心情/);
});

test('do not claim a private conversation has the feeling or title of another participant', () => {
  assert.equal(dm(q + '我有点想家。', '22'), '');
  assert.equal(ask(input(q + '我有点难过。'), input(q, { senderId: '30' })), '');
  const cue = ask(input(q + '我有点想家。'), input(q, { mentionsSelf: false }));
  assert.match(cue, /回想旧事时/);
  assert.doesNotMatch(cue, /对方在说心情/);
  assert.doesNotMatch(prompt([input(q + '我很难过。', { read: true, id: 1, senderId: '16' })]), /对方在说心情/);
});

test('recognize a separate self-disclosure after a casual question, respecting a later refusal', () => {
  assert.match(dm('还记得那家店吗，我有点想家。'), /对方在说心情/);
  assert.match(dm('我上次说的场地叫什么来着，我有点不开心。'), /对方在说心情/);
  for (const line of ['朋友很开心。', '我有点想家，现在没事。', '我不开心，不想再提了。', '我不开心吗？']) {
    assert.doesNotMatch(dm('还记得那家店吗，' + line), /对方在说心情/, line);
  }
});

test('reported feelings and an explicit decline do not invite a personal reaction', () => {
  for (const line of ['小红说，有点难过。', '他没去，有点失落。', '她没去，有点想家。', '我有点想家，不用你安慰我。',
    '我有点想家，不需要你再哄我。', '小夏表示，很开心。', '其实他没去，有点失落。']) {
    assert.doesNotMatch(dm(q + line), /对方在说心情/, line);
  }
  assert.match(dm(q + '我有点想他。'), /对方在说心情/);
});

test('vary a recent shared reaction only when this speaker discloses a feeling', () => {
  const cue = (text, prior) => replyStyleHint(ctx(input(q + text)), [{ parts: [prior] }]);
  const prior = '我也跟着惦记起那只猫了。';
  assert.match(cue('我有点紧张。', prior), /刚用过共感/);
  assert.doesNotMatch(cue('我有点紧张。', prior), /也跟着|那只猫|惦记/);
  assert.doesNotMatch(cue('我有点紧张。', '《我也跟着长大》'), /刚用过共感/);
  assert.doesNotMatch(cue('他有点紧张。', prior), /刚用过共感/);
  assert.doesNotMatch(cue('只回数字。', prior), /刚用过共感/);
});

test('notice repeated requests across a comma within the same sentence', () => {
  const cue = (last) => replyStyleHint(ctx(input()), [
    { parts: ['记不清，能再说一次吗？'] }, { parts: [last] }
  ]);
  assert.match(cue('没记住，能再说一下吗？'), /前几轮说法雷同/);
  assert.doesNotMatch(cue('没记住。能再说个笑话吗？'), /前几轮说法雷同/);
});
