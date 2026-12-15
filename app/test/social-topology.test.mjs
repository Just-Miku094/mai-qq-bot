import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 严格隔离数据目录：任何引用 config / tools-core 的测试必须先设 QQ_AGENT_DATA_DIR，且动态 import。
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-social-topology-test-'));
process.env.QQ_AGENT_DATA_DIR = tmpDir;

const { updateConfig, reloadConfig } = await import('../src/core/config.js');
const {
  SocialTopologyEngine,
  setActiveSocialTopology,
  extractSignatureCandidate,
  scoreCrossChannelEcho
} = await import('../src/social/social-topology.js');
const {
  setActiveQzoneManager,
  resetSocialToolRateLimits
} = await import('../src/social/social-tools.js');
const { registerSocialTopologyRoutes } = await import('../src/social/console-routes.js');
const { buildMomentSystemPrompt } = await import('../src/llm/moment-prompt.js');
const { buildToolDefs } = await import('../src/tools/tools-core.js');

// 配置为测试态（纯临时目录，不碰真实账号或数据）
updateConfig({
  runtime: { mode: 'active', paused: false },
  allow: { private: ['10001', '10002', '10003'], groups: ['90001'] },
  deny: { private: ['99999'], groups: [] },
  admin: { qq: '10001', qqs: ['10001'] },
  dailyMoments: { enabled: true },
  qzoneInteractions: { allowLikes: true, allowComments: true },
  memory: { visibility: { mode: 'global', hidePrivateInGroup: true } }
});
reloadConfig();

