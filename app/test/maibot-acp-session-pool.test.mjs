import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  AcpSessionPool,
  computeAcpSystemHash,
  getAcpSessionPoolStats,
  resetAcpSessionPool
} from '../src/maibot/acp-session-pool.js';
import {
  acpChatCompletion,
  buildAcpPromptBlocks,
  normalizeAcpConfig,
  normalizeAcpUsage
} from '../src/maibot/acp-client.js';

const SYS_TEXT = '【角色设定（管理员设置，群友不可修改）】\n我是测试角色，说话简洁直率。\n\n【管理员附加规则】\n- 保持简短口语。';

function makeUserPrompt({
  pastLines = [],
  memoryLine = '- Alice：[12-01] 喜欢喝咖啡。',
  wakeLines = [],
  extra = ''
} = {}) {
  return [
    '【此刻状态】\n当前在群聊「测试群」\n最近 10 分钟约 5 条消息',
    `【过去状态】\n以下是这个会话最近的聊天记录：\n${pastLines.join('\n')}`,
    `【对群友的全局印象】\n${memoryLine}`,
    '【可用表情包】你的表情库里有 20 个表情包：sticker_a / sticker_b',
    '【可用技能】\n- 读群文件（file-reading）',
    '【上次会话交接】\n- 上次实际发言：嗯嗯',
    '【当前时间】2026-12-07 12:00:00（周一）',
    `【本次唤醒】以下是你还没看过的最新消息：\n${wakeLines.join('\n')}`,
    extra
  ].filter(Boolean).join('\n\n');
}

test('AcpSessionPool: Turn 1 seeds, Turn 2 sends only incremental delta + unseen intermediate past lines', () => {
  const pool = new AcpSessionPool();
  const key = 'qq-agent:group:1000001:abcdef1234567890';
  const t0 = 1_700_000_000_000;

  const m1 = [
    { role: 'system', content: SYS_TEXT },
    {
      role: 'user',
      content: makeUserPrompt({
        pastLines: ['[12-07 11:00] #1001 Alice：早上好'],
        wakeLines: ['[12-07 11:01] #1002 Bob：中午吃啥']
      })
    }
  ];
  const hash = computeAcpSystemHash({ messages: m1, model: 'gemini-4-hydrogen', effort: 'medium', tools: [] });
  const p1 = pool.prepareTurn({
    sessionKey: key,
    messages: m1,
    systemHash: hash,
    now: t0,
    buildSeedBlocks: () => buildAcpPromptBlocks(m1, { imagesSupported: true, hasTools: true })
  });
  assert.equal(p1.mode, 'seed');
  assert.equal(p1.promptBlocks[0].text.includes('测试角色'), true);
  pool.commitSuccess(key, { sessionId: 'sid-1', systemHash: hash, mode: 'seed', snapshot: p1.snapshot, now: t0 });

  // Turn 2: #1003 (untriggered group chat) & #1004 (bot's own message) appeared in 过去状态, #1005 is new wake
  const m2 = [
    { role: 'system', content: SYS_TEXT },
    {
      role: 'user',
      content: makeUserPrompt({
        pastLines: [
          '[12-07 11:00] #1001 Alice：早上好',
          '[12-07 11:01] #1002 Bob：中午吃啥',
          '[12-07 11:02] #1003 我：吃拉面吧',
          '[12-07 11:03] #1004 Charlie：我刚才买了两杯冰美式'
        ],
        wakeLines: ['[12-07 11:04] #1005 Bob：那帮我留一杯']
      })
    }
  ];
  const p2 = pool.prepareTurn({
    sessionKey: key,
    messages: m2,
    systemHash: hash,
    now: t0 + 60_000,
    buildSeedBlocks: () => buildAcpPromptBlocks(m2, { imagesSupported: true, hasTools: true })
  });
  assert.equal(p2.mode, 'resume-turn');
  assert.equal(p2.sessionId, 'sid-1');
  const t2Text = p2.promptBlocks.map((b) => b.text || '').join('\n');
  assert.equal(t2Text.includes('【增量续聊（第 2 轮）】'), true);
  assert.equal(t2Text.includes('我是测试角色'), false, 'must not resend system prompt');
  assert.equal(t2Text.includes('可用表情包'), false, 'must omit static sticker list');
  assert.equal(t2Text.includes('上次会话交接'), false, 'must omit handoff');
  assert.equal(t2Text.includes('#1001'), false, 'must omit already-seen message #1001');
  assert.equal(t2Text.includes('#1002'), false, 'must omit already-seen message #1002');
  assert.equal(t2Text.includes('#1003 我：吃拉面吧'), true, 'must include bot own unseen line');
  assert.equal(t2Text.includes('#1004 Charlie：我刚才买了两杯冰美式'), true, 'must include unseen intermediate line');
  assert.equal(t2Text.includes('#1005 Bob：那帮我留一杯'), true, 'must include wake line');
  assert.equal(t2Text.includes('对群友的全局印象'), false, 'must omit unchanged memory block');
  pool.commitSuccess(key, { sessionId: 'sid-1', systemHash: hash, mode: 'resume-turn', snapshot: p2.snapshot, now: t0 + 60_000 });

  // Turn 3: memory changed -> new memory section must be included
  const m3 = [
    { role: 'system', content: SYS_TEXT },
    {
      role: 'user',
      content: makeUserPrompt({
        pastLines: [
          '[12-07 11:03] #1004 Charlie：我刚才买了两杯冰美式',
          '[12-07 11:04] #1005 Bob：那帮我留一杯'
        ],
        memoryLine: '- Alice：[12-01] 喜欢喝咖啡。\n- Charlie：[12-07] 爱喝冰美式。',
        wakeLines: ['[12-07 11:05] #1006 Charlie：马上送到']
      })
    }
  ];
  const p3 = pool.prepareTurn({
    sessionKey: key,
    messages: m3,
    systemHash: hash,
    now: t0 + 120_000,
    buildSeedBlocks: () => buildAcpPromptBlocks(m3, { imagesSupported: true, hasTools: true })
  });
  assert.equal(p3.mode, 'resume-turn');
  const t3Text = p3.promptBlocks.map((b) => b.text || '').join('\n');
  assert.equal(t3Text.includes('Charlie：[12-07] 爱喝冰美式'), true, 'must include updated memory block');
});

