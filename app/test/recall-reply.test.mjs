import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { briefReplyHint, everydayReplyHint, replyStyleHint } from '../src/llm/brief-reply.js';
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

const advice = (parts, text = q) => replyStyleHint(ctx(input(text)), [{ parts }]);
test('one recent admission of uncertainty is enough to vary the next missing detail', () => {
  for (const line of ['票价我记不太清。', '名字我一时没想起来，听你说挺高兴的。', '忘了。', '它的名字我记不起来。',
    '上次那个地点我没记住呢。', '我对价钱没什么印象。', '我还真想不起来了。', '我记不得了。']) {
    const result = advice([line]);
    assert.match(result, /能确认的直接答.*仅当这次也缺依据.*把握程度/, line);
    assert.doesNotMatch(result, /票价|名字|地点|价钱|我记|前几轮说法雷同/u);
  }
});

test('distinguish low confidence from failing to remember without echoing either reply', () => {
  for (const line of ['车次我不确定。', '路名不太清楚呢。', '我也拿不准。', '没把握。', '拿不太准。', '没有太大把握。', '没太大把握呢。', '说不准。', '我不知道。']) {
    assert.match(advice([line]), /仅当这次也缺依据.*回想的口吻/, line);
    assert.doesNotMatch(advice([line]), /车次|路名|不确定|拿不准|说不准|不知道/);
  }
});

test('the immediate cue is local to the last response and counts its bubbles together', () => {
  const older = { parts: ['我记不清了。'] };
  const latest = { parts: ['那就在桥边见。'] };
  assert.doesNotMatch(replyStyleHint(ctx(input()), [older, latest]), /仅当这次也缺依据/);
  assert.match(advice(['我记不清了。', '这天气真好。']), /仅当这次也缺依据/);
  assert.doesNotMatch(advice(['我记不清了。', '我没记住。']), /前几轮说法雷同/);
  assert.equal(advice(['我记不清了。'], '刚下班。'), '');
  assert.equal(advice(['我记不清了。'], '还记得我给照片取的名字吗？原样复述。'), '');
  assert.doesNotMatch(advice(['我记不清了。'], q + '只回数字。'), /仅当这次也缺依据|回想旧事时/);
});

test('quotes, a negated lapse and another person forgetting are not a personal memory gap', () => {
  for (const line of ['你记不清了吗？', '他忘了。', '我没忘记呀。', '我不是记不清。', '别忘了吃饭。', '她说我没记住。',
    '如果记不清就别猜。', '朋友说，没记住。', '《我记不清的故事》', '[引用：忘了]', '「不知道」', '『我没记住』',
    '“不太确定”', '我喜欢《没印象》。', '你忘了也没事。', '这次是白桦巷。']) {
    assert.doesNotMatch(advice([line]), /仅当这次也缺依据/, line);
  }
});

test('a recent cue respects visibility and the current persona window', () => {
  const prior = self('票价我不确定。', 1);
  assert.match(prompt([prior]), /仅当这次也缺依据/);
  for (const props of [{ chatKey: 'private:12' }, { eventKind: 'recalled' }, { eventKind: 'game-secret' }, { read: false },
    { revoked: true }, { recalled: true }, { blocked: true }, { ts: ts + 120000 }, { ts: ts - 13 * 3600000 },
    { self: false, senderId: '19' }]) {
    assert.doesNotMatch(prompt([{ ...prior, ...props }]), /仅当这次也缺依据/);
  }
  assert.doesNotMatch(prompt([prior], q, { personaChangedAt: ts + 200 }), /仅当这次也缺依据/);
});

test('care and format still depend on the latest request, not the mood in the last reply', () => {
  const parts = ['名字我想不起来，听你说我也跟着惦记起它了。'];
  assert.match(advice(parts, q + '我有点紧张，不用给建议。'), /刚用过共感.*仅当这次也缺依据.*心情/);
  assert.match(advice(parts, q + '我有点紧张，别再问我啦。'), /不想再被问.*仅当这次也缺依据/);
  assert.doesNotMatch(advice(parts, q + '朋友倒是很开心。'), /说心情|此刻的心情/);
  assert.doesNotMatch(advice(parts, q + '我想它，不用你安慰我。'), /说心情|此刻的心情/);
});

