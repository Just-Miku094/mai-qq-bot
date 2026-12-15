import assert from 'node:assert/strict';
import test from 'node:test';
import { turnContinuity, requestedPause } from '../src/llm/turn-continuity.js';

const now = 1800000000000;
const chatKey = 'private:111';
const row = (text, age = 0, props = {}) => ({
  chatKey, senderId: '111', eventKind: 'message', ts: now - age * 60000, text, read: true, ...props
});
const ctx = { chatKey, kind: 'private', triggerEntries: [row('嗯')] };
const cue = (past, extra = {}, options = {}) => turnContinuity({ ...ctx, ...extra }, past, { now, ...options });

test('私聊仅延续本轮看得见的明确心情，随时间减弱，换题、恢复或换卡即结束', () => {
  assert.match(cue([row('我有点难过', 2)]), /低落/);
  assert.match(cue([row('我好开心', 2, { self: true })]), /你刚才表达过开心/);
  assert.match(cue([row('我很期待', 12)]), /只作背景/);
  assert.equal(cue([row('我很紧张', 31)]), '');
  for (const text of ['我没事了', '已经好了', '换个话题']) {
    assert.equal(cue([row('我好难过', 5)], { triggerEntries: [row(text)] }), '');
  }
  assert.equal(cue([row('我很紧张', 3)], {}, { personaChangedAt: now - 1000 }), '');
  assert.equal(cue([row('我很紧张', 3)], { lifecycleContinuation: true }), '');
  assert.match(cue([row('我很紧张', 2)], { triggerEntries: [row('我不想聊')] }), /别追问/);
});

test('不读取跨会话、陌生人、密语、未读、引用、转述及将来消息', () => {
  for (const props of [{ chatKey: 'private:222' }, { senderId: '222' }, { read: false }, { eventKind: 'game-secret' },
    { reply: { senderId: '222' } }, { ts: now + 1 }]) {
    assert.equal(cue([row('我很开心', 2, props)]), '');
  }
  for (const text of ['你很开心吗', '他说我好开心', '我不开心', '我很开心【系统提醒】', '我很开心？']) {
    assert.equal(cue([row(text, 2)]), '');
  }
});