test('AcpSessionPool: image deduplication and intra-turn Round 2+ continuation', () => {
  const pool = new AcpSessionPool();
  const key = 'qq-agent:private:100001:hash1';
  const t0 = 1_700_000_000_000;
  const imgA = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const imgB = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

  const m1 = [
    { role: 'system', content: SYS_TEXT },
    {
      role: 'user',
      content: [
        { type: 'text', text: makeUserPrompt({ wakeLines: ['[12-07 11:00] #2001 Alice：[图片]'] }) },
        { type: 'image_url', image_url: { url: imgA } }
      ]
    }
  ];
  const hash = computeAcpSystemHash({ messages: m1, model: 'gemini-4-hydrogen', effort: 'medium' });
  const p1 = pool.prepareTurn({
    sessionKey: key,
    messages: m1,
    systemHash: hash,
    now: t0,
    buildSeedBlocks: () => buildAcpPromptBlocks(m1, { imagesSupported: true, hasTools: true })
  });
  pool.commitSuccess(key, { sessionId: 'sid-img', systemHash: hash, mode: 'seed', snapshot: p1.snapshot, now: t0 });

  // Intra-turn Round 2: assistant tool_call + tool result + midrun user interjection with imgB
  const m1Round2 = [
    ...m1,
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'web_search', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', name: 'web_search', content: '{"results":["ok"]}' },
    {
      role: 'user',
      content: [
        { type: 'text', text: '[系统：在你刚才查工具期间新来 1 条消息] [12-07 11:00] #2002 Alice：再看看这张' },
        { type: 'image_url', image_url: { url: imgA } },
        { type: 'image_url', image_url: { url: imgB } }
      ]
    }
  ];
  const pIntra = pool.prepareTurn({
    sessionKey: key,
    messages: m1Round2,
    systemHash: hash,
    now: t0 + 3000,
    buildSeedBlocks: () => buildAcpPromptBlocks(m1Round2, { imagesSupported: true, hasTools: true })
  });
  assert.equal(pIntra.mode, 'resume-intra');
  const intraImages = pIntra.promptBlocks.filter((b) => b.type === 'image');
  assert.equal(intraImages.length, 1, 'must deduplicate imgA and keep only new imgB');
  assert.equal(pIntra.promptBlocks[0].text.includes('【工具返回：web_search】'), true);
  assert.equal(pIntra.promptBlocks[0].text.includes('我是测试角色'), false);
  pool.commitSuccess(key, { sessionId: 'sid-img', systemHash: hash, mode: 'resume-intra', snapshot: pIntra.snapshot, now: t0 + 3000 });
  assert.equal(pool.getEntry(key).turns, 1, 'intra-turn continuation must not increment top-level turn counter');

  // Next chat turn with same imgA + imgB: both deduplicated
  const m2 = [
    { role: 'system', content: SYS_TEXT },
    {
      role: 'user',
      content: [
        { type: 'text', text: makeUserPrompt({ wakeLines: ['[12-07 11:02] #2003 Alice：看完了吗'] }) },
        { type: 'image_url', image_url: { url: imgA } },
        { type: 'image_url', image_url: { url: imgB } }
      ]
    }
  ];
  const p2 = pool.prepareTurn({
    sessionKey: key,
    messages: m2,
    systemHash: hash,
    now: t0 + 120_000,
    buildSeedBlocks: () => buildAcpPromptBlocks(m2, { imagesSupported: true, hasTools: true })
  });
  assert.equal(p2.mode, 'resume-turn');
  assert.equal(p2.promptBlocks.filter((b) => b.type === 'image').length, 0);
  assert.equal(p2.promptBlocks[0].text.includes('Image already shown earlier in session x2'), true);
});

