import assert from 'node:assert/strict';
import test from 'node:test';
import { CACHE_KEY, createTools, parseBaiduHot, parseBilibiliHot } from './index.mjs';

function makeMockHost({ initial = {}, httpMap = {}, failHttp = false } = {}) {
  const store = new Map(Object.entries(initial));
  const logs = [];
  const httpCalls = [];
  return {
    store,
    logs,
    httpCalls,
    async storageGet(k) { return store.has(k) ? structuredClone(store.get(k)) : null; },
    async storageSet(k, v) { store.set(k, structuredClone(v)); },
    async httpGetJson(url) {
      httpCalls.push(url);
      if (failHttp) throw new Error('network down');
      for (const [needle, data] of Object.entries(httpMap)) {
        if (url.includes(needle)) return structuredClone(data);
      }
      throw new Error(`No fixture for ${url}`);
    },
    async log(level, message) { logs.push({ level, message }); }
  };
}

test('structured parsers extract clean titles, drop pinned/ads, and dedup', () => {
  const bili = parseBilibiliHot({
    list: [
      { show_name: '双城之战大结局', keyword: '双城之战' },
      { show_name: '广告推广位', is_ad: true },
      { keyword: '双城之战大结局' },
      { keyword: '独立游戏新作' }
    ]
  });
  assert.deepEqual(bili.map((x) => x.title), ['双城之战大结局', '独立游戏新作']);
  assert.equal(bili[0].src, 'B站热搜');

  const baidu = parseBaiduHot({
    data: {
      cards: [
        {
          content: [
            { isTop: true, word: '置顶官宣忽略' },
            { content: [{ word: 'AI 开源新突破' }, { query: '冬日热饮配方' }] },
            { word: 'AI 开源新突破' }
          ]
        }
      ]
    }
  });
  assert.deepEqual(baidu.map((x) => x.title), ['AI 开源新突破', '冬日热饮配方']);
  assert.equal(baidu[0].src, '百度热搜');
});

test('hot_brief uses 30-min fresh cache without HTTP and filters by source', async () => {
  let t = Date.parse('2026-11-19T06:00:00Z');
  const host = makeMockHost({
    httpMap: {
      bilibili: { list: [{ show_name: 'B站热点1' }, { show_name: '共同话题' }] },
      baidu: { data: { cards: [{ content: [{ word: '共同话题' }, { word: '百度热点1' }] }] } }
    }
  });
  const { tools } = createTools(host, { now: () => t });

  const first = await tools.hot_brief({ refresh: true });
  assert.equal(host.httpCalls.length, 2);
  assert.equal(first.count, 3, 'cross-source duplicate should be collapsed to 3 unique items');
  assert.equal(first.stale, false);

  t += 10 * 60 * 1000; // within 30m fresh TTL
  const cachedBili = await tools.hot_brief({ source: 'bilibili' });
  assert.equal(host.httpCalls.length, 2, 'fresh cache read should make 0 new HTTP requests');
  assert.deepEqual(cachedBili.items.map((i) => i.title), ['B站热点1', '共同话题']);
});

test('hot_brief degrades gracefully to 24h stale cache when upstream fails', async () => {
  let t = Date.parse('2026-11-19T06:00:00Z');
  const host = makeMockHost({
    initial: {
      [CACHE_KEY]: {
        at: '2026-11-19T04:00:00Z',
        cards: [{ kind: '热搜', title: '缓存保底热词', src: '百度热搜' }],
        errors: []
      }
    },
    failHttp: true
  });
  const { tools } = createTools(host, { now: () => t });

  // Cache is 2 hours old (>30min fresh, <=24h fallback)
  const res = await tools.hot_brief({ limit: 5 });
  assert.equal(res.count, 1);
  assert.equal(res.stale, true);
  assert.equal(res.degraded, true);
  assert.equal(res.items[0].title, '缓存保底热词');
});
