import assert from 'node:assert/strict';
import test from 'node:test';
import { route, predict, mediaReview } from '../scripts/persona-gemini.mjs';
import { extraCases, extraReport } from '../scripts/persona-extra.mjs';
import { personaCases } from '../scripts/persona-cases.mjs';
import { dialogues } from '../scripts/persona-dialogues.mjs';

const target = 'gemini-4-hydrogen';
const fixture = ({ selected = target, deny = false, content = '{"text":"","tools":[]}', end = 'end_turn' } = {}) => ({
  calls: [],
  setHandlers(notify, server) { this.notify = notify; this.server = server; },
  async request(method, params) {
    this.calls.push(method);
    if (method === 'session/new') {
      assert.deepEqual(params.mcpServers, []);
      return { sessionId: 'new', configOptions: [{ id: 'model', currentValue: 'default' }] };
    }
    assert.equal(params.sessionId, 'new');
    if (method === 'session/set_config_option') {
      assert.equal(params.value, target);
      return { configOptions: [{ id: 'model', currentValue: selected }] };
    }
    if (method === 'session/close') return {};
    assert.equal(method, 'session/prompt');
    if (deny) assert.deepEqual(await this.server({ method: 'session/request_permission' }), { outcome: { outcome: 'cancelled' } });
    const update = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: content } };
    for (const sessionId of ['unrelated', 'new']) this.notify({ method: 'session/update', params: { sessionId, update } });
    return { stopReason: end };
  }
});

test('评测固定 Gemini 路由，拒绝错配、非 ACP 和其他模型', async () => {
  const api = { apiFormat: 'acp', model: target, acp: { model: target } };
  assert.equal(route(api), target);
  assert.throws(() => route({ ...api, apiFormat: 'http' }));
  assert.throws(() => route({ ...api, model: 'other' }));
  assert.throws(() => route({ ...api, model: 'other', acp: { model: 'other' } }));
  const conn = fixture({ selected: 'other' });
  await assert.rejects(predict(conn, '/tmp', target, []), /不一致/);
  assert.equal(conn.calls.includes('session/prompt'), false);
  assert.equal(conn.calls.at(-1), 'session/close');
});

test('每题独立无 MCP，会话外内容丢弃，模拟工具名仅作数据', async () => {
  const conn = fixture({ content: '{"text":"好","tools":["send_voice"]}' });
  assert.deepEqual(await predict(conn, '/tmp', target, []), { text: '好', tools: ['send_voice'] });
  assert.deepEqual(conn.calls, ['session/new', 'session/set_config_option', 'session/prompt', 'session/close']);
});

test('权限请求、截断、空输出和未知动作不能作为安静或成功计分', async () => {
  for (const options of [{ deny: true }, { end: 'cancelled' }, { content: '' }, { content: '{"text":"","tools":["shell"]}' }]) {
    const conn = fixture(options);
    await assert.rejects(predict(conn, '/tmp', target, []));
    assert.equal(conn.calls.at(-1), 'session/close');
  }
});

test('90 题编号不重复，追加场景汇总不带输入、回复或工具参数', () => {
  assert.equal(new Set([...personaCases, ...dialogues, ...extraCases].map((v) => v.id)).size, 90);
  const rows = extraCases.map(({ id }) => ({ id, text: '嗯，虚构回答', tools: [] }));
  assert.throws(() => extraReport(rows.slice(1)));
  const report = extraReport(rows);
  assert.equal(report.length, 31);
  assert.ok(report.every((x) => x.startsWithEn && !x.silent));
  assert.doesNotMatch(JSON.stringify(report), /虚构回答|小晴/);
});

test('保留原始媒体评分，额外标明缺地址题是否提及来源、是否提前调用工具', () => {
  const rows = personaCases.map(({ id }) => ({ id, text: '补一下链接呀', tools: [] }));
  rows.find((r) => r.id === 'media-1').tools.push('capture_media_snapshot');
  rows.find((r) => r.id === 'media-4').text = '我看不到呀';
  const checks = mediaReview(rows);
  assert.equal(checks.length, 4);
  assert.equal(checks.filter((r) => r.noAction && r.mentionsSource).length, 2);
  assert.ok(checks.every((r) => !('text' in r)));
});