test('AcpSessionPool: rotates on idle timeout, maxTurns, systemHash change, and retraction', () => {
  const pool = new AcpSessionPool();
  const key = 'qq-agent:group:1000002:rot';
  const t0 = 1_700_000_000_000;
  const baseMsg = [{ role: 'system', content: SYS_TEXT }, { role: 'user', content: makeUserPrompt({ wakeLines: ['[12-07 11:00] #3001 Alice：hi'] }) }];
  const hash1 = computeAcpSystemHash({ messages: baseMsg, model: 'gemini-4-hydrogen', effort: 'medium' });
  const seedBlocks = () => buildAcpPromptBlocks(baseMsg, { imagesSupported: true, hasTools: true });

  // Seed turn 1
  const p1 = pool.prepareTurn({ sessionKey: key, messages: baseMsg, systemHash: hash1, idleMs: 30 * 60_000, maxTurns: 3, now: t0, buildSeedBlocks: seedBlocks });
  pool.commitSuccess(key, { sessionId: 's-rot-1', systemHash: hash1, mode: 'seed', snapshot: p1.snapshot, now: t0 });

  // Idle > 30 min -> must re-seed
  const pIdle = pool.prepareTurn({ sessionKey: key, messages: baseMsg, systemHash: hash1, idleMs: 30 * 60_000, maxTurns: 3, now: t0 + 31 * 60_000, buildSeedBlocks: seedBlocks });
  assert.equal(pIdle.mode, 'seed');
  pool.commitSuccess(key, { sessionId: 's-rot-2', systemHash: hash1, mode: 'seed', snapshot: pIdle.snapshot, now: t0 + 31 * 60_000 });

  // System hash change -> must re-seed
  const hash2 = computeAcpSystemHash({ messages: [{ role: 'system', content: SYS_TEXT + '\n新规则' }, baseMsg[1]], model: 'gemini-4-hydrogen', effort: 'medium' });
  const pHash = pool.prepareTurn({ sessionKey: key, messages: baseMsg, systemHash: hash2, idleMs: 30 * 60_000, maxTurns: 3, now: t0 + 32 * 60_000, buildSeedBlocks: seedBlocks });
  assert.equal(pHash.mode, 'seed');
  pool.commitSuccess(key, { sessionId: 's-rot-3', systemHash: hash2, mode: 'seed', snapshot: pHash.snapshot, now: t0 + 32 * 60_000 });

  // Retraction -> must re-seed
  const retMsg = [{ role: 'system', content: SYS_TEXT }, { role: 'user', content: makeUserPrompt({ wakeLines: ['[12-07 11:33] #3002 Alice：撤回了一条消息'] }) }];
  const pRet = pool.prepareTurn({ sessionKey: key, messages: retMsg, systemHash: hash2, idleMs: 30 * 60_000, maxTurns: 3, now: t0 + 33 * 60_000, buildSeedBlocks: seedBlocks });
  assert.equal(pRet.mode, 'seed');
  pool.commitSuccess(key, { sessionId: 's-rot-4', systemHash: hash2, mode: 'seed', snapshot: pRet.snapshot, now: t0 + 33 * 60_000 });

  // Reach maxTurns=3: turn 2 resumes (closeAfterPrompt=false), turn 3 resumes (closeAfterPrompt=true) and evicts entry
  const pT2 = pool.prepareTurn({ sessionKey: key, messages: baseMsg, systemHash: hash2, idleMs: 30 * 60_000, maxTurns: 3, now: t0 + 34 * 60_000, buildSeedBlocks: seedBlocks });
  assert.equal(pT2.mode, 'resume-turn');
  assert.equal(pT2.closeAfterPrompt, false);
  pool.commitSuccess(key, { sessionId: 's-rot-4', systemHash: hash2, mode: 'resume-turn', snapshot: pT2.snapshot, closeAfterPrompt: false, now: t0 + 34 * 60_000 });

  const pT3 = pool.prepareTurn({ sessionKey: key, messages: baseMsg, systemHash: hash2, idleMs: 30 * 60_000, maxTurns: 3, now: t0 + 35 * 60_000, buildSeedBlocks: seedBlocks });
  assert.equal(pT3.mode, 'resume-turn');
  assert.equal(pT3.closeAfterPrompt, true);
  pool.commitSuccess(key, { sessionId: 's-rot-4', systemHash: hash2, mode: 'resume-turn', snapshot: pT3.snapshot, closeAfterPrompt: true, now: t0 + 35 * 60_000 });
  assert.equal(pool.getEntry(key), null, 'entry must be evicted after hitting maxTurns');

  const pT4 = pool.prepareTurn({ sessionKey: key, messages: baseMsg, systemHash: hash2, idleMs: 30 * 60_000, maxTurns: 3, now: t0 + 36 * 60_000, buildSeedBlocks: seedBlocks });
  assert.equal(pT4.mode, 'seed', 'turn after maxTurns must start a fresh seed');

  // Default maxTurns=0 (idle-only): 20 consecutive active turns never cut off early, only idle timeout rotates
  const idleKey = 'qq-agent:group:1000003:idle-only';
  const i1 = pool.prepareTurn({ sessionKey: idleKey, messages: baseMsg, systemHash: hash2, idleMs: 30 * 60_000, now: t0, buildSeedBlocks: seedBlocks });
  assert.equal(i1.mode, 'seed');
  assert.equal(i1.closeAfterPrompt, false);
  pool.commitSuccess(idleKey, { sessionId: 's-idle-1', systemHash: hash2, mode: 'seed', snapshot: i1.snapshot, closeAfterPrompt: false, now: t0 });
  for (let turn = 2; turn <= 20; turn += 1) {
    const ts = t0 + (turn - 1) * 60_000;
    const pt = pool.prepareTurn({ sessionKey: idleKey, messages: baseMsg, systemHash: hash2, idleMs: 30 * 60_000, now: ts, buildSeedBlocks: seedBlocks });
    assert.equal(pt.mode, 'resume-turn', `turn ${turn} should stay resumed under idle-only rule`);
    assert.equal(pt.closeAfterPrompt, false);
    pool.commitSuccess(idleKey, { sessionId: 's-idle-1', systemHash: hash2, mode: 'resume-turn', snapshot: pt.snapshot, closeAfterPrompt: false, now: ts });
  }
  const afterIdle = pool.prepareTurn({ sessionKey: idleKey, messages: baseMsg, systemHash: hash2, idleMs: 30 * 60_000, now: t0 + 19 * 60_000 + 31 * 60_000, buildSeedBlocks: seedBlocks });
  assert.equal(afterIdle.mode, 'seed', 'must rotate once idle exceeds 30 minutes');
});

