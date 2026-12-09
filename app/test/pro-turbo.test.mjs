import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-pro-turbo-test-'));
process.env.QQ_AGENT_DATA_DIR = tmpDir;

const {
  ProQuotaRadar,
  computeQuotaPace,
  inspectAgyDiskUsage,
  pruneStaleAgyArtifacts
} = await import('../src/maibot/pro-quota-radar.js');
const {
  buildClaudeFailoverApi,
  getCognitiveRouterStats,
  resetCognitiveRouterStats,
  routeAcpCognitiveCall,
  shouldFailoverAcpErrorToClaude
} = await import('../src/maibot/cognitive-router.js');
const { VitalityGovernor } = await import('../src/maibot/vitality-governor.js');
const { AcpSessionPool } = await import('../src/maibot/acp-session-pool.js');
const { AcpWarmWorkerPool } = await import('../src/maibot/acp-warm-pool.js');
const { acpChatCompletion } = await import('../src/maibot/acp-client.js');
const { fetchBilibiliSearch, resetBuvidCacheForTest } = await import('../src/features/life-feed-source-bilibili.js');

test.after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('ProQuotaRadar parses Google AI Pro dual tanks, computes sprint/failover pace, and leaks zero tokens', async () => {
  const fakeHome = fs.mkdtempSync(path.join(tmpDir, 'home-'));
  const cliDir = path.join(fakeHome, '.gemini', 'antigravity-cli');
  fs.mkdirSync(cliDir, { recursive: true });
  fs.writeFileSync(path.join(cliDir, 'antigravity-oauth-token'), JSON.stringify({
    token: { access_token: 'ya29.TOP_SECRET_OAUTH_TOKEN_12345', refresh_token: '1//TOP_SECRET_REFRESH' },
    id_token_email: 'secret@example.com'
  }));

  const now = Date.parse('2026-12-10T18:30:00Z');
  const mockFetch = async (url) => {
    if (String(url).includes('loadCodeAssist')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          currentTier: { id: 'free-tier', name: 'Antigravity' },
          paidTier: { id: 'g1-pro-tier', name: 'Google AI Pro' }
        })
      };
    }
    if (String(url).includes('fetchAvailableModels')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          models: {
            'gemini-4-hydrogen-sonar': { quotaInfo: { remainingFraction: 0.829, resetTime: '2026-12-10T18:55:00Z' } },
            'claude-sonnet-5-5-medium': { quotaInfo: { remainingFraction: 1.0, resetTime: '2026-12-10T23:30:00Z' } }
          }
        })
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  const radar = new ProQuotaRadar({ homeDir: fakeHome, fetchImpl: mockFetch, now: () => now, log: () => {} });
  const snap = await radar.fetchQuotaSnapshot({ force: true });
  assert.equal(snap.available, true);
  assert.equal(snap.tierName, 'Google AI Pro');
  assert.equal(snap.gemini.remainingPct, 82.9);
  assert.equal(snap.gemini.minutesToReset, 25);
  assert.equal(snap.claude.remainingPct, 100);
  assert.equal(snap.pace.mode, 'sprint');
  assert.equal(snap.pace.quotaMult, 1.38);
  assert.ok(!JSON.stringify(snap).includes('TOP_SECRET'), 'snapshot must never contain OAuth tokens');

  // Pace branches
  assert.equal(computeQuotaPace({ remainingFraction: 0.02, minutesToReset: 120 }, { remainingFraction: 0.9 }).mode, 'failover');
  assert.equal(computeQuotaPace({ remainingFraction: 0.15, minutesToReset: 180 }, { remainingFraction: 0.9 }).mode, 'conserving');
  assert.equal(computeQuotaPace({ remainingFraction: 0.35, minutesToReset: 180 }, { remainingFraction: 0.9 }).mode, 'balanced');
  assert.equal(computeQuotaPace({ remainingFraction: 0.72, minutesToReset: 210 }, { remainingFraction: 0.9 }).mode, 'abundant');
});

