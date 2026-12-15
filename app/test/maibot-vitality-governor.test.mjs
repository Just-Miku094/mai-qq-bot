import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { analyzeGroupSignal, VitalityGovernor, WINDOW_5H_MS } from '../src/maibot/vitality-governor.js';
import { MaiBotHeartFlow } from '../src/maibot/heartflow.js';

test('analyzeGroupSignal dampens @other cross-talk and lone stickers while boosting open questions and media', () => {
  const crossTalk = analyzeGroupSignal([
    { text: '@群友A 明天电脑降价吗', senderId: '2000011', mentionsSelf: false }
  ], { selfId: '9000099' });
  assert.equal(crossTalk.signalKind, 'cross_talk_others');
  assert.ok(crossTalk.signalMult < 0.3, `expected strong dampen, got ${crossTalk.signalMult}`);
  assert.equal(crossTalk.openHookBonus, 0);

  const loneSticker = analyzeGroupSignal([
    { text: '[动画表情]', senderId: '2000011', media: [{ kind: 'image', isSticker: true }] }
  ], { selfId: '9000099' });
  assert.equal(loneSticker.signalKind, 'lone_sticker_or_face');
  assert.ok(loneSticker.signalMult < 0.5);

  const openMediaAndQuestion = analyzeGroupSignal([
    { text: '[图片] 大家看这个壁纸好不好看？', senderId: '2000011', media: [{ kind: 'image', isSticker: false }] },
    { text: '确实挺帅的', senderId: '2000022' }
  ], { selfId: '9000099' });
  assert.equal(openMediaAndQuestion.signalKind, 'open_hook');
  assert.equal(openMediaAndQuestion.signalMult, 1);
  assert.ok(openMediaAndQuestion.openHookBonus >= 18, `expected strong openHookBonus, got ${openMediaAndQuestion.openHookBonus}`);
});