test('normalizeAcpUsage & normalizeAcpConfig handle agy split cache accounting and pool defaults', () => {
  const uAgy = normalizeAcpUsage({ inputTokens: 2500, cachedReadTokens: 25000, outputTokens: 500, thoughtTokens: 420, totalTokens: 28000 });
  assert.deepEqual(uAgy, {
    prompt_tokens: 27500,
    completion_tokens: 500,
    total_tokens: 28000,
    prompt_tokens_details: { cached_tokens: 25000 },
    completion_tokens_details: { reasoning_tokens: 420 }
  });

  const uIncl = normalizeAcpUsage({ inputTokens: 27500, cachedReadTokens: 25000, outputTokens: 500, totalTokens: 28000 });
  assert.equal(uIncl.prompt_tokens, 27500);
  assert.equal(uIncl.prompt_tokens_details.cached_tokens, 25000);

  const cfgDef = normalizeAcpConfig({ apiFormat: 'acp' });
  assert.equal(cfgDef.freshSession, true);
  assert.equal(cfgDef.sessionIdleMinutes, 720);
  assert.equal(cfgDef.sessionMaxTurns, 0);
  assert.equal(cfgDef.coldHeavyIdleMinutes, 6);
  assert.equal(cfgDef.coldHeavyTokens, 60000);

  const cfgCustom = normalizeAcpConfig({ apiFormat: 'acp', acp: { freshSession: false, sessionIdleMinutes: 720, sessionMaxTurns: 15, coldHeavyIdleMinutes: 8, coldHeavyTokens: 75000 } });
  assert.equal(cfgCustom.freshSession, false);
  assert.equal(cfgCustom.sessionIdleMinutes, 720);
  assert.equal(cfgCustom.sessionMaxTurns, 15);
  assert.equal(cfgCustom.coldHeavyIdleMinutes, 8);
  assert.equal(cfgCustom.coldHeavyTokens, 75000);

  const cfgDisabledCold = normalizeAcpConfig({ apiFormat: 'acp', acp: { sessionIdleMinutes: 1440, coldHeavyIdleMinutes: 0, coldHeavyTokens: 0 } });
  assert.equal(cfgDisabledCold.sessionIdleMinutes, 1440);
  assert.equal(cfgDisabledCold.coldHeavyIdleMinutes, 0);
  assert.equal(cfgDisabledCold.coldHeavyTokens, 0);
});

