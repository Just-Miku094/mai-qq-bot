import test from 'node:test';
import assert from 'node:assert/strict';
import { withTrace } from '../src/core/logger.js';
import { decisionTrace, timedPhase, traceCache, traceDecision, traceExpression, traceReceipt, traceStickerCandidates, traceWeight, withDecisionTrace } from '../src/core/decision-trace.js';
import { buildDecisionSnapshot } from '../src/core/decision-explanation.js';

test('并发批次不串线，缓存与权重独立，正文和工具参数不落盘', async () => {
  const results = await Promise.all([1, 2].map((n) => withTrace('batch' + n, () => withDecisionTrace(Date.now() - 250, async () => {
    traceWeight({ base: n, name: 17, text: '不可记录' });
    traceDecision();
    traceWeight({ base: 600 });
    traceCache('pool', n === 1);
    traceCache('session', false);
    await timedPhase('model', async () => ({ content: '不可记录' }));
    await timedPhase('voice', async () => ({ isError: true }));
    return buildDecisionSnapshot({}).waterfall;
  }))));
  for (const [i, row] of results.entries()) {
    assert.equal(row.id, 'batch' + (i + 1));
    assert.deepEqual(row.pool, [1 - i, 1]);
    assert.deepEqual(row.session, [0, 1]);
    assert.deepEqual(row.weights, { base: i + 1 });
    assert.deepEqual(row.spans.map((s) => s.phase), ['debounce', 'decision', 'model', 'voice']);
    assert.ok(row.spans.at(-1).failed);
    assert.ok(row.total >= 250);
    assert.doesNotMatch(JSON.stringify(row), /不可记录/);
  }
  assert.deepEqual(decisionTrace(), {});
});

test('表达只在本轮核对推荐和发送，旧快照不变且不落图号、正文和未知字段', async () => {
  const rows = await Promise.all([true, false].map(match => withDecisionTrace(null, async () => {
    traceExpression({ stickers: true, tts: true, hint: true, text: '秘密' });
    traceStickerCandidates([{ id: match ? '图号A' : '图号B' }, { id: '图号C' }, { id: '图号D' }]);
    const before = decisionTrace().waterfall;
    await Promise.resolve();
    traceReceipt('stickerSent', '图号A');
    traceReceipt('stickerSent', '图号D');
    traceReceipt('秘密');
    assert.deepEqual(before.expression, { voice: 'hint', stickers: true, candidates: 2 });
    return decisionTrace().waterfall;
  })));
  assert.equal(rows[0].expression.matched, true);
  assert.equal(rows[1].expression.matched, undefined);
  assert.ok(rows.every(row => row.expression.stickerSent));
  assert.doesNotMatch(JSON.stringify(rows), /图号|秘密/);
  assert.deepEqual(decisionTrace(), {});
});

test('语音冷却、偏好、工具可用和暂停分别记录', () => {
  for (const [opts, expected] of [
    [{ textPreferred: true, coolingDown: true }, 'text'], [{ coolingDown: true }, 'cooldown'],
    [{ discussion: true, hint: true }, 'discussion'], [{ textPreferred: true, discussion: true }, 'text'],
    [{ tts: true }, 'available'], [{ nativeVoice: true }, 'native'], [{}, 'off']
  ]) {
    withDecisionTrace(null, () => {
      traceExpression(opts);
      assert.equal(decisionTrace().waterfall.expression.voice, expected);
    });
  }
  withDecisionTrace(null, () => {
    traceExpression({ paused: true });
    traceReceipt('voiceSent');
    assert.deepEqual(decisionTrace().waterfall.expression, { paused: true });
  });
});

test('没有上下文兼容旧快照，有界瀑布保留原异常', async () => {
  assert.equal(buildDecisionSnapshot({}).waterfall, undefined);
  await withDecisionTrace(null, async () => {
    traceDecision();
    const error = new Error('private');
    await assert.rejects(timedPhase('tool', async () => { throw error; }), (e) => e === error);
    for (let i = 0; i < 60; i++) await timedPhase('tool', async () => true);
    const w = decisionTrace().waterfall;
    assert.equal(w.spans.length, 48);
    assert.equal(w.dropped, 14);
    assert.doesNotMatch(JSON.stringify(w), /private/);
  });
});
