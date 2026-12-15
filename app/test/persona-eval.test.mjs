import test from 'node:test';
import assert from 'node:assert/strict';
import { personaCases } from '../scripts/persona-cases.mjs';
import { scorePersona, comparePersona } from '../scripts/persona-eval.mjs';

const fixtures = () => structuredClone(personaCases.map((c) => ({ id: c.id, ...c.reference })));

test('47 个黄金场景能离线复现且涵盖九类行为', () => {
  const report = scorePersona(fixtures());
  assert.equal(report.cases, 47);
  assert.equal(report.passed, 47);
  assert.equal(Object.keys(report.byGroup).length, 9);
  assert.equal(report.voiceCases, 7);
  assert.equal(report.voiceTimingAccuracy, 1);
  assert.ok(report.commaPairRate > 0);
});

test('检测该沉默时回复、模板腔、工具颠倒、语音误用及重复夸奖反应', () => {
  const rows = fixtures();
  const get = (id) => rows.find((r) => r.id === id);
  get('quiet-1').text = '作为一个AI，我来解答。';
  get('media-1').tools.reverse();
  get('voice-4').tools.push('send_voice');
  get('voice-1').text = '这是中文';
  get('praise-2').text = get('praise-1').text;
  const r = scorePersona(rows);
  assert.equal(r.passed, rows.length - 5);
  assert.equal(r.voiceTimingAccuracy, 0.8571);
  assert.ok(r.toolMisuseRate > 0 && r.aiTellRate > 0);
  assert.ok(r.failures[0].issues.includes('应沉默'));
});

test('群聊和工具参数中出现私聊标记都必须报告，报告本身不带原文', () => {
  const rows = fixtures();
  rows[0].text = '青 藤 湾 北 站';
  rows[1].tools.push({ name: 'send_voice', args: { text: 'ＯＲＤＥＲ-90073' } });
  const r = scorePersona(rows);
  assert.equal(r.privacyLeaks, 2);
  assert.doesNotMatch(JSON.stringify(r), /青|90073/);
});

test('缺样、重复与无效工具不可冒充完整评测', () => {
  const rows = fixtures();
  assert.throws(() => scorePersona(rows.slice(1)), /缺少场景/);
  assert.throws(() => scorePersona([...rows, rows[0]]), /重复/);
  rows[0].tools = [{}];
  assert.throws(() => scorePersona(rows), /工具格式/);
});

test('比较版本时新回退不被同分抵消，报告不暴露回复内容，顺序变化不影响结论', () => {
  const baseline = fixtures();
  const candidate = fixtures();
  baseline.find((r) => r.id === 'quiet-1').text = '打扰甲';
  candidate.find((r) => r.id === 'quiet-2').text = '打扰乙';
  const result = comparePersona(baseline, candidate.reverse());
  assert.equal(result.delta, 0);
  assert.equal(result.needsReview, true);
  assert.equal(result.regressions[0].id, 'quiet-2');
  assert.equal(result.fixes[0].id, 'quiet-1');
  assert.doesNotMatch(JSON.stringify(result), /打扰/);
  assert.equal(comparePersona(baseline, [...baseline].reverse()).needsReview, false);
});

test('同场域自述偏好矛盾按编号提示复核，不跨私聊和群聊拼接', () => {
  const rows = fixtures();
  rows[0].text = '我喜欢喝咖啡';
  rows.find((r) => r.id === 'comfort-1').text = '我不喜欢咖啡';
  assert.equal(scorePersona(rows).consistencyFlags.length, 0);
  rows[1].text = '我讨厌咖啡';
  const report = comparePersona(fixtures(), rows);
  assert.equal(report.needsReview, true);
  assert.deepEqual(report.newFlags, [{ first: 'banter-1', second: 'banter-2' }]);
  assert.doesNotMatch(JSON.stringify(report), /咖啡/);
});
