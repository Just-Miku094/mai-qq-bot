// Gemini 原生多模态中枢：共享视觉 LRU 缓存、高清图/视频故事板转换，以及首轮触发媒体自动随消息内联。
import { assertImageGeometry } from '../tools/media-geometry.js';
import { mediaPrefix, readSpoolBuffer, isSpoolInput } from '../core/media-spool.js';
import { useMediaSource } from '../core/media-source.js';
import { mediaError, MEDIA_START_BYTES, withMediaBudget } from '../core/media-budget.js';
import { createHash } from 'node:crypto';
import { detectFileImageMime, detectVideoContainer } from '../core/media-file.js';
import { quotedMediaMid, withMediaSources } from '../core/media-reads.js';
import { sanitizeUserText } from '../core/util.js';
import { videoReplyHint } from './video-reply.js';
import { recentVisualForQuestion } from './visual-followup.js';
import { messageVisuals, readVisualUrl } from './message-visuals.js';
import { safeFetchBinary, validateImageUrl } from './safe-fetch.js';
import { canReadQuotedImage, visualContinuityHint } from './visual-continuity.js';
import {
  convertGifToStillStrip,
  convertStillImageToJpeg,
  convertVideoToStoryboard,
  convertOversizedImageToJpeg
} from '../tools/image-downsample.js';

const CACHE_MAX_ENTRIES = 24;
const CACHE_MAX_TOTAL_BYTES = 18 * 1024 * 1024;
const CACHE_TTL_MS = 15 * 60 * 1000;
const VISION_MIME = new Set(['image/png', 'image/jpeg', 'image/webp']);
const INLINE_MAX_VISUAL_ITEMS = 4;
const INLINE_ITEM_TIMEOUT_MS = 10000;
const INLINE_VIDEO_TIMEOUT_MS = 35000;

const visualCache = new Map();
let cacheTotalBytes = 0;

function evictExpired(now = Date.now()) {
  for (const [key, entry] of visualCache.entries()) {
    if (now - entry.at >= CACHE_TTL_MS) {
      cacheTotalBytes -= entry.bytes;
      visualCache.delete(key);
    }
  }
}

export function clearVisualMediaCache() {
  visualCache.clear();
  cacheTotalBytes = 0;
}

export function visualCacheStats() {
  evictExpired();
  return { entries: visualCache.size, bytes: cacheTotalBytes, maxEntries: CACHE_MAX_ENTRIES, maxBytes: CACHE_MAX_TOTAL_BYTES };
}

export function getCachedVisual(key) {
  if (!key) return null;
  const entry = visualCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.at >= CACHE_TTL_MS) {
    cacheTotalBytes -= entry.bytes;
    visualCache.delete(key);
    return null;
  }
  visualCache.delete(key);
  visualCache.set(key, entry);
  return entry;
}

export function setCachedVisual(key, value) {
  if (!key || !value?.dataUrl) return;
  const bytes = Buffer.byteLength(value.dataUrl, 'utf8');
  if (bytes > 6 * 1024 * 1024) return;
  evictExpired();
  const prev = visualCache.get(key);
  if (prev) {
    cacheTotalBytes -= prev.bytes;
    visualCache.delete(key);
  }
  const stored = { ...value, bytes, at: Date.now() };
  visualCache.set(key, stored);
  cacheTotalBytes += bytes;
  while (visualCache.size > CACHE_MAX_ENTRIES || cacheTotalBytes > CACHE_MAX_TOTAL_BYTES) {
    const oldestKey = visualCache.keys().next().value;
    if (!oldestKey) break;
    const old = visualCache.get(oldestKey);
    cacheTotalBytes -= old?.bytes || 0;
    visualCache.delete(oldestKey);
  }
}

export function detectImageMime(buf) {
  return detectFileImageMime(buf) || null;
}

const IMAGE_CAP = 12 * 1024 * 1024;
const SOURCE_CAP = 64 * 1024 * 1024;

