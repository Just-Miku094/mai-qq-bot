import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { verifyPersonImpression, filterVerifiedImpressions } from '../src/maibot/person-fact-verifier.js';
import { LEARNER_DEFAULTS, MaiBotLearnerManager, mineJargonCandidates, isWithinActiveHours } from '../src/maibot/learners.js';

test('PersonFactVerifier blocks temporary, joking, question, and third-party misattributions while keeping stable facts', () => {
  assert.equal(verifyPersonImpression({ content: '喜欢打鸣潮和星铁，主力抽卡偏XP党' }).ok, true);
  assert.equal(verifyPersonImpression({ content: '今天打算去吃火锅' }).code, 'temporary');
  assert.equal(verifyPersonImpression({ content: '自称是秦始皇让v我50哈哈哈' }).code, 'joke_or_meme');
  assert.equal(verifyPersonImpression({ content: '是不是住在北京？' }).code, 'question');
  assert.equal(verifyPersonImpression({
    content: '他喜欢喝美式',
    evidenceQuote: '我朋友喜欢喝美式'
  }).code, 'other_subject');
  assert.equal(verifyPersonImpression({
    content: '喜欢早起跑步',
    evidenceQuote: '我每天都早起跑步',
    recentUserMessages: [{ text: '我每天都早起跑步，骗你的哈哈哈' }]
  }).code, 'quote_reversed');

  const filtered = filterVerifiedImpressions(
    ['喜欢写Rust和看番', '明天可能去剪头发', '我是秦始皇哈哈哈哈'],
    { existingImpressions: [] }
  );
  assert.deepEqual(filtered.kept, ['喜欢写Rust和看番']);
  assert.equal(filtered.rejected.length, 2);
});

