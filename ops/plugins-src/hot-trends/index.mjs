// 热梗与热点 v2.0.0：结构化双源解析 + 30 分钟新鲜缓存 + 24 小时断网降级
import { isMainEntry, startPluginServer } from './sdk.mjs';

export const CACHE_KEY = 'cards';
export const FRESH_MS = 30 * 60 * 1000;
export const STALE_FALLBACK_MS = 24 * 3600 * 1000;

export const REQUEST_HEADERS = Object.freeze({
  'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36',
  Accept: 'application/json, text/plain, */*'
});

function cleanTitle(raw) {
  const s = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!s || s.length > 60) return '';
  return s;
}

function pushUniqueTitle(list, seen, raw) {
  const title = cleanTitle(raw);
  if (!title) return;
  const key = title.toLowerCase();
  if (seen.has(key)) return;
  seen.add(key);
  list.push(title);
}

export function parseBilibiliHot(payload, maxItems = 15) {
  const items = Array.isArray(payload?.list)
    ? payload.list
    : (Array.isArray(payload?.data?.list) ? payload.data.list : []);
  const titles = [];
  const seen = new Set();
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (item.is_ad || item.ad) continue;
    pushUniqueTitle(titles, seen, item.show_name || item.keyword || item.name);
    if (titles.length >= maxItems) break;
  }
  return titles.map((title) => ({ kind: '热搜', title, src: 'B站热搜' }));
}

export function parseBaiduHot(payload, maxItems = 15) {
  const cards = Array.isArray(payload?.data?.cards) ? payload.data.cards : [];
  const titles = [];
  const seen = new Set();

  const walkContent = (arr) => {
    for (const entry of arr) {
      if (titles.length >= maxItems) return;
      if (!entry || typeof entry !== 'object') continue;
      if (entry.isTop === true || entry.component === 'ad') continue;
      if (Array.isArray(entry.content)) {
        walkContent(entry.content);
        continue;
      }
      pushUniqueTitle(titles, seen, entry.word || entry.query || entry.title);
    }
  };

  for (const card of cards) {
    if (titles.length >= maxItems) break;
    if (Array.isArray(card?.content)) walkContent(card.content);
  }
  return titles.map((title) => ({ kind: '热搜', title, src: '百度热搜' }));
}

function filterBySource(cards, source = 'all') {
  if (source === 'bilibili') return cards.filter((c) => String(c.src || '').includes('B站'));
  if (source === 'baidu') return cards.filter((c) => String(c.src || '').includes('百度'));
  return cards;
}

export function createTools(host, { now = () => Date.now() } = {}) {
  async function collect() {
    const cards = [];
    const errors = [];

    try {
      const bili = await host.httpGetJson('https://s.search.bilibili.com/main/hotword', { headers: REQUEST_HEADERS });
      cards.push(...parseBilibiliHot(bili, 15));
    } catch (err) {
      errors.push(`B站:${err?.message ?? err}`);
    }

    try {
      const baidu = await host.httpGetJson('https://top.baidu.com/api/board?platform=wise&tab=realtime', { headers: REQUEST_HEADERS });
      cards.push(...parseBaiduHot(baidu, 15));
    } catch (err) {
      errors.push(`百度:${err?.message ?? err}`);
    }

    // Cross-source deduplication preserving order
    const deduped = [];
    const seen = new Set();
    for (const card of cards) {
      const k = String(card.title || '').toLowerCase();
      if (!k || seen.has(k)) continue;
      seen.add(k);
      deduped.push(card);
    }

    const payload = {
      at: new Date(now()).toISOString(),
      cards: deduped.slice(0, 30),
      errors
    };
    if (payload.cards.length) {
      await host.storageSet(CACHE_KEY, payload);
    }
    await host.log(
      payload.cards.length ? 'info' : 'warn',
      `抓取完成：${payload.cards.length} 张卡片${errors.length ? `（${errors.join('; ')}）` : ''}`
    );
    return payload;
  }

  async function readCache() {
    const val = await host.storageGet(CACHE_KEY);
    return val && Array.isArray(val.cards) ? val : null;
  }

  const hot_brief = async (args) => {
    const limit = Math.min(Math.max(Number(args?.limit) || 12, 1), 30);
    const source = ['all', 'bilibili', 'baidu'].includes(args?.source) ? args.source : 'all';
    const cache = await readCache();
    const cacheAt = Date.parse(cache?.at || 0) || 0;
    const ageMs = cacheAt > 0 ? Math.max(0, now() - cacheAt) : Infinity;
    const isFresh = Boolean(cache && cache.cards.length && ageMs <= FRESH_MS);

    let active = cache;
    let stale = false;
    let degraded = false;

    if (args?.refresh === true || !isFresh) {
      try {
        const collected = await collect();
        if (collected.cards.length) {
          active = collected;
        } else if (cache && cache.cards.length && ageMs <= STALE_FALLBACK_MS) {
          active = cache;
          stale = true;
          degraded = true;
        } else {
          active = collected;
        }
      } catch {
        if (cache && cache.cards.length && ageMs <= STALE_FALLBACK_MS) {
          active = cache;
          stale = true;
          degraded = true;
        }
      }
    }

    if (!active || !active.cards.length) {
      return { count: 0, stale: false, source, note: '暂时没抓到内容（接口不可达），过一会儿再试', items: [] };
    }
    const filtered = filterBySource(active.cards, source);
    return {
      count: Math.min(limit, filtered.length),
      fetchedAt: active.at,
      source,
      stale,
      ...(degraded ? { degraded: true, note: '上游暂不可达，已降级返回 24 小时内缓存热搜' } : {}),
      items: filtered.slice(0, limit)
    };
  };

  return {
    tools: { hot_brief },
    collect
  };
}

if (isMainEntry(import.meta.url)) {
  let instance = null;
  startPluginServer({
    tools: (host) => {
      instance = createTools(host);
      return instance.tools;
    },
    onSchedule: async () => {
      await instance.collect();
    }
  });
}
