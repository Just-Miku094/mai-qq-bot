import assert from 'node:assert/strict';
import test from 'node:test';
import { projectImpressions } from '../src/memory/hub-decisions.js';

function project(lines, choices = {}, chat = 'group:1', uid = '10') {
  return projectImpressions(chat, uid, lines.map((content, createdAt) => ({ content, createdAt })), choices);
}

test('偏好同义措辞与明确否定按对象比较，保留同结论原文，选择隔离且证据变化失效', () => {
  const lines = ['我很喜欢喝奶茶。', '爱奶茶', '现在不再喜欢奶茶了', '喜欢咖啡'];
  const { conflicts, kept } = project(lines);
  assert.equal(kept.length, 4);
  assert.equal(conflicts.length, 1);
  const [c] = conflicts;
  assert.equal(c.slot, '偏好 · 奶茶');
  assert.deepEqual(c.variants.map((v) => v.value), ['不喜欢', '喜欢', '喜欢']);
  const choices = { [c.id]: c.variants[1].id };
  assert.deepEqual(project(lines, choices).kept.map((e) => e.key), ['我很喜欢喝奶茶', '爱奶茶', '喜欢咖啡']);
  assert.equal(project(lines, choices, 'group:2').kept.length, 4);
  assert.equal(project(lines, choices, 'group:1', '11').kept.length, 4);
  assert.equal(project([...lines, '我讨厌奶茶'], choices).conflicts[0].selected, '');
  assert.equal(project(lines, { [c.id]: c.variants[0].id }).kept.length, 2);
});

test('体检识别生日、惯用手、偏好颜色和称呼，同一字段不同写法不误报', () => {
  for (const [slot, same, opposite] of [
    ['生日', ['生日是03-05', '我的生日：３月５号', '出生日期为2001年3月5日'], '生日在4月1日'],
    ['惯用手', ['惯用手是左手', '我是左撇子', '习惯用左手'], '惯用右手'],
    ['最喜欢的颜色', ['最喜欢的颜色是蓝色', '我最爱的颜色是蓝'], '最喜欢的颜色为绿色'],
    ['常住地', ['常住地是长沙', '我目前常住在长沙市'], '常住城市是武汉'],
    ['首选称呼', ['首选称呼是小松', '首选称呼：小松'], '首选称呼为小风']
  ]) {
    assert.equal(project(same).conflicts.length, 0);
    const [group] = project([...same, opposite]).conflicts;
    assert.equal(group.slot, slot);
    assert.equal(group.variants.length, same.length + 1);
  }
});

test('历史、转述、疑问、合取、双重否定与无效日期均不用于冲突选择', () => {
  const variants = ['以前喜欢香菜', '她喜欢香菜', '可能喜欢香菜', '喜欢香菜吗？', '喜欢香菜但不吃',
    '喜欢香菜和芒果', '不讨厌香菜', '不是不喜欢香菜', '我不太喜欢香菜', '喜欢看香菜',
    '有时喜欢香菜', '不喜欢香菜的人', '据说喜欢香菜', '喜欢香菜\n也喜欢苹果'];
  for (const item of variants) {
    for (const base of ['喜欢香菜', '讨厌香菜']) assert.equal(project([base, item]).conflicts.length, 0, item);
  }
  assert.equal(project(['小松喜欢香菜', '小松不爱香菜']).conflicts.length, 1);
  assert.equal(project(['生日是02-28', '生日是2025-02-29', '生日是农历3月1号', '生日是13月1号']).conflicts.length, 0);
});

test('只对明确同一喜好的时间转折提取现状，不将过去或他人的说法当作现状', () => {
  for (const transition of ['以前喜欢喝咖啡，现在不喜欢了', '我曾经很喜欢咖啡，但现在讨厌咖啡', '原来爱咖啡；如今不再爱了']) {
    const [c] = project(['喜欢咖啡', transition]).conflicts;
    assert.equal(c.slot, '偏好 · 咖啡');
    assert.equal(c.variants[0].value, '不喜欢');
    assert.equal(c.variants[0].content, transition);
  }
  assert.equal(project(['不喜欢香菜', '以前不喜欢香菜，现在喜欢了']).conflicts.length, 1);
  for (const text of ['以前喜欢咖啡，现在不喜欢奶茶', '以前喜欢咖啡，现在好像不喜欢了',
    '以前喜欢咖啡，现在他不喜欢咖啡', '以前喜欢咖啡，现在不喜欢了？', '以前他喜欢咖啡，现在不喜欢了',
    '以前喜欢咖啡，现在不太喜欢了', '以前喜欢咖啡，现在不喜欢了，明天再说']) {
    assert.equal(project(['喜欢咖啡', '喜欢奶茶', text]).conflicts.length, 0, text);
  }
});