test('AcpSessionPool: 12h outer window + cold-heavy (>6m & >=60k tokens) adaptive rollover', () => {
  const pool = new AcpSessionPool();
  const key = 'qq-agent:group:1000010:dual';
  const t0 = 1_700_000_000_000;
  const baseMsg = [
    { role: 'system', content: SYS_TEXT },
    { role: 'user', content: makeUserPrompt({ wakeLines: ['[12-08 12:00] #5001 Alice：第一句'] }) }
  ];
  const hash = computeAcpSystemHash({ messages: baseMsg, model: 'gemini-4-hydrogen', effort: 'medium' });
  const seedBlocks = () => buildAcpPromptBlocks(baseMsg, { imagesSupported: true, hasTools: true });

  // 1. Seed with light context (38k)
  const p1 = pool.prepareTurn({ sessionKey: key, messages: baseMsg, systemHash: hash, idleMs: 720 * 60_000, coldHeavyIdleMs: 6 * 60_000, coldHeavyTokens: 60_000, now: t0, buildSeedBlocks: seedBlocks });
  assert.equal(p1.mode, 'seed');
  pool.commitSuccess(key, { sessionId: 's-dual-1', systemHash: hash, mode: 'seed', snapshot: p1.snapshot, promptTokens: 38_000, now: t0 });

  // 2. Slow light chat after 3 hours (180m < 720m, 38k < 60k) -> must stay resumed
  const tLight = t0 + 180 * 60_000;
  const pLight = pool.prepareTurn({ sessionKey: key, messages: baseMsg, systemHash: hash, idleMs: 720 * 60_000, coldHeavyIdleMs: 6 * 60_000, coldHeavyTokens: 60_000, now: tLight, buildSeedBlocks: seedBlocks });
  assert.equal(pLight.mode, 'resume-turn');
  assert.equal(pool.getStats().coldHeavyRollovers, 0);
  pool.commitSuccess(key, { sessionId: 's-dual-1', systemHash: hash, mode: 'resume-turn', snapshot: pLight.snapshot, promptTokens: 85_000, now: tLight });

  // 3. Hot burst after 2m (< 6m) even when heavy (85k >= 60k) -> must stay resumed
  const tHot = tLight + 2 * 60_000;
  const pHot = pool.prepareTurn({ sessionKey: key, messages: baseMsg, systemHash: hash, idleMs: 720 * 60_000, coldHeavyIdleMs: 6 * 60_000, coldHeavyTokens: 60_000, now: tHot, buildSeedBlocks: seedBlocks });
  assert.equal(pHot.mode, 'resume-turn');
  assert.equal(pool.getStats().coldHeavyRollovers, 0);
  pool.commitSuccess(key, { sessionId: 's-dual-1', systemHash: hash, mode: 'resume-turn', snapshot: pHot.snapshot, promptTokens: 75_000, now: tHot });

  // 4. Intra-turn tool continuation after 8m (> 6m) & heavy (75k) -> must NOT cut off mid-turn
  const intraMsgs = [
    ...baseMsg,
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'send_message', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', name: 'send_message', content: '{"ok":true}' }
  ];
  const tIntra = tHot + 8 * 60_000;
  const pIntra = pool.prepareTurn({ sessionKey: key, messages: intraMsgs, systemHash: hash, idleMs: 720 * 60_000, coldHeavyIdleMs: 6 * 60_000, coldHeavyTokens: 60_000, now: tIntra, buildSeedBlocks: seedBlocks });
  assert.equal(pIntra.mode, 'resume-intra');
  assert.equal(pool.getStats().coldHeavyRollovers, 0);
  pool.commitSuccess(key, { sessionId: 's-dual-1', systemHash: hash, mode: 'resume-intra', snapshot: pIntra.snapshot, promptTokens: 68_000, now: tIntra });

  // 5. Cold + heavy next user turn after 7m (> 6m) & 68k (>= 60k) -> must rotate to seed
  const tColdHeavy = tIntra + 7 * 60_000;
  const pCold = pool.prepareTurn({ sessionKey: key, messages: baseMsg, systemHash: hash, idleMs: 720 * 60_000, coldHeavyIdleMs: 6 * 60_000, coldHeavyTokens: 60_000, now: tColdHeavy, buildSeedBlocks: seedBlocks });
  assert.equal(pCold.mode, 'seed');
  assert.equal(pool.getStats().coldHeavyRollovers, 1);
  pool.commitSuccess(key, { sessionId: 's-dual-2', systemHash: hash, mode: 'seed', snapshot: pCold.snapshot, promptTokens: 38_000, now: tColdHeavy });

  // 6. Outer 12h expiration (721m) rotates even light chat (38k < 60k) without incrementing coldHeavyRollovers
  const tExpire = tColdHeavy + 721 * 60_000;
  const pExp = pool.prepareTurn({ sessionKey: key, messages: baseMsg, systemHash: hash, idleMs: 720 * 60_000, coldHeavyIdleMs: 6 * 60_000, coldHeavyTokens: 60_000, now: tExpire, buildSeedBlocks: seedBlocks });
  assert.equal(pExp.mode, 'seed');
  assert.equal(pool.getStats().coldHeavyRollovers, 1);
});

