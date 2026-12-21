import test from 'node:test';
import assert from 'node:assert/strict';
import { HEARTFLOW_DEFAULTS, MaiBotHeartFlow, buildAttentionDriftPrompt, normalizeHeartFlowConfig } from '../src/maibot/heartflow.js';

test('HeartFlow lowers probability when chat is cold and boosts on momentum & interest', () => {
  let clock = 1_700_000_000_000;
  const hf = new MaiBotHeartFlow({
    getConfig: () => ({ maibot: { heartflow: { enabled: true } }, lifeFeed: { extraKeywords: ['鸣潮', '星铁'] } }),
    now: () => clock
  });

  // Cold chat after 2 hours of silence -> significantly lower than 48.5%
  hf.observeIncoming('group:100', { entries: [{ text: '嗯' }], now: clock });
  clock += 120 * 60 * 1000;
  const cold = hf.evaluateProbability('group:100', { baseProbability: 48.5, entries: [{ text: '普通消息' }], now: clock });
  assert.ok(cold.probability < 30, `expected cold prob < 30, got ${cold.probability}`);
  assert.equal(cold.stateLabel, '淡出安静');

  // Bot just replied + user replies immediately with an interest keyword -> lively boost!
  hf.observeBotReply('group:100', { now: clock });
  clock += 20 * 1000;
  const hot = hf.evaluateProbability('group:100', { baseProbability: 48.5, entries: [{ text: '鸣潮新版本太帅了' }], now: clock });
  assert.ok(hot.probability > 60, `expected hot prob > 60, got ${hot.probability}`);
  assert.deepEqual(hot.interestHits, ['鸣潮']);
  assert.equal(hot.stateLabel, '专注连聊');

  // Consecutive reply fatigue dampens spam
  hf.observeBotReply('group:100', { now: clock });
  hf.observeBotReply('group:100', { now: clock });
  hf.observeBotReply('group:100', { now: clock });
  hf.observeBotReply('group:100', { now: clock });
  const fatigued = hf.evaluateProbability('group:100', { baseProbability: 48.5, entries: [{ text: '哈哈' }], now: clock });
  assert.ok(fatigued.probability < hot.probability, `expected fatigue to lower prob: ${fatigued.probability} < ${hot.probability}`);
});

test('HeartFlow respects 0% and 100% slider boundaries and builds Attention Drift prompt', () => {
  const hf = new MaiBotHeartFlow({ getConfig: () => ({ maibot: { heartflow: { enabled: true, driftLevel: 'scattered' } } }) });
  assert.equal(hf.evaluateProbability('group:1', { baseProbability: 0 }).probability, 0);
  assert.equal(hf.evaluateProbability('group:1', { baseProbability: 100 }).probability, 100);
  const prompt = buildAttentionDriftPrompt({ driftEnabled: true, driftLevel: 'scattered', anchorPolicy: 'balanced' }, { focus: 0.8 });
  assert.match(prompt, /心流与注意力漂移风格/);
  assert.match(prompt, /明显发散/);
  assert.match(prompt, /专注连聊/);
});
test('Drift defaults to off for new configurations and preserves explicit preferences', async () => {
  const { DEFAULT_CONFIG } = await import('../src/core/config-defaults.js');
  assert.equal(DEFAULT_CONFIG.maibot.heartflow.driftEnabled, false);
  assert.equal(HEARTFLOW_DEFAULTS.driftEnabled, false);
  assert.equal(normalizeHeartFlowConfig({}).driftEnabled, false);
  assert.equal(buildAttentionDriftPrompt({}), '');
  assert.equal(buildAttentionDriftPrompt({ driftEnabled: false }), '');
  assert.match(buildAttentionDriftPrompt({ driftEnabled: true }), /心流与注意力漂移风格/);
});

test('Frequent group replies still produce a pause hint without attention drift', () => {
  const opts = { enabled: true, driftEnabled: false, vitalityEnabled: true };
  const flow = new MaiBotHeartFlow({ getConfig: () => ({ maibot: { heartflow: opts } }) });
  const key = 'group:100';
  assert.equal(flow.formatForPrompt(key), '');
  flow.observeBotReply(key);
  flow.observeBotReply(key);
  const hint = flow.formatForPrompt(key);
  assert.match(hint, /连着接过话/);
  assert.doesNotMatch(hint, /MaiSaka|心流与注意力漂移风格/);
  assert.equal(flow.formatForPrompt('private:100'), '');
  opts.driftEnabled = true;
  assert.match(flow.formatForPrompt(key), /心流与注意力漂移风格/);
  assert.match(flow.formatForPrompt(key), /连着接过话/);
  opts.enabled = false;
  assert.equal(flow.formatForPrompt(key), '');
  opts.enabled = true;
  opts.vitalityEnabled = opts.driftEnabled = false;
  assert.equal(flow.formatForPrompt(key), '');
});