export async function toVisionImage(buffer, mime, signal) {
  return withMediaBudget({ bytes: buffer?.length, signal }, () => prepareImage(buffer, mime, signal));
}

async function prepareImage(buffer, mime, signal) {
  signal?.throwIfAborted();
  const isGif = mime === 'image/gif';
  if (VISION_MIME.has(mime) || isGif) {
    if (!assertImageGeometry(mediaPrefix(buffer), mime)) throw mediaError('decode', '图片尺寸无法识别');
  }
  let jpeg;
  if (buffer.length > IMAGE_CAP) jpeg = await convertOversizedImageToJpeg(buffer, signal);
  else if (isGif) jpeg = await convertGifToStillStrip(buffer, signal);
  else if (!VISION_MIME.has(mime)) jpeg = await convertStillImageToJpeg(buffer, signal);
  signal?.throwIfAborted();
  if (jpeg?.length) return { dataUrl: `data:image/jpeg;base64,${jpeg.toString('base64')}`, isGif };
  if (!isGif && !VISION_MIME.has(mime)) throw mediaError('decode', '图片格式暂不支持');
  const image = isSpoolInput(buffer) ? await readSpoolBuffer(buffer, signal) : buffer;
  return { dataUrl: `data:${mime};base64,${image.toString('base64')}`, isGif };
}

export async function toVisionDataUrl(buffer, mime, signal) {
  return (await toVisionImage(buffer, mime, signal)).dataUrl;
}

function fetchSource(url, signal, local, kind, consume) {
  return useMediaSource(signal, kind, async (deadline, reserveBytes, createSink) => {
    if (local) return { buffer: Buffer.from(url.slice('base64://'.length), 'base64') };
    const safeUrl = await validateImageUrl(url, { signal: deadline });
    deadline.throwIfAborted();
    return safeFetchBinary(safeUrl, SOURCE_CAP, deadline, { reserveBytes, createSink });
  }, consume);
}