test('VitalityGovernor scales up when rolling 5h quota is abundant, tapers under heavy load, and expires runs older than 5h', () => {
  let clock = 1_800_000_000_000;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-vitality-test-'));
  process.on('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 退出时临时目录可能仍有打开的句柄 */ } });

  const gov = new VitalityGovernor({ dataDir: dir, now: () => clock });
  const qIdle = gov.quotaSnapshot(clock);
  assert.equal(qIdle.mode, 'abundant');
  assert.ok(qIdle.quotaMult > 1.25, `expected abundant mult > 1.25, got ${qIdle.quotaMult}`);

  // Simulate 80 heavy runs in the last 5h -> conserving mode
  for (let i = 0; i < 80; i += 1) {
    gov.recordRun('group:1000011', {
      promptTokens: 50000,
      cachedTokens: 10000,
      completionTokens: 500,
      replied: true,
      now: clock + i * 1000
    });
  }
  clock += 90 * 1000;
  const qBusy = gov.quotaSnapshot(clock);
  assert.equal(qBusy.mode, 'conserving');
  assert.ok(qBusy.quotaMult < 0.85, `expected conserving mult < 0.85, got ${qBusy.quotaMult}`);

  // Advance past 5 hours -> rolling window resets back to abundant!
  clock += WINDOW_5H_MS + 60_000;
  const qRecovered = gov.quotaSnapshot(clock);
  assert.equal(qRecovered.runs5h, 0);
  assert.equal(qRecovered.mode, 'abundant');
  assert.ok(qRecovered.quotaMult > 1.25);
});

test('MaiBotHeartFlow drought curiosity lifts open chatter after skipped batches and resets immediately on bot reply', () => {
  let clock = 1_800_100_000_000;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-hf-drought-'));
  process.on('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 退出时临时目录可能仍有打开的句柄 */ } });

  const hf = new MaiBotHeartFlow({
    dataDir: dir,
    getConfig: () => ({ maibot: { heartflow: { enabled: true, vitalityEnabled: true, minFloorRatio: 0.42 } } }),
    now: () => clock
  });

  hf.observeBotReply('group:1000011', { now: clock });
  clock += 35 * 60_000; // 35 minutes since last bot reply

  // 1) @other cross-talk stays strongly suppressed and does not count as drought
  const crossTalk = hf.previewProbability('group:1000011', {
    baseProbability: 40,
    selfId: '9000099',
    entries: [{ text: '@群友B 明天几点开会', senderId: '2000011' }],
    now: clock
  });
  hf.observeSkippedBatch('group:1000011', {
    entries: [{ text: '@群友B 明天几点开会', senderId: '2000011' }],
    selfId: '9000099',
    now: clock
  });
  assert.ok(crossTalk.probability < 12, `expected @other cross-talk < 12%, got ${crossTalk.probability}`);

  // 2) Record 4 skipped open batches -> drought curiosity builds up
  for (let i = 0; i < 4; i += 1) {
    clock += 60_000;
    hf.observeSkippedBatch('group:1000011', {
      entries: [{ text: '今天番剧更新了没？', senderId: '2000022' }],
      selfId: '9000099',
      now: clock
    });
  }
  const openAfterDrought = hf.previewProbability('group:1000011', {
    baseProbability: 40,
    selfId: '9000099',
    entries: [{ text: '[图片] 刚截了一张超好看的画面', senderId: '2000033', media: [{ kind: 'image', isSticker: false }] }],
    now: clock
  });
  assert.ok(openAfterDrought.probability > 55, `expected boosted open chat prob > 55%, got ${openAfterDrought.probability}`);
  assert.ok(openAfterDrought.vitality.droughtBonus > 0);

  const prompt = hf.formatForPrompt('group:1000011', { now: clock });
  assert.match(prompt, /当前活力与余量节奏/);
  assert.doesNotMatch(prompt, /不强行热场/);

  // 3) Bot replies -> drought resets cleanly to 0
  hf.observeBotReply('group:1000011', { now: clock });
  assert.equal(hf.status(clock).vitality.drought['group:1000011'], undefined);
});

test('analyzeGroupSignal classifies low-signal fillers and closers as lone_sticker_or_face while keeping real short questions as open_hook', () => {
  for (const text of ['喵喵喵', '。。。', '好吧']) {
    const sig = analyzeGroupSignal([{ text, senderId: '2000011' }], { selfId: '9000099' });
    assert.equal(sig.signalKind, 'lone_sticker_or_face', `expected ${text} to be lone_sticker_or_face, got ${sig.signalKind}`);
    assert.ok(sig.signalMult <= 0.35, `expected strong dampen for ${text}, got ${sig.signalMult}`);
  }
  const qSig = analyzeGroupSignal([{ text: '真的吗？', senderId: '2000011' }], { selfId: '9000099' });
  assert.equal(qSig.signalKind, 'open_hook');
  assert.equal(qSig.signalMult, 1);
  assert.ok(qSig.openHookBonus > 0);

  const feedbackSig = analyzeGroupSignal([{ text: '（居然没人评价）', senderId: '2000011' }], { selfId: '9000099' });
  assert.equal(feedbackSig.signalKind, 'open_hook');
  assert.equal(feedbackSig.signalMult, 1);
  assert.ok(feedbackSig.openHookBonus > 0);
});

test('VitalityGovernor dampens late-night quietHours and replaces always-on abundant nudge with consecutive reply restraint', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-vitality-quiet-'));
  process.on('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 退出时临时目录可能仍有打开的句柄 */ } });

  const nightMs = Date.parse('2026-12-11T04:30:00+08:00');
  const dayMs = Date.parse('2026-12-11T14:00:00+08:00');
  const quietHours = { enabled: true, start: '01:30', end: '08:30', mult: 0.25, tz: 'Asia/Shanghai' };

  const hf = new MaiBotHeartFlow({
    dataDir: dir,
    getConfig: () => ({
      maibot: {
        heartflow: {
          enabled: true,
          vitalityEnabled: true,
          halfLifeMinutes: 16,
          minFloorRatio: 0.28,
          maxBoostRatio: 1.55,
          maxProbabilityCap: 52,
          fatigueStartReplies: 2,
          fatiguePenaltyPerReply: 18,
          quietHours
        }
      }
    }),
    now: () => dayMs
  });

  const nightRes = hf.previewProbability('group:1000011', {
    baseProbability: 28,
    selfId: '9000099',
    entries: [{ text: '今天天气还不错', senderId: '2000011' }],
    now: nightMs
  });
  const dayRes = hf.previewProbability('group:1000011', {
    baseProbability: 28,
    selfId: '9000099',
    entries: [{ text: '今天天气还不错', senderId: '2000011' }],
    now: dayMs
  });
  assert.equal(nightRes.vitality.quietMult, 0.25);
  assert.ok(nightRes.probability < 10, `expected late-night prob < 10%, got ${nightRes.probability}`);
  assert.equal(dayRes.vitality.quietMult, 1);
  assert.ok(dayRes.probability > nightRes.probability * 2, `expected day prob > 2x night prob: ${dayRes.probability} vs ${nightRes.probability}`);

  // Normal abundant prompt should NOT nudge "不必端着潜水"
  const normalPrompt = hf.formatForPrompt('group:1000011', { now: dayMs });
  assert.doesNotMatch(normalPrompt, /不必端着潜水/);

  // After 2 consecutive replies -> gentle restraint line appears
  hf.observeBotReply('group:1000011', { now: dayMs });
  hf.observeBotReply('group:1000011', { now: dayMs + 10_000 });
  const streakPrompt = hf.formatForPrompt('group:1000011', { now: dayMs + 20_000 });
  assert.match(streakPrompt, /不抢最后一句话垫底/);
});