test.after(() => {
  setActiveSocialTopology(null);
  setActiveQzoneManager(null);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function makeMockMemory() {
  const members = [
    {
      userId: '10001',
      name: '小光',
      sourceChatKeys: ['private:10001', 'group:90001'],
      relationship: { interactions: 120, warmth: 92, lastInteractionAt: Date.now() - 1000 },
      impressions: [
        { content: '喜欢草莓甜品和深夜聊技术', sourceChatKeys: ['group:90001'] },
        { content: '私聊里说过的超绝密心事', sourceChatKeys: ['private:10001'] }
      ]
    },
    {
      userId: '10002',
      name: '小阳',
      sourceChatKeys: ['private:10002', 'group:90001'],
      relationship: { interactions: 38, warmth: 70, lastInteractionAt: Date.now() - 3600_000 },
      impressions: [
        { content: '最近经常熬夜打代码', sourceChatKeys: ['group:90001'] }
      ]
    }
  ];
  return {
    people: {
      getMember: (uin) => members.find((m) => m.userId === String(uin)) || null
    },
    globalMembers: () => members
  };
}

// 2026-12-10 14:00:00 CST (+08:00)
const DAYTIME_TS = Date.parse('2026-12-10T14:00:00+08:00');
// 2026-12-10 03:30:00 CST (+08:00)
const NIGHT_TS = Date.parse('2026-12-10T03:30:00+08:00');

test('cold-start disk bootstrap absorbs moments, qzone feeds/comments, and profile likes', () => {
  const dir = fs.mkdtempSync(path.join(tmpDir, 'boot-'));
  fs.writeFileSync(path.join(dir, 'daily-moments.json'), JSON.stringify({
    records: [{
      id: 'dm-1',
      tid: 'tid-own-1',
      dayKey: '2026-12-10',
      status: 'published',
      content: '今晚海风吹得刚刚好，想吃草莓蛋糕',
      imageRefs: [{ label: '草莓蛋糕图' }],
      endedAt: DAYTIME_TS - 3600_000
    }]
  }));
  fs.writeFileSync(path.join(dir, 'qzone-interactions.json'), JSON.stringify({
    feeds: [{
      post: {
        uin: '10002',
        nickname: '小阳',
        tid: 'tid-f-1',
        content: '连续加班三天终于收尾啦',
        time: Math.floor((DAYTIME_TS - 1800_000) / 1000),
        isLiked: true
      },
      decision: 'like_comment',
      likeStatus: 'done',
      commentContent: '辛苦啦，早点去睡！'
    }],
    comments: [{
      key: '10001:tid-own-1:c1',
      status: 'replied',
      post: { uin: '100002', tid: 'tid-own-1', content: '今晚海风吹得刚刚好' },
      comment: { uin: '10001', nickname: '小光', content: '给你留了一块', time: Math.floor((DAYTIME_TS - 600_000) / 1000) },
      replyContent: '那我可就不客气啦'
    }]
  }));
  fs.writeFileSync(path.join(dir, 'profile-likes-recent.json'), JSON.stringify({
    version: 1,
    updatedAt: DAYTIME_TS,
    items: [{
      dayKey: '2026-12-10',
      uin: '10002',
      nickname: '小阳',
      count: 10,
      likedBack: true,
      ts: DAYTIME_TS - 1200_000
    }]
  }));

  const engine = new SocialTopologyEngine({ dataDir: dir, memory: makeMockMemory(), now: () => DAYTIME_TS, log: () => {} });
  assert.equal(engine.state.ownMoments.length, 1);
  assert.equal(engine.state.feedPulses.length, 1);
  assert.equal(engine.state.commentThreads.length, 1);
  assert.equal(engine.state.profileLikes.length, 1);
  assert.equal(engine.state.profileLikes[0].likedBack, true);

  // Bidirectional Memory ⇄ Qzone check
  const brief = engine.buildQzoneAcquaintanceBrief({ uins: ['10001', '10002'] });
  assert.match(brief, /管理员\/最亲近的人/);
  assert.match(brief, /草莓甜品/);
  assert.doesNotMatch(brief, /超绝密心事/, 'private impressions must never leak into public Qzone brief');
  assert.doesNotMatch(brief, /【/, 'must never introduce new 【】 section headers');

  const digest = engine.buildChatSocialDigest({ chatKey: 'private:10002', userIds: ['10002'], now: DAYTIME_TS });
  assert.match(digest, /今晚海风吹得刚刚好/);
  assert.match(digest, /连续加班三天终于收尾啦/);
  assert.match(digest, /点了 10 个赞/);
  assert.doesNotMatch(digest, /【/, 'chat digest must not contain 【】 headers');

  // Toggle bridge off -> 0 tokens
  engine.updateSettings({ memoryBridgeEnabled: false });
  assert.equal(engine.buildQzoneAcquaintanceBrief({ uins: ['10001'] }), '');
  assert.equal(engine.buildChatSocialDigest({ chatKey: 'private:10002', userIds: ['10002'], now: DAYTIME_TS }), '');
});

test('cross-channel Qzone -> Private Echo respects resonance score, daytime window, dedup, cooldown, and daily cap', () => {
  const dir = fs.mkdtempSync(path.join(tmpDir, 'echo-'));
  const wakes = [];
  const engine = new SocialTopologyEngine({
    dataDir: dir,
    memory: makeMockMemory(),
    scheduleWake: (chatKey, delayMs, note, opts) => wakes.push({ chatKey, delayMs, note, opts }),
    now: () => DAYTIME_TS,
    random: () => 0.5,
    log: () => {}
  });

  const scoreRes = scoreCrossChannelEcho(
    { content: '今天真的好累好委屈，失眠睡不着了', images: [] },
    { action: 'like_comment', content: '抱抱' },
    { isAdmin: false, hasPrivate: true, interactions: 38 }
  );
  assert.ok(scoreRes.score >= 58, `expected score >= 58, got ${scoreRes.score}`);

  // Night quiet hours must NOT schedule
  const nightRes = engine.evaluateAndScheduleEchoes({
    feeds: [{
      id: 'f1',
      state: { post: { uin: '10002', nickname: '小阳', tid: 't-night', content: '好累好难过失眠了', time: Math.floor((NIGHT_TS - 300_000) / 1000) } }
    }],
    feedActions: [{ id: 'f1', action: 'like_comment', content: '摸摸头' }],
    now: NIGHT_TS
  });
  assert.equal(nightRes.length, 0);

  // Daytime high-resonance familiar friend -> schedules 1 delayed private wake
  const dayRes = engine.evaluateAndScheduleEchoes({
    feeds: [{
      id: 'f2',
      state: { post: { uin: '10002', nickname: '小阳', tid: 't-day-1', content: '今天好累好委屈，失眠睡不着', time: Math.floor((DAYTIME_TS - 600_000) / 1000) } }
    }],
    feedActions: [{ id: 'f2', action: 'like_comment', content: '早点休息呀' }],
    now: DAYTIME_TS
  });
  assert.equal(dayRes.length, 1);
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].chatKey, 'private:10002');
  assert.ok(wakes[0].delayMs >= 8 * 60_000 && wakes[0].delayMs <= 20 * 60_000);
  assert.doesNotMatch(wakes[0].note, /【/);

  // Same user within cooldown (72h) -> skipped
  const secondRes = engine.evaluateAndScheduleEchoes({
    feeds: [{
      id: 'f3',
      state: { post: { uin: '10002', nickname: '小阳', tid: 't-day-2', content: '又生病发烧难受死了', time: Math.floor((DAYTIME_TS - 300_000) / 1000) } }
    }],
    feedActions: [{ id: 'f3', action: 'like' }],
    now: DAYTIME_TS + 60_000
  });
  assert.equal(secondRes.length, 0);

  // Proactive topic hint works for private chat
  engine.recordFeedPulse({ uin: '10002', nickname: '小阳', tid: 't-day-1', content: '今天好累好委屈', ts: DAYTIME_TS - 600_000 });
  const hint = engine.proactiveTopicHintForChat('private:10002', DAYTIME_TS);
  assert.match(hint, /QQ 空间/);
  assert.doesNotMatch(hint, /【/);
});