test('VitalityGovernor lifts false local overload into abundant/sprint when real Pro quota has 82.9% remaining', () => {
  const now = 1_800_000_000_000;
  const dir = fs.mkdtempSync(path.join(tmpDir, 'vit-'));
  const gov = new VitalityGovernor({ dataDir: dir, now: () => now });
  for (let i = 0; i < 120; i += 1) {
    gov.recordRun('group:10001', { promptTokens: 80_000, cachedTokens: 70_000, completionTokens: 400, replied: true, now: now - i * 1000 });
  }
  const localOnly = gov.quotaSnapshot(now);
  assert.equal(localOnly.mode, 'conserving');
  assert.equal(localOnly.source, 'local-estimate');

  gov.setUpstreamQuotaProvider(() => ({
    available: true,
    fetchedAt: now - 30_000,
    gemini: { remainingFraction: 0.829, remainingPct: 82.9, resetTime: '2026-12-10T18:55:00Z', minutesToReset: 25 },
    claude: { remainingFraction: 1.0, remainingPct: 100 },
    pace: { mode: 'sprint', label: '临重置冲刺', quotaMult: 1.38 }
  }));

  const live = gov.quotaSnapshot(now);
  assert.equal(live.source, 'upstream-pro-quota');
  assert.equal(live.mode, 'abundant');
  assert.equal(live.paceMode, 'sprint');
  assert.equal(live.quotaMult, 1.38);
  assert.equal(live.upstreamGeminiPct, 82.9);
  assert.equal(live.upstreamClaudePct, 100);
});

test('CognitiveRouter routes chat->Hydrogen, qzone->Carbon, judge->Claude Tank B (or Neon fallback), and failovers on 429', () => {
  resetCognitiveRouterStats();
  const baseApi = { apiFormat: 'acp', model: 'gemini-4-hydrogen', acp: { model: 'gemini-4-hydrogen', freshSession: false } };
  const richQuota = {
    available: true,
    gemini: { remainingFraction: 0.80 },
    claude: { remainingFraction: 0.95 }
  };

  const rChat = routeAcpCognitiveCall({ api: baseApi, purpose: 'chat', hasTools: true, quota: richQuota });
  assert.equal(rChat.model, 'gemini-4-hydrogen');
  assert.equal(rChat.effortOverride, null);
  assert.equal(rChat.api.acp.freshSession, false);

  const rQzone = routeAcpCognitiveCall({ api: baseApi, purpose: 'qzone', hasTools: true, quota: richQuota });
  assert.equal(rQzone.model, 'gemini-4-carbon');
  assert.equal(rQzone.effortOverride, 'low');

  const rJudgeClaude = routeAcpCognitiveCall({ api: baseApi, purpose: 'judge', hasTools: false, quota: richQuota });
  assert.equal(rJudgeClaude.model, 'claude-sonnet-5-5');
  assert.equal(rJudgeClaude.effortOverride, 'low');
  assert.equal(rJudgeClaude.api.acp.freshSession, true);

  const lowClaudeQuota = { available: true, gemini: { remainingFraction: 0.80 }, claude: { remainingFraction: 0.15 } };
  const rJudgeNeon = routeAcpCognitiveCall({ api: baseApi, purpose: 'judge', hasTools: false, quota: lowClaudeQuota });
  assert.equal(rJudgeNeon.model, 'gemini-4-neon');
  assert.equal(rJudgeNeon.effortOverride, 'low');

  const emptyGeminiQuota = { available: true, gemini: { remainingFraction: 0.02 }, claude: { remainingFraction: 0.90 } };
  const rFailover = routeAcpCognitiveCall({ api: baseApi, purpose: 'chat', hasTools: true, quota: emptyGeminiQuota });
  assert.equal(rFailover.model, 'claude-sonnet-5-5');
  assert.equal(rFailover.tier, 'failover-claude');

  assert.equal(shouldFailoverAcpErrorToClaude(new Error('HTTP 429 RESOURCE_EXHAUSTED'), { api: baseApi, quota: richQuota }), true);
  assert.equal(shouldFailoverAcpErrorToClaude(new Error('invalid json syntax'), { api: baseApi, quota: richQuota }), false);
  assert.equal(buildClaudeFailoverApi(baseApi).model, 'claude-sonnet-5-5');
  const st = getCognitiveRouterStats();
  assert.equal(st.chatHydrogen, 1);
  assert.equal(st.qzoneCarbon, 1);
  assert.equal(st.judgeClaudeTank, 1);
  assert.equal(st.judgeNeon, 1);
  assert.equal(st.failoverClaude, 1);
});