test('do not carry the earlier shared excitement into a present disclosure of nerves', () => {
  const parts = ['我也有点跟着高兴，名字我拿不太准呢。'];
  assert.match(advice(parts, q + '我有点紧张。'), /刚用过共感.*回想的口吻.*平稳/);
  assert.doesNotMatch(advice(parts, q + '朋友有点紧张。'), /平稳|共感/);
  assert.doesNotMatch(advice(parts, q + '我好开心。'), /平稳/);
  assert.doesNotMatch(advice(parts, q + '我没有紧张，不用你安慰我。'), /平稳|共感/);
  assert.doesNotMatch(advice(['假如我没把握。']), /仅当这次也缺依据/);
});

test('prefer established repetition feedback to piling two instructions on the same reply', () => {
  const turns = [{ parts: ['我记不清了。'] }, { parts: ['价格我也记不清了。'] }];
  const cue = replyStyleHint(ctx(input()), turns);
  assert.match(cue, /前几轮说法雷同/);
  assert.doesNotMatch(cue, /仅当这次也缺依据/);
  assert.match(replyStyleHint(ctx(input()), turns.slice(1)), /仅当这次也缺依据/);
});

test('a negated mood or reminder should not introduce extra pressure', () => {
  const prior = ['我拿不太准。'];
  for (const tail of ['我很开心，一点都不紧张。', '我有点想家，我没紧张。', '其实我有点期待，现在不紧张了。']) {
    assert.doesNotMatch(advice(prior, q + tail), /平稳的语气/, tail);
  }
  assert.match(advice(prior, q + '我有点紧张。'), /平稳的语气/);
  for (const reply of ['我没有忘记。', '别把我忘了。', '要是我没记住怎么办？', '我不会忘了的。']) {
    assert.doesNotMatch(advice([reply]), /仅当这次也缺依据/, reply);
  }
});

const sequenceHint = (texts, text = q) => replyStyleHint(ctx(input(text)), texts.map(t => ({ parts: [t] })));

test('consecutive gaps stop rotating between two synonymous admissions', () => {
  for (const parts of [
    ['雾岚路的票价我记不清。', '几点开演我拿不太准。'],
    ['我不太确定。', '车站叫什么想不起来了。'],
    ['路名我没太大把握。', '门票没印象。'],
    ['我说不准。', '哪条街印象有些模糊。'],
    ['我也没把握。', '价钱我不敢乱报。'],
    ['我对那件事印象模糊。', '具体时间我答不上来。']
  ]) {
    const cue = sequenceHint(parts);
    assert.match(cue, /能确认的直接答.*连续几轮.*仅当这次也缺依据/u);
    assert.doesNotMatch(cue, /雾岚路|车站|开演|门票|价钱|记不清|拿不太准|换成自己回想|把握程度一句/u);
  }
});

test('count successive replies, not bubbles, earlier phrases or non-bot prompts', () => {
  const one = ['路名我记不清。', '票价拿不准。'];
  assert.doesNotMatch(advice(one), /连续几轮/);
  assert.doesNotMatch(sequenceHint([one[0], '就在山脚下。', one[1]]), /连续几轮/);
  assert.doesNotMatch(sequenceHint([...one, '查到了，名字是雪松巷。']), /连续几轮|仅当这次也缺依据/);
  assert.doesNotMatch(prompt([input(one[0], { read: true, id: 1, senderId: '20' }), self(one[1], 2)]), /连续几轮/);
});

test('a rumor, quote, hypothetical or reminder cannot create the two-reply cue', () => {
  for (const line of ['她说我没记住。', '如果我答不上来呢？', '你答不上来吗？', '我没有忘了。', '别忘了。', '《拿不准》',
    '“我没有把握。”', '[引用：我没记住。]', '他说，想不起来。', '假如我不确定呢？']) {
    assert.doesNotMatch(sequenceHint([line, '我不清楚。']), /连续几轮/, line);
    assert.doesNotMatch(sequenceHint(['我不清楚。', line]), /连续几轮/, line);
  }
});