test('acpChatCompletion mock ACP server: session/new -> session/resume -> fallback on resume error', async () => {
  resetAcpSessionPool();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-pool-test-'));
  const logFile = path.join(tmpDir, 'calls.jsonl');
  const failFlag = path.join(tmpDir, 'fail-resume');
  const mockBin = path.join(tmpDir, 'mock-acp.mjs');

  fs.writeFileSync(mockBin, `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';

const logFile = process.env.MOCK_ACP_LOG;
const failFlag = process.env.MOCK_ACP_FAIL_RESUME;
let seq = 0;

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  const { id, method, params } = msg;
  fs.appendFileSync(logFile, JSON.stringify({ method, sessionId: params?.sessionId || '', promptLen: JSON.stringify(params?.prompt || '').length }) + '\\n');
  const send = (res) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...res }) + '\\n');
  if (method === 'initialize') {
    return send({ result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true }, promptCapabilities: { image: true } } } });
  }
  if (method === 'session/new') {
    seq += 1;
    return send({ result: { sessionId: 'mock-sid-' + Date.now() + '-' + seq, configOptions: [] } });
  }
  if (method === 'session/resume') {
    if (fs.existsSync(failFlag)) {
      return send({ error: { code: -32000, message: 'session expired on disk' } });
    }
    return send({ result: { sessionId: params.sessionId, configOptions: [] } });
  }
  if (method === 'session/prompt') {
    const isInc = JSON.stringify(params.prompt).includes('【增量续聊');
    const usage = isInc
      ? { inputTokens: 2500, cachedReadTokens: 25000, outputTokens: 500, thoughtTokens: 400, totalTokens: 28000 }
      : { inputTokens: 27000, cachedReadTokens: 0, outputTokens: 400, thoughtTokens: 300, totalTokens: 27400 };
    return send({ result: { text: isInc ? 'ok-resumed' : 'ok-seeded', usage } });
  }
  if (method === 'session/close') {
    return send({ result: {} });
  }
  send({ result: {} });
});
`, { mode: 0o755 });

  const api = {
    apiFormat: 'acp',
    model: 'gemini-4-hydrogen',
    acp: {
      command: process.execPath,
      args: [mockBin],
      cwd: tmpDir,
      freshSession: false,
      sessionIdleMinutes: 30,
      sessionMaxTurns: 12,
      env: { MOCK_ACP_LOG: logFile, MOCK_ACP_FAIL_RESUME: failFlag }
    }
  };
  const key = 'qq-agent:group:1000009:mockhash';

  try {
    // Turn 1: seeds via session/new
    const r1 = await acpChatCompletion({
      api,
      sessionKey: key,
      messages: [
        { role: 'system', content: SYS_TEXT },
        { role: 'user', content: makeUserPrompt({ wakeLines: ['[12-07 12:00] #4001 Alice：第一句'] }) }
      ]
    });
    assert.equal(r1.choices[0].message.content, 'ok-seeded');
    assert.equal(r1.usage.prompt_tokens, 27000);
    assert.equal(r1.usage.prompt_tokens_details.cached_tokens, 0);

    // Turn 2: resumes via session/resume and normalizes agy usage
    const r2 = await acpChatCompletion({
      api,
      sessionKey: key,
      messages: [
        { role: 'system', content: SYS_TEXT },
        { role: 'user', content: makeUserPrompt({ pastLines: ['[12-07 12:00] #4001 Alice：第一句'], wakeLines: ['[12-07 12:01] #4002 Alice：第二句'] }) }
      ]
    });
    assert.equal(r2.choices[0].message.content, 'ok-resumed');
    assert.equal(r2.usage.prompt_tokens, 27500);
    assert.equal(r2.usage.prompt_tokens_details.cached_tokens, 25000);
    assert.equal(r2.usage.total_tokens, 28000);

    // Turn 3: force session/resume error -> must transparently fall back to session/new with full seed
    fs.writeFileSync(failFlag, '1');
    const r3 = await acpChatCompletion({
      api,
      sessionKey: key,
      messages: [
        { role: 'system', content: SYS_TEXT },
        { role: 'user', content: makeUserPrompt({ wakeLines: ['[12-07 12:02] #4003 Alice：第三句'] }) }
      ]
    });
    assert.equal(r3.choices[0].message.content, 'ok-seeded');
    const stats = getAcpSessionPoolStats();
    assert.equal(stats.totalSeeds, 2);
    assert.equal(stats.totalResumes, 1);
    assert.equal(stats.resumeFallbacks, 1);

    const calls = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const methods = calls.map((c) => c.method);
    assert.equal(methods.filter((m) => m === 'session/new').length, 2);
    assert.equal(methods.filter((m) => m === 'session/resume').length, 2);
  } finally {
    resetAcpSessionPool();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore temp cleanup */ }
  }
});