test('AcpSessionPool rotates bloated active sessions at hardMaxPromptTokens (92k) even during active chat', () => {
  const pool = new AcpSessionPool();
  const baseNow = 1_800_000_000_000;
  const msgs = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }];
  const seed = pool.prepareTurn({
    sessionKey: 'group:123',
    messages: msgs,
    systemHash: 'h1',
    now: baseNow,
    buildSeedBlocks: () => [{ type: 'text', text: 'seed' }]
  });
  assert.equal(seed.mode, 'seed');
  pool.commitSuccess('group:123', {
    sessionId: 'sess-heavy-1',
    systemHash: 'h1',
    mode: 'seed',
    snapshot: seed.snapshot,
    promptTokens: 96_000,
    now: baseNow
  });
  assert.ok(pool.activeSessionIds().has('sess-heavy-1'));

  // Only 15 seconds later (well below coldHeavyIdleMinutes=6m!), hardMaxPromptTokens=92k forces clean reseed!
  const next = pool.prepareTurn({
    sessionKey: 'group:123',
    messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'next msg' }],
    systemHash: 'h1',
    hardMaxTokens: 92_000,
    now: baseNow + 15_000,
    buildSeedBlocks: () => [{ type: 'text', text: 'reseed' }]
  });
  assert.equal(next.mode, 'seed');
  assert.equal(next.retireSessionId, 'sess-heavy-1');
  assert.equal(pool.getStats().evictedHardHeavy, 1);
});

test('AcpWarmWorkerPool reuses initialized warm ACP worker across turns and shuts down cleanly', async () => {
  const mockAgentPath = path.join(tmpDir, 'mock-warm-acp.mjs');
  fs.writeFileSync(mockAgentPath, `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
let seq = 0;
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } } }) + '\\n');
  } else if (msg.method === 'session/new') {
    seq += 1;
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'warm-sess-' + seq, configOptions: [] } }) + '\\n');
  } else if (msg.method === 'session/prompt') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PID=' + process.pid + ':TURN=' + seq } } } }) + '\\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 10 } } }) + '\\n');
  } else if (msg.method === 'session/close') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
  }
});
`);

  const { closeWarmAcpPool, getWarmAcpPoolStats } = await import('../src/maibot/acp-warm-pool.js');
  await closeWarmAcpPool();
  const beforeHits = getWarmAcpPoolStats().warmHits;

  const api = {
    apiFormat: 'acp',
    model: 'gemini-4-hydrogen',
    acp: {
      command: process.execPath,
      args: [mockAgentPath],
      cwd: tmpDir,
      model: 'gemini-4-hydrogen',
      freshSession: true,
      warmPool: true,
      cognitiveRouter: { enabled: false },
      timeoutMs: 10_000
    }
  };
  try {
    const r1 = await acpChatCompletion({ api, messages: [{ role: 'user', content: 'first' }] });
    const r2 = await acpChatCompletion({ api, messages: [{ role: 'user', content: 'second' }] });
    const t1 = r1.choices[0].message.content;
    const t2 = r2.choices[0].message.content;
    const pid1 = t1.match(/PID=(\d+)/)?.[1];
    const pid2 = t2.match(/PID=(\d+)/)?.[1];
    assert.ok(pid1 && pid1 === pid2, `expected warm worker PID reuse, got ${t1} vs ${t2}`);
    assert.equal(getWarmAcpPoolStats().warmHits, beforeHits + 1);
  } finally {
    await closeWarmAcpPool();
  }
  assert.equal(getWarmAcpPoolStats().activeSlot, false);
});