test('cycle detection only sees consecutive visible replies in the same chat and persona window', () => {
  const rows = [self('记不清。', 1), history[1], self('时间我拿不准。', 3)];
  assert.match(prompt(rows), /连续几轮/);
  for (const props of [{ revoked: true }, { blocked: true }, { recalled: true }, { read: false }, { chatKey: 'group:64' },
    { eventKind: 'game-secret' }, { eventKind: 'recalled' }, { ts: ts - 13 * 3600000 }, { ts: ts + 120000 }]) {
    assert.doesNotMatch(prompt([{ ...rows[0], ...props }, ...rows.slice(1)]), /连续几轮/);
  }
  assert.doesNotMatch(prompt(rows, q, { personaChangedAt: ts + 150 }), /连续几轮/);
});

test('new evidence, changed topic and short-answer constraints take precedence', () => {
  const parts = ['名字我没记住。', '时间没太大把握。'];
  assert.equal(sequenceHint(parts, '我想起来啦，是红枫剧场。'), '');
  assert.equal(sequenceHint(parts, '终于见到那只小猫了！'), '');
  assert.equal(sequenceHint(parts, '还记得我上次说的标题吗？照原样复述。'), '');
  assert.equal(sequenceHint(parts, q + '只回数字。'), dm(q + '只回数字。'));
  assert.match(sequenceHint(parts, q + '不用再问我啦。'), /不想再被问.*连续几轮/);
});

test('keep the new feeling distinct from someone else and keep one wording cue', () => {
  const parts = ['这件事我没记清。', '歌名我不确定。'];
  const warm = sequenceHint(parts, q + '我有点紧张，不用给建议。');
  assert.match(warm, /对方在说心情.*连续几轮.*平稳的语气/);
  assert.doesNotMatch(warm, /有点紧张的话|心情复述成条件句.*换成自己回想/);
  for (const tail of ['我不紧张。', '朋友有点紧张。', '我有点紧张，不用你安慰我。']) {
    assert.doesNotMatch(sequenceHint(parts, q + tail), /心情复述|平稳的语气/);
  }
  const stale = sequenceHint(['我记不清。', '地点我记不太清。']);
  assert.match(stale, /前几轮说法雷同/);
  assert.doesNotMatch(stale, /连续几轮|仅当这次也缺依据/);
});

test('other senses of words and conditional speech cannot be mistaken for missing evidence', () => {
  for (const line of ['我不敢报名。', '不能编译。', '不好报警。', '不敢编曲。', '如果这道题答不上来呢？',
    '我不是完全答不上来。', '小李说答不上来。', '她觉得自己叫不出名字。']) {
    assert.doesNotMatch(sequenceHint(['我没印象。', line]), /连续几轮|仅当这次也缺依据/, line);
  }
});

test('only the question chooses a name or detail cue, never a quoted name or the earlier subject', () => {
  const parts = ['记不得了。', '我拿不准。'];
  assert.match(sequenceHint(parts, '我上次说的店在哪条街？'), /连续几轮.*专名/);
  assert.doesNotMatch(sequenceHint(parts, q + '我有点想家。猫叫得很大声。'), /专名/);
  assert.match(sequenceHint(['没记住。', '那条街不太好猜呢。']), /连续几轮/);
});

test('a single gap keeps the emotional lead and a neutral name check stays brief', () => {
  const first = ['它的名字我记不起来了。'];
  assert.match(sequenceHint(first, '还记得我上次说的乐队叫什么吗？今天听到了新歌，好开心。'), /先接住.*改说把握程度/);
  assert.match(sequenceHint(first, '你还记得我上次说的店名吗？只想核对。'), /专名没对上/);
  assert.doesNotMatch(sequenceHint(first, '你还记得我之前说的猫叫了几声吗？'), /专名/);
  assert.match(sequenceHint(['路名我一时叫不上来。', '票价我定不准。']), /连续几轮/);
  assert.match(sequenceHint(['没记起来。', '时间说不准。']), /连续几轮/);
});

test('ordinary sharing and opinions can stand on their own without applause', () => {
  const clue = text => everydayReplyHint(ctx(input(text)));
  assert.match(clue('我把桌子挪到窗边了。'), /闲聊就接.*不顺带叮嘱或追问/);
  assert.match(clue('我觉得海报只留标题更好。你怎么看？'), /自己在意/);
  assert.equal(clue('我把书架转了个向。'), clue('下雨啦，我在屋檐下碰到只猫。'));
  assert.doesNotMatch(clue('我把书架转了个向。'), /书架/);
  for (const line of ['我毕业了，想听你夸我。', '今天好难过，陪我。', '我第一次做蛋糕，好激动也有点害怕。',
    '明天演出有点紧张，不用给我打打气。', '我应该怎么办？', '我上次说的店名是什么？', '只回四个字。',
    '我不想活了。', '今天记得提醒我。', '我把文案改了，帮我翻译。', '我想听语音。']) assert.equal(clue(line), '', line);
});