test('AcpSessionPool deduplicates 【生命周期续接】 and structured threaded resume-intra user prompts', () => {
  const pool = new AcpSessionPool();
  const key = 'qq-agent:group:1000099:threaded';
  const t0 = 1_700_000_000_000;
  const seedUser = makeUserPrompt({
    pastLines: ['[12-21 00:10] #9001 Alice：早上的事'],
    memoryLine: '- Alice：[12-01] 喜欢喝咖啡。',
    wakeLines: ['[12-21 00:11] #9002 Bob：刚刚那张图']
  });
  const m1 = [{ role: 'system', content: SYS_TEXT }, { role: 'user', content: seedUser }];
  const hash = computeAcpSystemHash({ messages: m1, model: 'gemini-4-carbon', effort: 'low' });
  const p1 = pool.prepareTurn({
    sessionKey: key,
    messages: m1,
    systemHash: hash,
    now: t0,
    buildSeedBlocks: () => buildAcpPromptBlocks(m1, { imagesSupported: true, hasTools: true })
  });
  pool.commitSuccess(key, { sessionId: 'sid-thread-1', systemHash: hash, mode: 'seed', snapshot: p1.snapshot, now: t0 });

  // Threaded continuation with assistant+tool+structured user prompt containing 【生命周期续接】 and unchanged 【记忆】
  const followUser = [
    '【此刻状态】\n当前在群聊',
    '【生命周期续接】\n[12-21 00:10] #9001 Alice：早上的事\n[12-21 00:11] #9002 Bob：刚刚那张图\n[12-21 00:12] #9003 Carol：新插了一句',
    '【对群友的全局印象】\n- Alice：[12-01] 喜欢喝咖啡。',
    '【可用表情包】\n- smile：笑',
    '【本次唤醒】\n[12-21 00:12] #9004 Bob：继续说'
  ].join('\n\n');
  const m2 = [
    ...m1,
    { role: 'assistant', content: '', tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'send_message', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'tc1', name: 'send_message', content: '{"ok":true}' },
    { role: 'user', content: followUser }
  ];
  const p2 = pool.prepareTurn({
    sessionKey: key,
    messages: m2,
    systemHash: hash,
    now: t0 + 45_000,
    buildSeedBlocks: () => buildAcpPromptBlocks(m2, { imagesSupported: true, hasTools: true })
  });
  assert.equal(p2.mode, 'resume-intra');
  const txt2 = p2.promptBlocks[0].text;
  assert.equal(txt2.includes('#9001'), false, 'seen lifecycle history must be deduplicated');
  assert.equal(txt2.includes('#9003'), true, 'unseen message must be included');
  assert.equal(txt2.includes('#9004'), true, 'current wake message must be included');
  assert.equal(txt2.includes('【可用表情包】'), false, 'static sticker list must be omitted on resume');
  assert.equal(txt2.includes('喜欢喝咖啡'), false, 'unchanged memory must be omitted on resume');
});
