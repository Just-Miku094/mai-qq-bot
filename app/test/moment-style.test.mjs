import assert from 'node:assert/strict';
import test from 'node:test';
import {
  pickLifeFeedIdeas,
  pickMomentFormat,
  resolvePersonaInterests,
  sampleMomentStickers,
  stanzaTemplateReason,
  summarizeRecentPostsForPrompt
} from '../src/llm/moment-style.js';

test('pickMomentFormat 按 45%/30%/20%/5% 比例抽中对应形态', () => {
  assert.equal(pickMomentFormat(() => 0.0).id, 'one_liner');
  assert.equal(pickMomentFormat(() => 0.44).id, 'one_liner');
  assert.equal(pickMomentFormat(() => 0.50).id, 'photo_caption');
  assert.equal(pickMomentFormat(() => 0.80).id, 'short_casual');
  assert.equal(pickMomentFormat(() => 0.96).id, 'story_spark');
});

test('summarizeRecentPostsForPrompt 压缩历史排版防止自我克隆', () => {
  const summary = summarizeRecentPostsForPrompt([
    { status: 'skipped', dayKey: '2026-11-22', content: '' },
    { status: 'published', dayKey: '2026-11-22', content: '第一行\n\n第二行\n……转折结尾' }
  ], 6);
  assert.equal(summary.length, 1);
  assert.equal(summary[0].day, '2026-11-22');
  assert.equal(summary[0].topic.includes('\n'), false);
});

test('stanzaTemplateReason 拦截三段分行散文诗与……转折，放行正常短句与双句短段', () => {
  const bad3Para = '第一句铺垫\n第二句铺垫\n\n中间转折\n继续铺\n\n结尾总结';
  assert.match(stanzaTemplateReason(bad3Para), /三段以上/);

  const badLines = '一行\n两行\n三行\n四行\n五行';
  assert.match(stanzaTemplateReason(badLines), /每句回车换行/);

  const badEllipsis = '随便发一句\n\n……其实也就那样吧';
  assert.match(stanzaTemplateReason(badEllipsis), /……/);

  assert.equal(stanzaTemplateReason('下午天突然晴了，真想溜出去吹吹海风'), '');
  assert.equal(stanzaTemplateReason('刚刚刷到那首翻唱还挺上头，单曲循环半天了\n晚饭干脆整点甜口的好了'), '');
});

test('pickLifeFeedIdeas 按来源分桶均衡抽样且避开近期提过的条目', () => {
  const candidates = [
    { title: '【已聊过】鸣潮新角色演示视频', url: 'https://b23.tv/used', via: 'search:鸣潮' },
    { title: '热门视频A', url: 'https://b23.tv/pop1', via: 'popular' },
    { title: '热门视频B', url: 'https://b23.tv/pop2', via: 'popular' },
    { title: '星铁二创视频', url: 'https://b23.tv/sr1', via: 'search:星铁' },
    { title: '国家队混剪视频', url: 'https://b23.tv/df1', via: 'search:Darling' }
  ];
  const recent = [{ day: '2026-11-22', topic: '刚刚看了鸣潮新角色演示视频挺帅的' }];
  const picked = pickLifeFeedIdeas(candidates, recent, () => 0.1, 3);
  assert.equal(picked.length, 3);
  assert.ok(!picked.some((p) => p.url === 'https://b23.tv/used'));
  assert.equal(new Set(picked.map((p) => p.via)).size, 3);
});

test('sampleMomentStickers 优先避开最近用过的贴纸且支持随机打散', () => {
  const entries = Array.from({ length: 15 }, (_, i) => ({
    id: `s${i + 1}`,
    url: `https://example.com/${i + 1}.png`,
    hidden: false
  }));
  const sampled = sampleMomentStickers(entries, ['s1', 's2', 's3'], () => 0.3, 12);
  assert.equal(sampled.length, 12);
  assert.ok(!sampled.some((s) => ['s1', 's2', 's3'].includes(s.id)));
});

test('resolvePersonaInterests 为自定义 02 卡提供兴趣兜底并完整保留内置卡', () => {
  const builtin = { topics: ['深海'], stances: ['慢热'] };
  assert.deepEqual(resolvePersonaInterests({ botName: '02' }, builtin), builtin);

  const custom02 = resolvePersonaInterests({ botName: '02', roleText: '你是 02 (Zero Two)' }, { topics: [], stances: [] });
  assert.ok(custom02.topics.length >= 4);
  assert.ok(custom02.stances.length >= 2);
});