test('everyday style respects boundaries on addressed conversations and bursts', () => {
  const s = '我把窗帘换了。';
  for (const props of [{ media: [{}] }, { mentionsSelf: false }, { eventKind: 'recalled' }, { blocked: true },
    { self: true }, { reply: { senderId: '18' } }]) assert.equal(everydayReplyHint(ctx(input(s, props))), '');
  for (const props of [{ manual: true }, { gameContext: 'game' }, { voiceHint: 'audio' }, { incidentContext: 'alert' }]) {
    assert.equal(everydayReplyHint({ ...ctx(input(s)), ...props }), '');
  }
  assert.equal(everydayReplyHint(ctx(input('我有点难过。'), input(s))), '');
  assert.equal(everydayReplyHint(ctx(input(s, { senderId: '13' }), input(s))), '');
});

test('recent praise is counted across replies, never across bubbles or quoted text', () => {
  const cue = parts => buildExpressionFeedback(parts.map(p => ({ parts: p })));
  const a = '也太好看了吧！', b = '确实很有创意。';
  assert.match(cue([[a], [b]]), /不必每次都捧场.*照常关心/);
  assert.doesNotMatch(cue([[a, b]]), /捧场/);
  assert.doesNotMatch(cue([[a], ['“确实很有创意。”']]), /捧场/);
  assert.doesNotMatch(cue([[a], ['换个话题。'], ['晚安。'], [b]]), /捧场/);
  assert.doesNotMatch(cue([['挺帅'], ['挺带劲'], ['够帅的'], ['算你有眼光'], ['算你识货']]), /追问一个小问题|顺嘴回夸/);
});

test('guessing games and rules do not imply a forgotten name', () => {
  assert.doesNotMatch(sequenceHint(['我不猜谜。']), /仅当这次也缺依据/);
  assert.doesNotMatch(sequenceHint(['记不清。', '拿不准。'], '还记得我上次说的哪条规则吗？'), /专名/);
});

test('encouragement is welcome without turning a disclosure into a victory speech', () => {
  const hint = line => everydayReplyHint(ctx(input(line)));
  for (const line of ['我终于考过科目二啦，快夸夸我！', '明天演出有点紧张，给我打打气吧。', '今天是我第一次独立做完一个小游戏，我真的好开心！']) {
    assert.match(hint(line), /真心.*不许诺结果/);
  }
  for (const line of ['我今天失业了。', '我想家了。', '我不想听你夸夸我。', '我终于撑不住啦。', '今天我有点孤单。',
    '我想让你帮我改个名字。', '今天帮我分析一下这篇文章。', '我受伤了，想听你夸夸我。', '我在看《夸夸我》。']) assert.equal(hint(line), '', line);
});

const daily = line => everydayReplyHint(ctx(input(line)));

test('a story title does not request praise, a rewrite or technical help', () => {
  const clue = daily('我把票翻出来了，是在青梅剧场，演的是《夏夜来信》。');
  assert.match(clue, /闲聊就接/);
  assert.doesNotMatch(clue, /青梅|夏夜|真心替/);
  assert.equal(daily('我把书换成了《夸夸我》。'), clue);
  assert.equal(daily('我把书换成了《夏夜来信》。帮我翻译一下'), '');
  assert.equal(daily('我把书换成了《没写完。'), '');
  assert.equal(daily('我在看《夸夸我》。'), '');
});

test('explicit opinions can disagree without overriding advice and direct tasks', () => {
  assert.match(daily('我觉得所有游戏都应该改成自动战斗，你呢？'), /自己在意.*分歧/);
  assert.equal(daily('我应该怎么做，你觉得呢？'), '');
  assert.equal(daily('我把画做好了，应该给谁看？'), '');
  assert.equal(daily('我有个问题，你怎么看？'), '');
  assert.equal(daily('我把海报改了，帮我分析，你怎么看？'), '');
});

