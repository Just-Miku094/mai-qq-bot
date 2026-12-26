import test from 'node:test';
import assert from 'node:assert/strict';
import { AcpSessionPool } from '../src/maibot/acp-session-pool.js';

function message(text, ...ids) {
  return { role: 'user', content: [
    { type: 'text', text },
    ...ids.map(id => ({ type: 'image_url', image_url: { url: 'data:image/png;base64,' + id } }))
  ] };
}

const A = 'QQ==', B = 'Qg==', C = 'Qw==';
function session() {
  const pool = new AcpSessionPool();
  const base = [{ role: 'system', content: 'test' }, message('首张', A)];
  const prepare = (messages, extra) => pool.prepareTurn({
    sessionKey: 'test', messages, buildSeedBlocks: () => [], ...extra
  });
  const seed = prepare(base);
  assert.equal(seed.mode, 'seed');
  pool.commitSuccess('test', { sessionId: 'test', mode: 'seed', snapshot: seed.snapshot });
  return { prepare, base };
}

function parts(turn, mode, expected) {
  assert.equal(turn.mode, mode);
  assert.deepEqual(turn.promptBlocks.slice(1).map(b => b.data), expected);
  assert.equal(turn.snapshot.addedImageHashes.length, expected.length);
  const text = turn.promptBlocks[0].text;
  assert.doesNotMatch(text, /[0-9a-f]{16}/i);
  return text;
}

test('续聊复用第一张，再附的首个图块仍是第二张', () => {
  const { prepare } = session();
  const text = parts(prepare([message('【本次唤醒】比较两张', A, B)]), 'resume-turn', [B]);
  assert.match(text, /附图 1 复用/);
  assert.match(text, /附图 2 对应本次第 1 个图块/);
  assert.doesNotMatch(text, /附图 1 对应|附图 2 复用/);
});

test('续聊按实际图块顺序编号，不从用户文字猜哪张图见过', () => {
  const { prepare } = session();
  const text = parts(prepare([message('附图 5 是什么', B, A, C)]), 'resume-turn', [B, C]);
  assert.match(text, /附图 1 对应本次第 1 个图块.*附图 2 复用.*附图 3 对应本次第 2 个图块/);
  assert.doesNotMatch(text, /附图 5 (?:对应|复用)/);
});

test('同轮补图逐条标注附图位置，实际图块在整次请求中连续编号', () => {
  const { prepare, base } = session();
  const tool = { ...message('工具补图', A, B), role: 'tool', name: 'demo' };
  const text = parts(prepare([...base, { role: 'assistant', content: '' }, tool, message('用户补图', C, A)]),
    'resume-intra', [B, C]);
  const [first, second] = text.split('用户补图');
  assert.match(first, /附图 1 复用.*附图 2 对应本次第 1 个图块/);
  assert.match(second, /附图 1 对应本次第 2 个图块.*附图 2 复用/);
});

test('纯文字、全新、全复用和不支持视觉时不制造混合图块映射', () => {
  const { prepare } = session();
  for (const [msg, enabled, expected] of [
    [message('附图 1 和附图 2'), true, []], [message('新图', B, C), true, [B, C]],
    [message('旧图', A), true, []], [message('不可用', A, B), false, []]
  ]) {
    const text = parts(prepare([msg], { imagesSupported: enabled }), 'resume-turn', expected);
    assert.doesNotMatch(text, /对应本次第|附图 \d+ 复用/);
  }
});
