// 梗百科查询（meme_lookup 的补位；从 tools/tools-core.js 机械切出，逻辑不变）。
import { safeFetch } from '../llm/safe-fetch.js';
import { learnWikiEntry } from '../memes/store.js';

// 梗百科查询（meme_lookup 的补位）：本群梗库没有这个词时，去萌娘百科 API 取释义。
// 为什么经 r.jina.ai：萌娘百科整站挂着 Cloudflare 挑战，服务器直连只能拿到 "Just a moment…"；
// r.jina.ai 是公开的正文抽取服务，连 api.php 的 JSON 也能取回来。取不到再退维基百科摘要。
// 结果按词缓存 6 小时 —— 同一个梗不会每次问都打一遍外网。
const WIKI_CACHE = new Map();
const WIKI_TTL_MS = 6 * 3600_000;

async function wikiFetchText(url, signal, maxBytes) {
  const res = await safeFetch(url, { maxBytes, signal, headers: { Accept: 'text/plain, application/json' } });
  if (res.statusCode >= 400) throw new Error(`HTTP ${res.statusCode}`);
  return res.body || '';
}

/** 响应体可能是纯 JSON，也可能被抽取服务裹了说明文字：取第一个能解析的对象。 */
function parseLooseJson(text) {
  const raw = String(text || '');
  const start = raw.indexOf('{');
  if (start < 0) return null;
  try { return JSON.parse(raw.slice(start)); } catch { /* 再试截到最后一个 } */ }
  const end = raw.lastIndexOf('}');
  if (end > start) {
    try { return JSON.parse(raw.slice(start, end + 1)); } catch { /* 放弃 */ }
  }
  return null;
}

export async function lookupMemeWiki(query, signal) {
  const key = String(query || '').trim().slice(0, 40);
  if (!key) return null;
  const hit = WIKI_CACHE.get(key);
  if (hit && Date.now() - hit.at < WIKI_TTL_MS) return hit.value;

  // ⓪ 梗wiki（cnmeme.wiki，中文网络梗百科，最对口）：公开 API，不需要 Key
  try {
    const url = 'https://cnmeme.wiki/api/v1/public/memes?limit=5&q=' + encodeURIComponent(key);
    const data = parseLooseJson(await wikiFetchText(url, signal, 200000));
    const items = Array.isArray(data?.items) ? data.items : [];
    const lower = key.toLowerCase();
    const names = (it) => [it?.title, it?.slug, ...(it?.aliases || []), ...(it?.keywords || [])]
      .map((n) => String(n || '').toLowerCase()).filter(Boolean);
    // Unrelated first search result is not a confirmed definition.
    const exactPicks = items.filter((it) => names(it).includes(lower));
    const pick = exactPicks.length === 1 ? exactPicks[0] : null;
    // 只要 summary 就只有「来源」，接梗需要的「用法」在详情正文里 —— 拉详情按小节抽
    const htmlToText = (html) => String(html || '')
      .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<\/(p|div|li|h[1-6])>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/[ \t]+/g, ' ').trim();
    let excerpt = String(pick?.summary || '').replace(/\s+/g, ' ').trim();
    let usageText = '';
    try {
      const dUrl = 'https://cnmeme.wiki/api/v1/public/memes/' + encodeURIComponent(String(pick?.slug || ''));
      const detail = parseLooseJson(await wikiFetchText(dUrl, signal, 400000))?.item || null;
      if (detail && detail.content_html) {
        const full = htmlToText(detail.content_html);
        const pickSection = (name) => {
          const re = new RegExp(name + '\\s*\\n([\\s\\S]*?)(?=\\n(?:来源|用法|演化|背景|示例|相关)\\s*\\n|$)');
          const hit = full.match(re);
          return hit ? hit[1].replace(/\s+/g, ' ').trim() : '';
        };
        const src = pickSection('来源') || excerpt;
        const usage = pickSection('用法');
        usageText = usage;
        excerpt = [
          src ? `来源：${src.slice(0, 260)}` : '',
          usage ? `用法：${usage.slice(0, 300)}` : ''
        ].filter(Boolean).join('｜') || excerpt;
      }
    } catch { /* 详情拿不到就退回 summary */ }
    if (pick && excerpt) {
      const value = { source: '梗wiki', title: pick.title || key, excerpt, usage: usageText.slice(0, 300), tags: (pick.tags || []).slice(0, 6) };
      // 查到就学进去：下次不用再联网，提示词里也能直接带上释义
      try {
        learnWikiEntry({
          slug: pick.slug, term: pick.title || key, aliases: pick.aliases || [],
          keywords: pick.keywords || [], meaning: excerpt, usage: usageText, tags: pick.tags || [],
          updatedAt: pick.updated_at || ''
        });
      } catch { /* 学不会不影响这次回答 */ }
      WIKI_CACHE.set(key, { at: Date.now(), value });
      if (WIKI_CACHE.size > 200) WIKI_CACHE.clear();
      return value;
    }
  } catch { /* 落到萌娘百科 */ }

  // ① 萌娘百科（ACG 与网络梗的权威源）：走 api.php 的纯文本摘要，避开页面样板文字
  try {
    const api = 'https://r.jina.ai/https://zh.moegirl.org.cn/api.php?action=query&prop=extracts'
      + `&exchars=900&explaintext=1&format=json&redirects=1&titles=${encodeURIComponent(key)}`;
    const data = parseLooseJson(await wikiFetchText(api, signal, 60000));
    const page = Object.values(data?.query?.pages || {})[0] || {};
    const excerpt = String(page.extract || '').replace(/\s+/g, ' ').trim().slice(0, 700);
    if (excerpt && !/找不到这个页面|尚未收录|页面不存在/.test(excerpt.slice(0, 80))) {
      const value = { source: '萌娘百科', title: page.title || key, excerpt };
      WIKI_CACHE.set(key, { at: Date.now(), value });
      if (WIKI_CACHE.size > 200) WIKI_CACHE.clear();
      return value;
    }
  } catch { /* 落到维基 */ }

  // ② 维基百科摘要（稳定的兜底，定义类词条够用）
  try {
    const url = `https://zh.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(key)}`;
    const data = parseLooseJson(await wikiFetchText(url, signal, 20000));
    const excerpt = String(data?.extract || '').replace(/\s+/g, ' ').trim().slice(0, 500);
    if (excerpt) {
      const value = { source: '维基百科', title: data?.title || key, excerpt };
      WIKI_CACHE.set(key, { at: Date.now(), value });
      if (WIKI_CACHE.size > 200) WIKI_CACHE.clear();
      return value;
    }
  } catch { /* 忽略 */ }

  WIKI_CACHE.set(key, { at: Date.now(), value: null });   // 查不到也缓存，避免反复打外网
  return null;
}