export async function downloadImageWithMeta(url, signal, { cacheKey = '', useCache = true } = {}) {
  signal?.throwIfAborted();
  const rawUrl = String(url || '').trim();
  const local = rawUrl.startsWith('base64://');
  if (local && rawUrl.length - 'base64://'.length > Math.ceil(IMAGE_CAP / 3) * 4) {
    throw mediaError('input', '本地表情图片超过 12 MiB');
  }
  const key = useCache ? cacheKey || (local
    ? `b64:${createHash('sha1').update(rawUrl).digest('hex')}` : `img:${rawUrl}`) : '';
  const hit = getCachedVisual(key);
  if (hit) return { dataUrl: hit.dataUrl, isGif: !!hit.isGif, fromCache: true };
  return withMediaBudget({ bytes: local ? IMAGE_CAP : MEDIA_START_BYTES, signal }, async () => {
    // 等候期间前一轮可能已经填充缓存。大图与普通图共用一次响应，不为降采样重新下载。
    const fresh = getCachedVisual(key);
    if (fresh) return { dataUrl: fresh.dataUrl, isGif: !!fresh.isGif, fromCache: true };
    return fetchSource(rawUrl, signal, local, 'image', async ({ buffer, contentType }) => {
      const mime = detectImageMime(mediaPrefix(buffer));
      if (!mime || (buffer.length > IMAGE_CAP && !/^image\//i.test(contentType || ''))) {
        throw mediaError('decode', '图片文件头无效或格式暂不支持');
      }
      const out = await prepareImage(buffer, mime, signal);
      signal?.throwIfAborted();
      if (key) setCachedVisual(key, out);
      return { ...out, fromCache: false };
    });
  });
}

export async function downloadImageAsDataUrl(url, signal) {
  return (await downloadImageWithMeta(url, signal)).dataUrl;
}

export async function downloadVideoWithMeta(url, signal, { cacheKey = '', useCache = true } = {}) {
  signal?.throwIfAborted();
  const rawUrl = String(url || '').trim();
  const effectiveKey = useCache ? (cacheKey || `vid:${rawUrl}`) : '';
  const hit = getCachedVisual(effectiveKey);
  if (hit) return { dataUrl: hit.dataUrl, meta: hit.videoMeta || null, fromCache: true };

  return withMediaBudget({ bytes: MEDIA_START_BYTES, signal }, async () => {
    const fresh = getCachedVisual(effectiveKey);
    if (fresh) return { dataUrl: fresh.dataUrl, meta: fresh.videoMeta || null, fromCache: true };
    return fetchSource(rawUrl, signal, false, 'video', async ({ buffer }) => {
      if (!detectVideoContainer(mediaPrefix(buffer), buffer.length)) throw mediaError('decode', '视频文件头无效或格式暂不支持');
      const storyboard = await convertVideoToStoryboard(buffer, signal);
      signal?.throwIfAborted();
      if (!storyboard?.buffer?.length) throw mediaError('decode', '视频抽帧失败（服务器上需要可用的 ffmpeg/ffprobe）');
      const dataUrl = `data:image/jpeg;base64,${storyboard.buffer.toString('base64')}`;
      if (effectiveKey) setCachedVisual(effectiveKey, { dataUrl, isGif: false, videoMeta: storyboard.meta });
      return { dataUrl, meta: storyboard.meta, fromCache: false };
    });
  });
}

export async function downloadVideoAsFrameStrip(url, signal) {
  return (await downloadVideoWithMeta(url, signal)).dataUrl;
}

export function formatVideoMetaHint(meta) {
  if (!meta) return '多宫格视频故事板（按时间从左到右、从上到下排列）。';
  const parts = [`${meta.cols}×${meta.rows} 共 ${meta.frames} 帧故事板（从左到右、从上到下按时间推进`];
  if (meta.durationSec > 0) parts[0] += `，总长约 ${meta.durationSec} 秒`;
  if (meta.width > 0 && meta.height > 0) parts[0] += `，原片 ${meta.width}×${meta.height}`;
  parts[0] += '）';
  parts.push(meta.hasAudio ? '含音轨（如需逐字听清台词可调 get_message_audio）' : '无独立人声音轨或无声画面');
  return `${parts.join('，')}。`;
}

function linkedAbortSignal(parentSignal, timeoutMs) {
  const timeoutSig = AbortSignal.timeout(timeoutMs);
  if (!parentSignal) return timeoutSig;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([parentSignal, timeoutSig]);
  return timeoutSig;
}

/**
 * Gemini 原生首轮多模态直通：
 * 自动将本轮触发消息及直接 [引用#id] 中的图片/动图/短视频帧条随 Round-0 user 消息直塞模型，
 * 省掉一次“先猜要不要看图 → 调 get_message_images → 再重跑一轮 LLM”的往返延迟。
 */
export async function buildMultimodalInitialContent(options = {}) {
  const entries = Array.isArray(options.triggerEntries) ? options.triggerEntries : [];
  options.signal?.throwIfAborted();
  const prior = recentVisualForQuestion(options, entries);
  // 旧附件只参与撤回保护，不领取旧消息，也不把旧正文当成新的请求。
  const watched = prior ? [...entries, { mid: prior.mid }] : entries;
  const result = await withMediaSources(options, watched, signal => prepareInitialContent({ ...options, signal, prior }));
  if (prior) options.mediaSources?.add(String(prior.mid));
  return result;
}

async function prepareInitialContent({
  baseText,
  prior,
  triggerEntries = [],
  chatKey = '',
  store = null,
  onebot = null,
  stickers = null,
  cfg = {},
  canSeeImages = false,
  asrEnabled = false,
  transcribeFn = null,
  signal = null
} = {}) {
  const entries = Array.isArray(triggerEntries) ? triggerEntries : [];
  if (!entries.length) {
    return { content: baseText, attachedCount: 0, attachedMids: [], videoCount: 0, audioTranscribed: 0 };
  }
  const allowImages = Boolean(canSeeImages && cfg?.api?.vision !== false && cfg?.messageTypes?.images !== false);
  const allowVideos = Boolean(allowImages && cfg?.messageTypes?.videoFrames !== false);

  const visualCandidates = [];
  const seenKey = new Set();
  const missed = [];
  const pushCandidates = (entry, labelPrefix, items) => {
    for (const [index, item] of items.entries()) {
      if (item.kind === 'video' && !allowVideos) continue;
      if (item.kind === 'image' && !allowImages) continue;
      const dedup = `${item.kind}:${item.url}`;
      if (item.url && seenKey.has(dedup)) continue;
      if (item.url) seenKey.add(dedup);
      const label = items.length > 1 ? labelPrefix + ' 第' + (index + 1) + '项' : labelPrefix;
      visualCandidates.push({
        mid: String(entry?.mid ?? entry?.id ?? ''),
        label,
        multiple: items.length > 1,
        ...item
      });
      if (visualCandidates.length >= INLINE_MAX_VISUAL_ITEMS) return true;
    }
    return false;
  };

  const ctx = { chatKey, store, onebot, stickers, signal };
  if (allowImages) {
    const lookup = { videoFrames: allowVideos, keepSkipped: true };
    for (const entry of prior ? [prior] : [...entries].reverse()) {
      signal?.throwIfAborted();
      const items = await messageVisuals(ctx, entry, lookup);
      const midLabel = entry?.mid != null ? `#${entry.mid}` : '本条';
      if (pushCandidates(entry, (prior ? '追问的上一条消息 ' : '消息 ') + midLabel, items)) break;
      const replyMid = prior ? '' : quotedMediaMid(entry);
      if (replyMid && store?.findByMid) {
        const refEntry = store.findByMid(chatKey, replyMid);
        if (canReadQuotedImage(refEntry, chatKey, cfg)) {
          const refItems = await messageVisuals(ctx, refEntry, lookup);
          if (pushCandidates(refEntry, `被引用消息 #${replyMid}`, refItems)) break;
        }
      }
    }
  }

  const fetchedVisuals = await Promise.all(visualCandidates.map(async (cand) => {
    const timeoutMs = cand.kind === 'video' ? INLINE_VIDEO_TIMEOUT_MS : INLINE_ITEM_TIMEOUT_MS;
    const itemSignal = linkedAbortSignal(signal, timeoutMs);
    try {
      if (cand.kind === 'video') {
        const res = await readVisualUrl(ctx, cand, itemSignal, url => downloadVideoWithMeta(url, itemSignal));
        return { ...cand, dataUrl: res.dataUrl, isGif: false, videoMeta: res.meta };
      }
      const res = await readVisualUrl(ctx, cand, itemSignal, url => downloadImageWithMeta(url, itemSignal));
      return { ...cand, dataUrl: res.dataUrl, isGif: res.isGif, videoMeta: null };
    } catch {
      return null;
    }
  }));

  signal?.throwIfAborted();
  const attached = fetchedVisuals.filter(Boolean);
  for (const [i, item] of visualCandidates.entries()) {
    if (!fetchedVisuals[i] && (item.source?.fromFile || item.multiple || prior || visualCandidates.length > 1 || item.kind === 'video')) {
      missed.push(item.label + (item.kind === 'video' ? '视频' : '图片'));
    }
  }
  const audioNotes = [];
  if (asrEnabled && typeof transcribeFn === 'function') {
    const audioEntry = [...entries].reverse().find((e) =>
      Array.isArray(e?.media) && e.media.some((m) => m?.kind === 'audio')
      && !e.media.some((m) => m?.kind === 'video')
      && /\[语音\]/i.test(String(e?.text || '')));
    if (audioEntry) {
      try {
        const audioSignal = linkedAbortSignal(signal, INLINE_ITEM_TIMEOUT_MS);
        const res = await transcribeFn({ chatKey, onebot, store, signal: audioSignal }, audioEntry);
        audioSignal.throwIfAborted();
        const tr = sanitizeUserText(String(res?.text || '').trim());
        if (tr) {
          audioNotes.push(`- 语音消息 #${audioEntry.mid} 自动转写：「${tr}」${res?.caveat ? `（${res.caveat}）` : ''}`);
        }
      } catch { /* 失败留给 get_message_audio 兜底 */ }
    }
  }

  signal?.throwIfAborted();
  const manifest = [];
  let videoCount = 0;
  const attachedMids = new Set();
  for (let i = 0; i < attached.length; i += 1) {
    const item = attached[i];
    if (item.mid) attachedMids.add(item.mid);
    if (item.kind === 'video') {
      videoCount += 1;
      manifest.push(`- 附图 ${i + 1}（${item.label} 视频）：${formatVideoMetaHint(item.videoMeta)}`);
    } else if (item.isSticker && item.isGif) {
      manifest.push(`- 附图 ${i + 1}（${item.label} 动画表情帧条）：多格按时间展开神态情绪，顺气氛接话、接字梗或斗图，勿直译贴纸五官特效。`);
    } else if (item.isGif) {
      manifest.push(`- 附图 ${i + 1}（${item.label} 动图帧条）：多格按时间顺序展开动作，可直接读懂表情/情绪。`);
    } else if (item.isSticker) {
      manifest.push(`- 附图 ${i + 1}（${item.label} 表情包/动画表情）：当当下神态口气接（可接字梗或斗图），勿把贴纸五官特效直译成台词。`);
    } else {
      manifest.push(`- 附图 ${i + 1}（${item.label} 图片）`);
    }
  }
  const appendix = [];
  const visualHint = !missed.length && !prior && allowImages && !videoCount && !attached.some(item => item.isGif)
    ? visualContinuityHint({ chatKey, triggerEntries: entries, store, cfg, selfId: onebot?.selfId, attachedMids: [...attachedMids] }) : '';
  if (visualHint) appendix.push(visualHint);
  if (missed.length) {
    if (manifest.length) appendix.push('【已随本轮自动附带的多模态内容】仅以下附图读取成功，按原消息中的位置区分。', ...manifest);
    appendix.push('【系统提醒】' + missed.join('、') + '未看到画面，不要猜测或拿其他图替代。确实需要时只补查缺失项，仍看不到再请对方重发。');
  } else if (videoCount && videoCount === attached.length) {
    appendix.push('【已随本轮自动附带的多模态内容】画面已附带，无需再调 get_message_images。仅凭抽帧无法听到声音。', ...manifest);
  } else if (manifest.length) {
    appendix.push(
      '【已随本轮自动附带的多模态内容（可直接看懂回应，无需再调 get_message_images；表情包当神态口气随口接、勿直译贴纸五官特效，闲聊顺着对方的话接，别拼凑全图做旁白解说。看图排障先核对报错和当前选中项。开关看对应图标的开合，别靠亮暗或数字猜。菜单看它连着哪个按钮。看不清就保留原设置，先给一个能撤回的验证动作，说清看到什么再继续）】',
      ...manifest
    );
  }
  if (audioNotes.length) {
    appendix.push('【已随本轮自动附带的语音内容】', ...audioNotes);
  }
  // Use the current question, never the quoted caption or a previous request.
  if (videoCount) appendix.push(videoReplyHint(entries));
  const fullText = appendix.length ? `${baseText}\n\n${appendix.join('\n')}` : baseText;
  if (!attached.length) {
    return {
      content: fullText,
      attachedCount: 0,
      attachedMids: [],
      videoCount: 0,
      audioTranscribed: audioNotes.length
    };
  }
  return {
    content: [
      { type: 'text', text: fullText },
      ...attached.map((item) => ({ type: 'image_url', image_url: { url: item.dataUrl } }))
    ],
    attachedCount: attached.length,
    attachedMids: [...attachedMids],
    videoCount,
    audioTranscribed: audioNotes.length
  };
}