test('cabin atmosphere injects cleanly into moment-prompt and signature mood drift obeys filters + cooldown', async () => {
  const dir = fs.mkdtempSync(path.join(tmpDir, 'mood-'));
  const onebotCalls = [];
  const mockOnebot = {
    selfId: '100002',
    call: async (action, params) => {
      onebotCalls.push({ action, params });
      return { ok: true };
    }
  };
  const mockFetch = async () => ({
    ok: true,
    json: async () => ({
      state: { activity: 'window_gaze', activityLabel: '靠窗听海看晚霞', moodTag: '惬意', energy: 84, mood: 92 }
    })
  });

  const engine = new SocialTopologyEngine({
    dataDir: dir,
    onebot: mockOnebot,
    fetchImpl: mockFetch,
    now: () => DAYTIME_TS,
    log: () => {}
  });
  setActiveSocialTopology(engine);

  const cabin = await engine.fetchCabinAtmosphere({ force: true });
  assert.equal(cabin.activityLabel, '靠窗听海看晚霞');
  const sysPrompt = buildMomentSystemPrompt({ botName: '02', roleText: '我是02' });
  assert.match(sysPrompt, /海边小屋此刻氛围参考：靠窗听海看晚霞/);

  // Filter checks
  assert.equal(extractSignatureCandidate('看这个链接 https://example.com'), '');
  assert.equal(extractSignatureCandidate('短'), '');
  assert.equal(extractSignatureCandidate('海风里飘着蜂蜜草莓的味道'), '海风里飘着蜂蜜草莓的味道');

  const r1 = await engine.maybeDriftSignatureFromMoment({
    moment: { tid: 'own-sig-1', content: '海风里飘着蜂蜜草莓的味道' },
    now: DAYTIME_TS
  });
  assert.equal(r1.synced, true);
  assert.equal(onebotCalls.length, 1);
  assert.equal(onebotCalls[0].action, 'set_self_longnick');
  assert.equal(onebotCalls[0].params.long_nick, '海风里飘着蜂蜜草莓的味道');

  // Cooldown blocks immediate second drift
  const r2 = await engine.maybeDriftSignatureFromMoment({
    moment: { tid: 'own-sig-2', content: '云朵像融化的奶油一样软' },
    now: DAYTIME_TS + 3600_000
  });
  assert.equal(r2.synced, false);
  assert.equal(r2.reason, 'cooldown');
});

