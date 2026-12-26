// 以图搜源工具：直接查询 iqdb（二次元插画/人物图库）与 trace.moe（番剧画面），
// 可选 SauceNAO（仅在显式配置 saucenaoApiKey 时使用；绝不匿名撞 Cloudflare，也不请求 ascii2d POST）。
import { getConfig } from '../core/config.js';
import { safeFetchBinary, validateImageUrl } from '../llm/safe-fetch.js';
import { detectImageMime } from '../llm/gemini-media-inline.js';
import { sanitizeUserText } from '../core/util.js';

const DEFAULT_TIMEOUT_MS = 8000;
export const MAX_WEB_SEARCH_PER_RUN = 4;

export async function runCappedWebSearch(ctx, args, webSearchFn, { ok, err }) {
  try {
    const count = ctx?.session ? (ctx.session._webSearchExecCount = (Number(ctx.session._webSearchExecCount) || 0) + 1) : 1;
    if (count > MAX_WEB_SEARCH_PER_RUN) {
      return ok({
        query: String(args?.query ?? ''),
        results: [],
        capped: true,
        limit: MAX_WEB_SEARCH_PER_RUN,
        note: `本轮 web_search 已达上限（${MAX_WEB_SEARCH_PER_RUN} 次），已停止继续联网检索。请根据已有线索直接回复，不知道就坦白说，勿重复试错。`
      });
    }
    const result = await webSearchFn(String(args?.query ?? ''), { meme: args?.meme === true, signal: ctx?.signal });
    const warning = count >= 3 ? `本轮已搜索 ${count}/${MAX_WEB_SEARCH_PER_RUN} 次，请结合已有结果尽快作答，避免连续盲搜。` : undefined;
    if (!result.results.length) {
      return ok({ query: result.query, results: [], ...(warning ? { warning } : {}), note: '没有搜到结果，试试换关键词或更具体的说法。' });
    }
    return ok({
      ...result,
      ...(warning ? { warning } : {}),
      results: result.results.map((item) => ({
        ...item,
        title: sanitizeUserText(String(item?.title ?? '')),
        snippet: sanitizeUserText(String(item?.snippet ?? ''))
      }))
    });
  } catch (error) {
    return err(`搜索失败：${error?.message ?? error}`);
  }
}