test('pruneStaleAgyArtifacts removes >24h stale artifacts while protecting active sessions, recent files, and OAuth token', () => {
  const fakeHome = fs.mkdtempSync(path.join(tmpDir, 'prune-'));
  const cli = path.join(fakeHome, '.gemini', 'antigravity-cli');
  const convDir = path.join(cli, 'conversations');
  const logDir = path.join(cli, 'log');
  fs.mkdirSync(convDir, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });

  const now = Date.now();
  const oldSec = (now - 48 * 3600_000) / 1000;
  const freshSec = (now - 2 * 3600_000) / 1000;

  const stalePb = path.join(convDir, 'old-dead-sess.pb');
  const activePb = path.join(convDir, 'active-pooled-sess.pb');
  const freshPb = path.join(convDir, 'recent-sess.pb');
  const staleLog = path.join(logDir, 'old.log');
  const oauthFile = path.join(cli, 'antigravity-oauth-token');

  for (const [f, sz, t] of [
    [stalePb, 4096, oldSec],
    [activePb, 2048, oldSec],
    [freshPb, 1024, freshSec],
    [staleLog, 8192, oldSec],
    [oauthFile, 512, oldSec]
  ]) {
    fs.writeFileSync(f, 'x'.repeat(sz));
    fs.utimesSync(f, t, t);
  }

  const before = inspectAgyDiskUsage({ homeDir: fakeHome });
  assert.ok(before.ephemeralBytes >= 4096 + 2048 + 1024 + 8192);

  const res = pruneStaleAgyArtifacts({
    homeDir: fakeHome,
    activeSessionIds: new Set(['active-pooled-sess']),
    maxAgeHours: 24,
    now
  });
  assert.equal(res.removedCount, 2);
  assert.equal(res.skippedActive, 1);
  assert.equal(fs.existsSync(stalePb), false);
  assert.equal(fs.existsSync(staleLog), false);
  assert.equal(fs.existsSync(activePb), true, 'active pooled session must be protected');
  assert.equal(fs.existsSync(freshPb), true, 'recent <24h file must be protected');
  assert.equal(fs.existsSync(oauthFile), true, 'oauth token must never be touched');
});

test('fetchBilibiliSearch recovers automatically from HTTP 412 via anonymous finger/spi buvid3 cookie', async () => {
  resetBuvidCacheForTest();
  let searchAttempts = 0;
  let spiCalls = 0;
  const mockFetch = async (url, opts = {}) => {
    if (String(url).includes('/x/frontend/finger/spi')) {
      spiCalls += 1;
      return {
        statusCode: 200,
        body: JSON.stringify({ code: 0, data: { b_3: 'TEST_B3_COOKIE', b_4: 'TEST_B4_COOKIE' } })
      };
    }
    searchAttempts += 1;
    if (!String(opts?.headers?.Cookie || '').includes('buvid3=TEST_B3_COOKIE')) {
      return { statusCode: 412, body: '' };
    }
    return {
      statusCode: 200,
      body: JSON.stringify({
        code: 0,
        data: {
          result: [{ bvid: 'BV1Test412Fix', title: '鸣潮新版本实机演示', author: 'UP主', duration: '03:20', play: 12000, pubdate: Math.floor(Date.now() / 1000) }]
        }
      })
    };
  };

  const items = await fetchBilibiliSearch('鸣潮', { limit: 5, fetchImpl: mockFetch });
  assert.equal(spiCalls, 1);
  assert.equal(searchAttempts, 2);
  assert.equal(items.length, 1);
  assert.equal(items[0].id, 'BV1Test412Fix');
});