test('all 4 in-chat social MCP tools work offline with dedup, privacy guard, and rate limits', async () => {
  resetSocialToolRateLimits();
  const dir = fs.mkdtempSync(path.join(tmpDir, 'tools-'));
  const engine = new SocialTopologyEngine({ dataDir: dir, memory: makeMockMemory(), now: () => DAYTIME_TS, log: () => {} });
  setActiveSocialTopology(engine);

  const externalActed = [];
  const watchedPosts = [];
  setActiveQzoneManager({
    markExternalActed: (arg) => externalActed.push(arg),
    watchExternalPost: (arg) => watchedPosts.push(arg)
  });

  const defs = buildToolDefs({ kind: 'private', chatId: '10002' });
  const byName = new Map(defs.map((d) => [d.name, d]));
  for (const name of ['qzone_peek', 'qzone_react', 'qzone_post_moment', 'social_footprint']) {
    assert.ok(byName.has(name), `missing tool ${name}`);
  }

  const obCalls = [];
  const mockCtx = {
    kind: 'private',
    chatId: '10002',
    chatKey: 'private:10002',
    selfId: '100002',
    memory: makeMockMemory(),
    triggerEntries: [{ senderId: '10002' }],
    onebot: {
      selfId: '100002',
      call: async (action, params) => {
        obCalls.push({ action, params });
        if (action === 'get_qzone_feeds') {
          return {
            feeds: [{
              appid: 311,
              key: 'feed-tid-1',
              uin: '10002',
              nickname: '小阳',
              time: Math.floor((DAYTIME_TS - 900_000) / 1000),
              html: '<div class="f-info">刚通关了一款独立游戏，音乐超棒！</div>'
            }]
          };
        }
        if (action === 'like_qzone') return { ok: true };
        if (action === 'comment_qzone') return { comment_id: 'cmt-1' };
        if (action === 'send_qzone_msg') return { tid: 'spont-tid-1' };
        if (action === 'get_profile_like') {
          return {
            favoriteInfo: {
              userInfos: [{ uin: '10002', nick: '小阳', customId: 10, latestTime: Math.floor((Date.now() - 60_000) / 1000) }]
            }
          };
        }
        return {};
      }
    }
  };

  // 1. qzone_peek feed
  const peekRes = await byName.get('qzone_peek').execute(mockCtx, { scope: 'feed', limit: 3 });
  assert.equal(peekRes.isError, false);
  const peekJson = JSON.parse(peekRes.content);
  assert.equal(peekJson.posts.length, 1);
  assert.equal(peekJson.posts[0].tid, 'feed-tid-1');

  // 2. qzone_react like_comment -> marks external acted, passes abstime, & enforces 4/hr cap
  const reactRes = await byName.get('qzone_react').execute(mockCtx, {
    userId: '10002',
    tid: 'feed-tid-1',
    action: 'like_comment',
    comment: '音乐好听的话也分享我听听嘛'
  });
  assert.equal(reactRes.isError, false);
  assert.equal(externalActed.length, 1);
  assert.equal(externalActed[0].tid, 'feed-tid-1');
  const likeCall = obCalls.find((c) => c.action === 'like_qzone');
  assert.ok(likeCall && likeCall.params.abstime > 0, 'like_qzone should receive cached abstime');

  // 3 more hits reach 4/hr cap, 5th should fail
  for (let i = 0; i < 3; i += 1) {
    const r = await byName.get('qzone_react').execute(mockCtx, { userId: '10002', tid: `feed-tid-${i + 2}`, action: 'like' });
    assert.equal(r.isError, false);
  }
  const blockedReact = await byName.get('qzone_react').execute(mockCtx, { userId: '10002', tid: 'feed-tid-99', action: 'like' });
  assert.equal(blockedReact.isError, true);

  // 3. qzone_post_moment blocks privacy leak, publishes clean text, registers watch, enforces cooldown
  const badPost = await byName.get('qzone_post_moment').execute(mockCtx, { content: '加我QQ 123456789 一起玩' });
  assert.equal(badPost.isError, true);

  const goodPost = await byName.get('qzone_post_moment').execute(mockCtx, { content: '今晚云层散开的时候看见一颗很亮的星' });
  assert.equal(goodPost.isError, false);
  assert.equal(watchedPosts.length, 1);
  assert.equal(watchedPosts[0].tid, 'spont-tid-1');

  const cooldownPost = await byName.get('qzone_post_moment').execute(mockCtx, { content: '再发一条看看会不会拦住' });
  assert.equal(cooldownPost.isError, true);

  // 4. social_footprint probes live profile likes & returns friend dossier
  const fpRes = await byName.get('social_footprint').execute(mockCtx, { userId: '10002', liveProbe: true });
  assert.equal(fpRes.isError, false);
  const fpJson = JSON.parse(fpRes.content);
  assert.ok(fpJson.todayProfileLikes.length >= 1);
  assert.equal(fpJson.focusPerson.userId, '10002');
});