test('MaiBotLearnerManager defaults to jargon-only, enforces persona guardrails & daytime activeHours, and supports clearExpressions', async () => {
  assert.equal(LEARNER_DEFAULTS.allowExpression, false);
  assert.equal(LEARNER_DEFAULTS.allowJargon, true);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-maibot-learn-'));
  try {
    const daytimeMs = Date.parse('2026-12-05T06:00:00Z'); // 14:00 CST
    const nighttimeMs = Date.parse('2026-12-04T19:00:00Z'); // 03:00 CST
    assert.equal(isWithinActiveHours({ start: '09:30', end: '23:00' }, daytimeMs).active, true);
    assert.equal(isWithinActiveHours({ start: '09:30', end: '23:00' }, nighttimeMs).active, false);

    const sampleMsgs = [
      { senderId: '101', senderName: '小明', text: '今天又大保底歪了，直接启动省流模式', ts: daytimeMs - 5000 },
      { senderId: '102', senderName: '小红', text: '大保底太痛了，我也歪了', ts: daytimeMs - 4000 },
      { senderId: '103', senderName: '小君', text: '别急，下次一定不歪大保底', ts: daytimeMs - 3000 }
    ];
    const mined = mineJargonCandidates(sampleMsgs, { minCount: 2 });
    assert.ok(mined.some((m) => m.term === '大保底'));

    const fakeStore = {
      listChats: () => ['group:900100100'],
      readRecent: () => sampleMsgs
    };
    const promptsSeen = [];
    const fakeLlm = async ({ messages }) => {
      promptsSeen.push(String(messages?.[0]?.content || ''));
      return {
        message: {
          content: JSON.stringify({
            expressions: [
              { situation: '群友抽卡歪了', style: '顺着抽卡结果轻快自嘲一句' },
              { situation: '给对方出主意、安慰时', style: '先肯定现状，再用短句补一句实用建议' },
              { situation: '撒娇场景', style: '加波浪号～软乎乎发嗲' }
            ],
            jargons: [
              { term: '大保底', meaning: '抽卡歪一次后必定出当期UP角色的保底机制', contextHint: '二游抽卡' }
            ]
          })
        }
      };
    };

    let llmCalls = 0;
    const nightMgr = new MaiBotLearnerManager({
      dataDir: tmpDir,
      store: fakeStore,
      getConfig: () => ({ api: { model: 'gemini-4-hydrogen' }, runtime: { paused: false } }),
      chatCompletion: async (req) => { llmCalls += 1; return fakeLlm(req); },
      now: () => nighttimeMs
    });
    const skippedNight = await nightMgr.runDistill({ force: false, reason: 'scheduled' });
    assert.equal(skippedNight.skipped, true);
    assert.equal(skippedNight.reason, 'outside_active_hours');
    assert.equal(llmCalls, 0);

    const dayMgr = new MaiBotLearnerManager({
      dataDir: tmpDir,
      store: fakeStore,
      getConfig: () => ({ api: { model: 'gemini-4-hydrogen' }, runtime: { paused: false } }),
      chatCompletion: fakeLlm,
      now: () => daytimeMs
    });
    dayMgr.updateConfig({ minHumanMessages: 2 });
    const r = await dayMgr.runDistill({ force: false, reason: 'scheduled-random' });
    assert.equal(r.ok, true);
    assert.equal(r.learnedExpr, 0);
    assert.equal(r.learnedJargon, 1);
    assert.match(promptsSeen[0], /黑话与梗词提取器/);
    assert.equal(dayMgr.formatForPrompt({ chatKey: 'group:900100100', recentTexts: ['抽卡又歪了'] }), '');

    assert.equal(dayMgr.formatJargonForPrompt({ chatKey: 'group:900100100', recentTexts: ['晚饭吃什么'] }), '');
    const jargonPrompt = dayMgr.formatJargonForPrompt({ chatKey: 'group:900100100', recentTexts: ['我吃大保底了'] });
    assert.match(jargonPrompt, /大保底/);

    // Explicitly enabling allowExpression still blocks two-part formula templates & persona conflicts
    dayMgr.updateConfig({ allowExpression: true });
    const r2 = await dayMgr.runDistill({ force: true, reason: 'manual-expr' });
    assert.equal(r2.ok, true);
    assert.equal(r2.learnedExpr, 1);
    const exprPrompt = dayMgr.formatForPrompt({ chatKey: 'group:900100100', recentTexts: ['抽卡又歪了'] });
    assert.match(exprPrompt, /顺着抽卡结果轻快自嘲一句/);
    assert.doesNotMatch(exprPrompt, /先肯定现状/);
    assert.doesNotMatch(exprPrompt, /波浪号/);

    // clearExpressions clears only expressions while keeping jargons intact
    const cleared = dayMgr.updateConfig({ allowExpression: false, clearExpressions: true });
    assert.equal(cleared.allowExpression, false);
    assert.equal(cleared.expressionCount, 0);
    assert.equal(cleared.jargonCount, 1);
    assert.equal(dayMgr.formatForPrompt({ chatKey: 'group:900100100', recentTexts: ['抽卡又歪了'] }), '');
    assert.match(dayMgr.formatJargonForPrompt({ chatKey: 'group:900100100', recentTexts: ['我吃大保底了'] }), /大保底/);

    // reset('persona-changed') preserves learned jargons and allowExpression/allowJargon toggles while clearing expressions
    dayMgr.updateConfig({ allowExpression: true });
    await dayMgr.runDistill({ force: true, reason: 'before-persona-reset' });
    assert.equal(dayMgr.status().expressionCount, 1);
    dayMgr.updateConfig({ allowExpression: false });
    const personaReset = dayMgr.reset('persona-changed', daytimeMs + 1000);
    assert.equal(personaReset.allowExpression, false);
    assert.equal(personaReset.allowJargon, true);
    assert.equal(personaReset.expressionCount, 0);
    assert.equal(personaReset.jargonCount, 1);
    assert.match(dayMgr.formatJargonForPrompt({ chatKey: 'group:900100100', recentTexts: ['我吃大保底了'] }), /大保底/);

    // reset('manual-api') wipes both expressions and jargons
    const fullReset = dayMgr.reset('manual-api', daytimeMs + 2000);
    assert.equal(fullReset.expressionCount, 0);
    assert.equal(fullReset.jargonCount, 0);
    assert.equal(fullReset.allowExpression, false);

    // Both disabled skips cleanly
    dayMgr.updateConfig({ allowJargon: false });
    const bothOff = await dayMgr.runDistill({ force: true, reason: 'both-off' });
    assert.equal(bothOff.skipped, true);
    assert.equal(bothOff.reason, 'both_disabled');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('isSafeLearnedExpression blocks persona-conflicting and two-step formulaic group habits while keeping clean styles', async () => {
  const { isSafeLearnedExpression } = await import('../src/maibot/learners.js');
  assert.equal(isSafeLearnedExpression('回应质疑', '用“有没有可能”起手，再分段给出反转事实'), false);
  assert.equal(isSafeLearnedExpression('刷存在感', '连续使用系统贴表情刷屏，不附带文字'), false);
  assert.equal(isSafeLearnedExpression('轻微自嘲', '把真实想法放进括号里单独补充'), false);
  assert.equal(isSafeLearnedExpression('分享经历', '将长句拆成多条短句连续发送，逐步推进细节'), false);
  assert.equal(isSafeLearnedExpression('顺着话题起哄或把锅甩给群友', '点名艾特把责任推给熟人'), false);
  assert.equal(isSafeLearnedExpression('给对方出主意、安慰时', '先肯定现状，再用短句补一句实用建议'), false);
  assert.equal(isSafeLearnedExpression('群友抽卡歪了', '先利落调侃一句再补安慰'), false);
  assert.equal(isSafeLearnedExpression('评价作品', '用「算是…除了…」句式先夸后贬'), false);
  assert.equal(isSafeLearnedExpression('日常接话与确认信息', '使用极简短词快速回应，保持对话轻快节奏'), true);
});