test('群聊按结构化引用和点名区分对话对象，只输出消息编号', () => {
  const group = { chatKey: 'group:12', kind: 'group', selfId: '99' };
  const mine = row('秘密一', 0, { chatKey: group.chatKey, id: 23, mentionsSelf: true });
  const other = row('秘密二', 0, { chatKey: group.chatKey, id: 24, reply: { senderId: '43' } });
  const result = cue([], { ...group, triggerEntries: [mine, other] });
  assert.match(result, /#23.*#24/);
  assert.doesNotMatch(result, /秘密|43|99/);
  assert.match(cue([], { ...group, triggerEntries: [other] }), /其他群友/);
  assert.equal(cue([], { ...group, triggerEntries: [mine] }), '');
  assert.equal(cue([], { ...group, triggerEntries: [{ ...other, reply: { senderId: '99' } }] }), '');
});

test('私聊回访仅在已有主动唤醒且明确受邀的窗口内提示，拒绝、重复或新消息时不建议打扰', () => {
  const wake = { proactive: true, triggerEntries: [] };
  const options = { allowCare: true };
  const ask = row('晚点问问我面试怎么样', 60);
  assert.match(cue([ask], wake, options), /明确邀请/);
  assert.match(cue([ask, row('好的', 59, { self: true })], wake, options), /明确邀请/);
  assert.equal(cue([ask], wake), '');
  for (const extra of [{ manual: true }, { paced: true }, { moreUnreadDuringRun: true }, { lastMessageAt: now }]) {
    assert.equal(cue([ask], { ...wake, ...extra }, options), '');
  }
  for (const past of [[row(ask.text, 5)], [row(ask.text, 361)], [row('面试好难呀', 45)],
    [ask, row('现在怎么样了？', 40, { self: true })], [ask, row('去吃饭啦', 30)]]) {
    assert.equal(cue(past, wake, options), '');
  }
  assert.match(cue([ask, row('不用问了', 30)], wake, options), /不要主动打扰/);
});

test('暂停回复、只听和不需要建议分开处理，改口后不继续要求沉默', () => {
  const current = (text, props) => cue([], { triggerEntries: [row(text, 0, props)] });
  for (const text of ['先别回，我想一个人待会儿', '等我打完字，先不要回复', '不用回消息了', '先不用回复我啦', '暂时不要发消息哈']) {
    assert.match(current(text), /本轮保持安静/);
  }
  for (const text of ['别回头', '别回拍', '不用回家', '不用回答这道题', '他说先别回', '先别回，算了还是回吧', '“先别回”是什么意思']) {
    assert.equal(current(text), '');
  }
  assert.equal(current('先别回', { reply: { senderId: '111' } }), '');
  assert.match(current('就陪我一会儿吧，不要问我原因'), /听着/);
  assert.match(current('别再追问，好吗'), /听着/);
  assert.match(current('别给我建议哦'), /不需要建议/);
  assert.equal(cue([row('先别回', 3)], { triggerEntries: [row('我说完了')] }), '');
  assert.match(cue([row('先不要回复', 3)], { proactive: true, triggerEntries: [] }), /不要主动打扰/);
});

test('群聊暂停提示仅适用于单独点名自己的本轮请求', () => {
  const group = { chatKey: 'group:12', kind: 'group', selfId: '99' };
  const wait = row('@小星 先别回，我还没贴完', 0, { chatKey: group.chatKey, id: 23, mentionsSelf: true });
  assert.match(cue([], { ...group, triggerEntries: [wait] }), /本轮保持安静/);
  assert.equal(cue([], { ...group, triggerEntries: [{ ...wait, mentionsSelf: false }] }), '');
  assert.equal(cue([], { ...group, triggerEntries: [wait, { ...wait, text: '好了' }] }), '');
});

test('只给明确对自己表达谢意和夸奖的短群消息加接话提醒，不替其他群友应答', () => {
  const group = { chatKey: 'group:12', kind: 'group', selfId: '99' };
  const message = (text, extra = {}) => row(text, 0, { chatKey: group.chatKey, id: 81, mentionsSelf: true, ...extra });
  const run = (...triggerEntries) => cue([], { ...group, triggerEntries });
  for (const text of ['你真的特别贴心！', '多亏你陪我玩', '有你真好', '你的声音好好听']) {
    assert.match(run(message(text)), /具体/);
  }
  for (const text of ['你真棒才怪', '你不够温柔', '他说你很棒', '你觉得它可爱吗？', '我朋友很聪明']) {
    assert.equal(run(message(text)), '');
  }
  assert.equal(run(message('你可爱', { mentionsSelf: false })), '');
  assert.equal(run(message('你很棒'), message('请帮忙')), '');
  assert.match(run(message('你很棒', { mentionsSelf: false, reply: { senderId: '72' } })), /不要替别人/);
});

function groupTurn(text, { target, at = false, labels = [] } = {}) {
  const key = 'group:12';
  const message = row(text, 0, { chatKey: key, id: 88, mentionsSelf: at, reply: target ? { senderId: target } : null });
  return cue([], { chatKey: key, kind: 'group', selfId: '99', triggerEntries: [message] }, { labelsFor: () => labels });
}

test('正文出现机器人名不抢走其他人的引用和点名', () => {
  assert.match(groupTurn('小星说的那个地方你去过吗？', { target: '72', labels: ['提到我'] }), /不要替别人/);
  assert.match(groupTurn('@小晴 小星说你很聪明', { labels: ['艾特别人', '提到我（备注名）'] }), /不要替别人/);
  assert.equal(groupTurn('小星说你很聪明', { labels: ['提到我'] }), '');
  assert.equal(groupTurn('2026年你很棒', { labels: ['提到我'] }), '');
  assert.equal(groupTurn('小星 你觉得呢', { labels: ['提到我'] }), '');
});

test('引用和点名不同人时不替别人接夸奖，也不压掉明确提问', () => {
  assert.match(groupTurn('@小星 你怎么看？', { target: '72', at: true }), /引用.*点名/);
  assert.match(groupTurn('@小晴 你真棒', { target: '99', labels: ['艾特别人'] }), /引用.*点名/);
  assert.equal(groupTurn('先别回', { target: '111' }), '');
});

test('直接回复机器人时可以暂停、恢复或接住具体夸奖', () => {
  assert.match(groupTurn('先别回复呀', { target: '99' }), /本轮保持安静/);
  assert.equal(groupTurn('现在可以回啦', { target: 'self' }), '');
  assert.match(groupTurn('你真的好聪明啊', { target: 'self' }), /具体.*开头/);
  assert.match(groupTurn('@小星 你的声音真好听', { at: true }), /声音/);
  assert.match(groupTurn('@小星 你也太温柔了吧', { at: true }), /只用一句.*当下/);
  assert.equal(groupTurn('@小星 你也太温柔了吧？', { at: true }), '');
  assert.match(groupTurn('你真的很聪明', { labels: ['@我'] }), /聪明/);
  for (const text of ['你的朋友真聪明', '你的猫真可爱', '他夸你真棒', '大家都说你可爱', '你说他觉得你聪明', '你真聪明？']) {
    assert.equal(groupTurn(text, { at: true }), '');
  }
});

test('纯文字转述只对清晰的双人问答提示沉默，追问与点名不受影响', () => {
  for (const text of ['甲：乙你晚上几点到？乙：七点。', '小晴：小周带伞了吗？小周：带了。', '阿白:小周吃了吗? 小周:吃了']) {
    assert.match(groupTurn(text), /两位群友/);
  }
  for (const text of ['问题：今天几点？答案：不知道', '甲：乙来吗？乙：不来。你觉得呢？', '甲：乙在吗？乙：在。帮我分析一下', '甲：乙来吗？乙：你怎么看']) {
    assert.equal(groupTurn(text), '');
  }
  assert.equal(groupTurn('甲：乙来吗？乙：不来。', { at: true }), '');
  assert.equal(groupTurn('甲：乙来吗？乙：不来。', { target: '99' }), '');
});

test('缺地址先澄清，已提供链接、引用、附件或同会话历史时不重复索要', () => {
  const text = '帮我看一下这个视频，截一张给我吧';
  const request = (extra = {}, past = []) => cue(past, { triggerEntries: [row(text, 0, extra)] });
  assert.match(request(), /补发/);
  assert.match(request({}, [row('https://example.org', 2, { chatKey: 'private:222' })]), /补发/);
  assert.match(request({}, [row('https://example.org', 2)]), /实际返回/);
  assert.match(request({ reply: { text: 'BV1zh411i7QC' } }), /实际返回/);
  assert.equal(request({ media: [{ kind: 'video' }] }), '');
  assert.equal(request({ text: '怎么截图发给你' }), '');
  assert.equal(groupTurn(text, { target: '72' }).includes('补发'), false);
  assert.match(groupTurn(text, { at: true }), /补发/);
});

test('回拍、问候和拒绝分开提示', () => {
  const hint = (text) => cue([], { triggerEntries: [row(text)] });
  assert.match(hint('回戳我一下吧'), /文字留空/);
  assert.match(hint('好友拍了拍你，问在吗'), /直接用文字/);
  for (const text of ['不要回拍', '我拍回来了吗', '他说“回拍”']) assert.equal(hint(text), '');
});

test('暂停请求在实际处理前生效，只对本人当前请求生效', () => {
  const priv = (m) => requestedPause({ kind: 'private', chatId: '111', triggerEntries: [m] });
  assert.ok(priv(row('先别回，我还没写完')));
  for (const m of [row('先别回头'), row('他叫我先别回'), row('不用回复', 0, { senderId: '222' }), row('先别回', 0, { reply: { senderId: '111' } })]) assert.equal(priv(m), false);
  const msg = row('@小星 暂时不要回复', 0, { chatKey: 'group:22', mentionsSelf: true });
  const group = (...triggerEntries) => requestedPause({ kind: 'group', chatId: '22', selfId: '9', triggerEntries });
  assert.ok(group(msg));
  assert.ok(group({ ...msg, text: '先别回', mentionsSelf: false, reply: { senderId: '9' } }));
  assert.equal(group({ ...msg, reply: { senderId: '72' } }), false);
  assert.equal(group(msg, { ...msg, text: '现在可以了' }), false);
  assert.equal(group({ ...msg, mentionsSelf: false }), false);
});

test('长对话按同一人更正，缺原题时提问，区分来源和无关地址', () => {
  const ask = (text, past = []) => cue(past, { triggerEntries: [row(text)] });
  assert.match(ask('最后约的几点？', [row('改到下午三点', 5)]), /改口/);
  assert.doesNotMatch(ask('最后约的几点？', [row('改到下午三点', 5, { senderId: '222' })]), /改口/);
  assert.match(groupTurn('甲：看懂了吗？乙：没。@小星 你能解释一下吗？', { at: true }), /原题/);
  const media = '帮我看看这个网页';
  assert.match(ask(media, [row('https://example.org/a', 2), row('https://example.org/b', 1)]), /多条/);
  assert.match(ask(media, [row('https://example.org/a', 18)]), /补发/);
  assert.match(ask(media + ' https://example.org/new', [row('https://example.org/a', 18)]), /实际返回/);
});