test('computeConstellation and console REST routes return valid snapshots and update settings', async () => {
  const dir = fs.mkdtempSync(path.join(tmpDir, 'routes-'));
  const engine = new SocialTopologyEngine({
    dataDir: dir,
    memory: makeMockMemory(),
    fetchImpl: async () => ({ ok: false }),
    now: () => DAYTIME_TS,
    log: () => {}
  });
  engine.recordFeedPulse({ uin: '10002', nickname: '小阳', tid: 'rt-1', content: '去海边吹风了', liked: true, ts: DAYTIME_TS - 1000 });
  engine.recordProfileLikesBatch([{ uin: '10001', nick: '小光', customId: 20, latestTime: Math.floor(DAYTIME_TS / 1000) }], DAYTIME_TS);

  const routes = new Map();
  const mockRouter = { add: (method, p, handler) => routes.set(`${method} ${p}`, handler) };
  const audits = [];
  const emitted = [];
  registerSocialTopologyRoutes(mockRouter, {
    json: (_res, status, data) => ({ status, data }),
    readBody: async (req) => req.body || {},
    socialTopology: engine,
    memory: makeMockMemory(),
    onebot: null,
    auditWrite: (...args) => audits.push(args),
    emit: (ev, payload) => emitted.push({ ev, payload })
  });

  const statusResp = await routes.get('GET /api/social-topology/status')({}, {});
  assert.equal(statusResp.status, 200);
  assert.equal(statusResp.data.ok, true);
  assert.ok(statusResp.data.constellation.length >= 2);

  const cfgResp = await routes.get('POST /api/social-topology/config')({ body: { crossEchoEnabled: false } }, {});
  assert.equal(cfgResp.status, 200);
  assert.equal(cfgResp.data.settings.crossEchoEnabled, false);
  assert.equal(audits.length, 1);
  assert.equal(audits[0][1], 'settings');
  assert.equal(emitted[0].ev, 'social-topology-update');

  const refResp = await routes.get('POST /api/social-topology/refresh')({}, {});
  assert.equal(refResp.status, 200);
  assert.equal(refResp.data.ok, true);
});

test('星图七天回放只汇总可见节点、窗口内的真实记录，不泄漏正文', () => {
  const now = 2000000000000;
  const start = now - 168 * 3600000;
  const row = { uin: '10001', ts: start, content: '不得返回' };
  const state = {
    feedPulses: [row, { ...row, ts: start - 1 }, { ...row, ts: now + 1 }, { ...row, uin: '99999' }],
    commentThreads: [{ ...row, ts: start + 10 }],
    profileLikes: [{ ...row, ts: start + 3600000 }],
    echoHistory: [{ ...row, ts: now }]
  };
  assert.deepEqual(SocialTopologyEngine.prototype.pulseTimeline.call({ state }, [row], now), {
    start, events: [
      { hour: 0, channel: 'qzone', uin: '10001', count: 2 },
      { hour: 1, channel: 'like', uin: '10001', count: 1 },
      { hour: 167, channel: 'echo', uin: '10001', count: 1 }
    ]
  });
});