test('separate personal experience from liking, imagining or second-hand accounts', () => {
  for (const v of ['我今天修了台收音机。你以前也修过吗？', '你也去过吗？', '你平时每周都去书店吧？']) {
    assert.match(daily(v), /亲身经历.*做过或没做过/, v);
  }
  assert.equal(daily('你现在有空吗？'), '');
  assert.equal(daily('我给朋友买了《你也去过吗》'), daily('我把书架换了个方向。'));
  assert.equal(daily('你帮我看看你以前做过的图吗？'), '');
  assert.equal(daily('我刚刚问过他，你看过吗？只回两个字。'), '');
});

test('requests for praise cannot turn an obvious harm into a reason to celebrate', () => {
  for (const v of ['我把朋友的存档删了，快夸夸我！', '我今天欺负同学了，给我加油。',
    '我把别人的东西砸了，夸夸我！', '我偷偷拿走了他的手机，给我加油！']) assert.match(daily(v), /若伤到了别人.*别帮着隐瞒/, v);
  assert.match(daily('今天第一次自己做出一份甜点，夸夸我！'), /真心替/);
});

test('group quotation, another speaker or an ambiguous burst cannot supply an experience prompt', () => {
  const line = '你也修过吗？';
  const hint = (...rows) => everydayReplyHint(ctx(...rows));
  assert.equal(hint(input(line, { mentionsSelf: false })), '');
  assert.equal(hint(input(line, { recalled: true })), '');
  assert.equal(hint(input(line, { media: [{}] })), '');
  assert.equal(hint(input(line, { senderId: '10' }), input(line)), '');
  assert.equal(hint(input('我今天难过了。'), input(line)), '');
  assert.equal(hint(input('我把书架换了个方向。'), input('我还想听语音。')), '');
});

test('a follow-on question about mentioning a fact never treats a missing record as proof', () => {
  const clue = dm('我把耳机放哪儿了？我有跟你说过吗？');
  assert.match(clue, /本人原话.*不能据此判断/);
  assert.doesNotMatch(clue, /耳机|位置|放哪儿|查过/);
  for (const text of ['我跟你提过没', '我之前有告诉过你吗？', '我是不是和你聊过这件事？', '店名， 我有跟你说过吗？']) {
    assert.match(dm(text), /问先前是否提过/, text);
  }
  assert.equal(ask(input('我有跟你说过吗？', { mentionsSelf: false })), '');
  assert.equal(ask(input('我有跟你说过吗？', { media: [{}] })), '');
  assert.doesNotMatch(dm('我有跟你说过吗？只回四个字。'), /问先前/);
});

test('reported questions, suggestions and plain statements are not missing records', () => {
  for (const text of ['她问我，我有说过吗？', '朋友说“我有跟你说过吗？”', '我有跟你说过。', '你有跟我说过吗？',
    '我想让你翻译，我有跟你说过吗？', '假如我有提过呢？', '我明天跟你说。', '你觉得好听吗？我有说过。']) {
    assert.doesNotMatch(dm(text), /问先前/, text);
  }
});

test('a colloquial name check keeps evidence conditional, without adding it to unrelated tasks', () => {
  assert.match(dm('那家店叫啥来着？我只想确认店名。'), /能确认的直接答/);
  assert.equal(dm('给这家店起什么名字好呢？'), '');
  assert.equal(dm('那部电影叫什么来着？请翻译'), '');
});

test('ask once when the subject itself is missing, not for an already named object', () => {
  assert.match(dm('我有跟你说过吗？'), /对象不明.*指哪件事.*不谈聊天记录/);
  assert.doesNotMatch(dm('我的手套在哪？我有跟你说过吗？'), /指哪件事/);
  assert.doesNotMatch(dm('我有跟你说过吗？只回名字。'), /指哪件事/);
  assert.doesNotMatch(dm('他问我，我跟你说过吗？'), /指哪件事/);
});

test('a game title or taking a break does not imply causing harm', () => {
  assert.match(daily('我终于做完了，偷个懒，夸夸我！'), /真心替/);
  assert.doesNotMatch(daily('我学会了《欺负》这首歌，夸夸我！'), /隐瞒/);
  assert.equal(daily('我想知道怎么删存档，你能帮我吗？'), '');
  assert.equal(daily('我删了存档。'), '');
});