function stripHtmlTags(text) {
  return String(text || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseIqdbHtml(html) {
  const source = String(html || '');
  if (!source || (/No relevant matches/i.test(source) && !/Best match|Additional match|Possible match/i.test(source))) {
    return [];
  }
  const tables = source.match(/<table[\s\S]*?<\/table>/gi) || [];
  const results = [];
  for (const table of tables) {
    if (/Your image|No relevant matches/i.test(table)) continue;
    const simMatch = table.match(/(\d{1,3})\s*%\s*similarity/i);
    if (!simMatch) continue;
    const similarity = Math.max(0, Math.min(100, Number(simMatch[1]) || 0));
    const headerMatch = table.match(/<th[^>]*>([\s\S]*?)<\/th>/i);
    const label = stripHtmlTags(headerMatch?.[1] || 'Match');
    const hrefMatch = table.match(/href\s*=\s*["']((?:https?:)?\/\/[^"']+)["']/i);
    let url = hrefMatch ? hrefMatch[1] : '';
    if (url.startsWith('//')) url = `https:${url}`;
    const imgMetaMatch = table.match(/(?:title|alt)\s*=\s*["']([^"']*Tags:[^"']*)["']/i);
    let tags = '';
    if (imgMetaMatch) {
      const tagPart = imgMetaMatch[1].match(/Tags:\s*([^\n"']+)/i);
      tags = sanitizeUserText(stripHtmlTags(tagPart ? tagPart[1] : imgMetaMatch[1])).slice(0, 260);
    }
    const dimMatch = table.match(/(\d+\s*[×x]\s*\d+)/i);
    results.push({
      source: 'iqdb',
      label,
      similarity,
      url,
      tags,
      dimensions: dimMatch ? dimMatch[1].replace(/\s+/g, '') : ''
    });
  }
  return results.sort((a, b) => b.similarity - a.similarity);
}

export function parseTraceMoeJson(data) {
  const raw = Array.isArray(data?.result) ? data.result : [];
  return raw
    .filter((r) => r && Number.isFinite(Number(r.similarity)))
    .map((r) => {
      const anilist = r.anilist || {};
      const titleObj = anilist.title || {};
      const title = sanitizeUserText(String(titleObj.native || titleObj.romaji || titleObj.english || '')).slice(0, 120);
      return {
        source: 'trace.moe',
        similarity: Math.max(0, Math.min(100, Math.round(Number(r.similarity) * 100))),
        title,
        titleNative: sanitizeUserText(String(titleObj.native || '')).slice(0, 120),
        titleRomaji: sanitizeUserText(String(titleObj.romaji || '')).slice(0, 120),
        synonyms: Array.isArray(anilist.synonyms)
          ? anilist.synonyms.slice(0, 4).map((s) => sanitizeUserText(String(s || '')).slice(0, 80)).filter(Boolean)
          : [],
        episode: r.episode ?? null,
        filename: sanitizeUserText(String(r.filename || '')).slice(0, 120),
        isAdult: Boolean(anilist.isAdult)
      };
    })
    .sort((a, b) => b.similarity - a.similarity);
}

export function parseSauceNaoJson(data) {
  const raw = Array.isArray(data?.results) ? data.results : [];
  return raw
    .filter((r) => r && r.header)
    .map((r) => ({
      source: 'saucenao',
      similarity: Math.max(0, Math.min(100, Math.round(Number(r.header?.similarity || 0)))),
      indexName: sanitizeUserText(String(r.header?.index_name || '')).slice(0, 120),
      title: sanitizeUserText(String(r.data?.title || r.data?.source || '')).slice(0, 140),
      characters: sanitizeUserText(String(r.data?.characters || '')).slice(0, 140),
      material: sanitizeUserText(String(r.data?.material || '')).slice(0, 140),
      extUrls: Array.isArray(r.data?.ext_urls) ? r.data.ext_urls.slice(0, 3) : []
    }))
    .sort((a, b) => b.similarity - a.similarity);
}

export function classifyReverseSearchConfidence(iqdbMatches = [], traceMoeMatches = [], saucenaoMatches = []) {
  const topIqdb = iqdbMatches[0]?.similarity || 0;
  const topTrace = traceMoeMatches[0]?.similarity || 0;
  const topSauce = saucenaoMatches[0]?.similarity || 0;
  if (topIqdb >= 80 || topTrace >= 88 || topSauce >= 80) return 'high';
  if (topIqdb >= 60 || topTrace >= 78 || topSauce >= 60) return 'medium';
  return 'low';
}

function buildTimedSignal(signal, timeoutMs) {
  const timerSignal = AbortSignal.timeout(Math.max(1000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS));
  if (!signal) return timerSignal;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([signal, timerSignal]);
  return timerSignal;
}

export async function searchImageReverse(imageBuffer, {
  mime = 'image/jpeg',
  saucenaoApiKey = '',
  signal = null,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS
} = {}) {
  if (!Buffer.isBuffer(imageBuffer) || !imageBuffer.length) {
    throw new Error('图片数据为空，无法搜源');
  }
  if (typeof fetchImpl !== 'function') {
    throw new Error('当前运行时缺少 fetch 支持');
  }
  const cleanMime = String(mime || 'image/jpeg').split(';')[0].trim() || 'image/jpeg';
  const ext = cleanMime.split('/')[1]?.replace(/[^a-z0-9]/gi, '') || 'jpg';
  const reqSignal = buildTimedSignal(signal, timeoutMs);
  const errors = [];

  const postMultipart = async (url, fieldName) => {
    reqSignal.throwIfAborted();
    const form = new FormData();
    form.append(fieldName, new Blob([imageBuffer], { type: cleanMime }), `query.${ext}`);
    const res = await fetchImpl(url, {
      method: 'POST',
      body: form,
      signal: reqSignal,
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/126.0.0.0' }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res;
  };

  const tasks = [
    postMultipart('https://iqdb.org/', 'file').then(async (r) => parseIqdbHtml(await r.text())),
    postMultipart('https://api.trace.moe/search?anilistInfo', 'image').then(async (r) => parseTraceMoeJson(await r.json()))
  ];
  const apiKey = String(saucenaoApiKey || '').trim();
  if (apiKey) {
    const sauceUrl = `https://saucenao.com/search.php?output_type=2&numres=5&api_key=${encodeURIComponent(apiKey)}`;
    tasks.push(postMultipart(sauceUrl, 'file').then(async (r) => parseSauceNaoJson(await r.json())));
  }

  const settled = await Promise.allSettled(tasks);
  const iqdb = settled[0].status === 'fulfilled' ? settled[0].value.slice(0, 5) : [];
  if (settled[0].status === 'rejected') errors.push(`iqdb: ${String(settled[0].reason?.message || settled[0].reason).slice(0, 80)}`);
  const traceMoe = settled[1].status === 'fulfilled' ? settled[1].value.slice(0, 5) : [];
  if (settled[1].status === 'rejected') errors.push(`trace.moe: ${String(settled[1].reason?.message || settled[1].reason).slice(0, 80)}`);
  let saucenao = [];
  if (apiKey && settled[2]) {
    if (settled[2].status === 'fulfilled') saucenao = settled[2].value.slice(0, 5);
    else errors.push(`saucenao: ${String(settled[2].reason?.message || settled[2].reason).slice(0, 80)}`);
  }

  const bestSimilarity = Math.max(0, iqdb[0]?.similarity || 0, traceMoe[0]?.similarity || 0, saucenao[0]?.similarity || 0);
  const confidence = classifyReverseSearchConfidence(iqdb, traceMoe, saucenao);
  const hint = confidence === 'low'
    ? '相似度较低（<60% 或无匹配），可能是小众二创/表情包二改/未收录图片，切勿把低相似候选当成确定答案；认不出来就直接坦白说不认识或反问对方。'
    : '已有较高相似度候选，可结合 tags/title/url 确认角色与出处（若要核对译名可辅以 1 次 web_search）。';

  return {
    confidence,
    bestSimilarity,
    iqdb,
    traceMoe,
    ...(apiKey ? { saucenao } : {}),
    ...(errors.length ? { errors } : {}),
    hint
  };
}

async function resolveImageBufferForSearch(ctx, args, { visibleEntry, midHint, currentMessageImageUrls }) {
  const directUrl = String(args?.url || '').trim();
  let rawUrl = directUrl;
  if (!rawUrl && args?.messageId != null && String(args.messageId).trim() !== '') {
    const entry = visibleEntry(ctx, args.messageId);
    if (!entry) return { error: `当前会话找不到消息 ${args.messageId}。${midHint(ctx)}` };
    const viewables = (await currentMessageImageUrls(ctx, entry)).filter((item) => item?.kind !== 'video' && item.url);
    if (!viewables.length) return { error: `消息 ${args.messageId} 里没有可用于识图的静态/表情图片` };
    const idx = Math.max(0, Math.min(viewables.length - 1, Number(args.mediaIndex) || 0));
    rawUrl = String(viewables[idx]?.url || '').trim();
  }
  if (!rawUrl) {
    return { error: `请传 messageId（#数字）或图片 url。${midHint(ctx)}` };
  }
  if (rawUrl.startsWith('base64://')) {
    const buffer = Buffer.from(rawUrl.slice('base64://'.length), 'base64');
    if (!buffer.length || buffer.length > 8 * 1024 * 1024) return { error: '图片为空或超过 8 MiB' };
    const mime = detectImageMime(buffer) || 'image/jpeg';
    return { buffer, mime };
  }
  const safeUrl = await validateImageUrl(rawUrl, { signal: ctx?.signal });
  const { buffer, contentType } = await safeFetchBinary(safeUrl, 8 * 1024 * 1024, ctx?.signal);
  if (!buffer?.length) return { error: '下载到的图片内容为空' };
  const mime = detectImageMime(buffer) || String(contentType || 'image/jpeg').split(';')[0];
  return { buffer, mime };
}

export function createReverseImageToolDef({ ok, err, visibleEntry, midHint, currentMessageImageUrls }) {
  return {
    name: 'reverse_image_search',
    description: '以图搜源 / 识别动漫游戏角色与出处（同时查 iqdb 插画库与 trace.moe 番剧库）。遇到拿不准的动漫角色、表情包原图、画风或截图作品时先调用本工具，不要靠视觉特征词去 web_search 盲猜。传 messageId（#数字）或图片 url。',
    parameters: {
      type: 'object',
      properties: {
        messageId: { type: ['integer', 'string'], description: '包含目标图片/表情的消息 id（#数字）' },
        url: { type: 'string', description: '可选：图片 http(s) URL（优先推荐直接传 messageId）' },
        mediaIndex: { type: 'integer', description: '可选：消息包含多张图时的序号（从 0 开始，默认 0）' }
      }
    },
    async execute(ctx, args) {
      try {
        const resolved = await resolveImageBufferForSearch(ctx, args, { visibleEntry, midHint, currentMessageImageUrls });
        ctx.signal?.throwIfAborted();
        if (resolved.error) return err(resolved.error, { reportIncident: false });
        const saucenaoApiKey = String(getConfig()?.webSearch?.saucenaoApiKey || '').trim();
        const result = await searchImageReverse(resolved.buffer, {
          mime: resolved.mime,
          saucenaoApiKey,
          signal: ctx?.signal
        });
        return ok({ sourceMessageId: args?.messageId ?? null, ...result });
      } catch (error) {
        return err(`以图搜源失败：${String(error?.message ?? error).slice(0, 140)}`, { reportIncident: false });
      }
    }
  };
}
