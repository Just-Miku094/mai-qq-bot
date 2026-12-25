// Gemini 原生多模态中枢：共享视觉 LRU 缓存、高清图/视频故事板转换，以及首轮触发媒体自动随消息内联。
import { createHash } from 'node:crypto';
import { imageType } from '../core/image-type.js';
import { sanitizeUserText } from '../core/util.js';
import { extractMediaFromSegments } from '../onebot/onebot.js';
import { resolveFileSegmentUrl } from '../tools/audio-transcribe.js';
import { safeFetchBinary, validateImageUrl } from './safe-fetch.js';
import { canReadQuotedImage, quotedImageId, visualContinuityHint } from './visual-continuity.js';
import {
  convertGifToStillStrip,
  convertStillImageToJpeg,
  convertVideoToStoryboard,
  fetchOversizedImageAsJpeg
} from '../tools/image-downsample.js';

const CACHE_MAX_ENTRIES = 24;
const CACHE_MAX_TOTAL_BYTES = 18 * 1024 * 1024;
const CACHE_TTL_MS = 15 * 60 * 1000;
const VISION_MIME = new Set(['image/png', 'image/jpeg', 'image/webp']);
const IMAGE_FILE_RE = /\.(png|jpe?g|webp|gif|bmp|avif|heic)$/i;
const VISUAL_PLACEHOLDER_RE = /\[(?:图片|表情包|动画表情|视频)\]|\[文件[^\]]*\.(?:png|jpe?g|webp|gif|bmp|avif|heic|mp4|mov|avi|mkv|webm)\]/i;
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
  return imageType(buf) || null;
}

export async function toVisionImage(buffer, mime, signal) {
  const isGif = mime === 'image/gif';
  if (isGif) {
    try {
      const strip = await convertGifToStillStrip(buffer, signal);
      if (strip?.length) return { dataUrl: `data:image/jpeg;base64,${strip.toString('base64')}`, isGif: true };
    } catch { /* 回退原始 GIF */ }
  }
  if (!isGif && !VISION_MIME.has(mime)) {
    try {
      const jpeg = await convertStillImageToJpeg(buffer, signal);
      if (jpeg?.length) return { dataUrl: `data:image/jpeg;base64,${jpeg.toString('base64')}`, isGif: false };
    } catch (error) {
      if (signal?.aborted) throw signal.reason || error;
      throw new Error(`图片格式 ${mime || '未知'} 视觉接口不支持，转成 JPEG 也失败：${error?.message ?? error}`);
    }
  }
  return { dataUrl: `data:${mime};base64,${buffer.toString('base64')}`, isGif };
}

export async function toVisionDataUrl(buffer, mime, signal) {
  return (await toVisionImage(buffer, mime, signal)).dataUrl;
}

export async function downloadImageWithMeta(url, signal, { cacheKey = '', useCache = true } = {}) {
  signal?.throwIfAborted();
  const rawUrl = String(url || '').trim();
  const effectiveKey = useCache
    ? (cacheKey || (rawUrl.startsWith('base64://')
      ? `b64:${createHash('sha1').update(rawUrl).digest('hex')}`
      : `img:${rawUrl}`))
    : '';
  const hit = getCachedVisual(effectiveKey);
  if (hit) return { dataUrl: hit.dataUrl, isGif: !!hit.isGif, fromCache: true };

  let out;
  if (rawUrl.startsWith('base64://')) {
    const buffer = Buffer.from(rawUrl.slice('base64://'.length), 'base64');
    if (!buffer.length || buffer.length > 12 * 1024 * 1024) {
      throw new Error('本地表情图片为空或超过 12 MiB');
    }
    const mime = detectImageMime(buffer);
    if (!mime) throw new Error('本地表情图片格式无效');
    out = await toVisionImage(buffer, mime, signal);
  } else {
    const safeUrl = await validateImageUrl(rawUrl);
    let buffer;
    let contentType;
    try {
      ({ buffer, contentType } = await safeFetchBinary(safeUrl, 12 * 1024 * 1024, signal));
    } catch (error) {
      ({ buffer, contentType } = await fetchOversizedImageAsJpeg(safeUrl, error, signal));
    }
    if (!buffer || !buffer.length) throw new Error('图片内容为空');
    const mime = detectImageMime(buffer) || String(contentType || 'image/jpeg').split(';')[0];
    out = await toVisionImage(buffer, mime, signal);
  }
  if (effectiveKey && out?.dataUrl) setCachedVisual(effectiveKey, out);
  return { ...out, fromCache: false };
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

  const safeUrl = await validateImageUrl(rawUrl);
  const { buffer } = await safeFetchBinary(safeUrl, 64 * 1024 * 1024, signal);
  if (!buffer?.length) throw new Error('视频内容为空');
  const storyboard = await convertVideoToStoryboard(buffer, signal);
  if (!storyboard?.buffer?.length) throw new Error('视频抽帧失败（服务器上需要可用的 ffmpeg/ffprobe）');
  const dataUrl = `data:image/jpeg;base64,${storyboard.buffer.toString('base64')}`;
  if (effectiveKey) setCachedVisual(effectiveKey, { dataUrl, isGif: false, videoMeta: storyboard.meta });
  return { dataUrl, meta: storyboard.meta, fromCache: false };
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

function quoteReplyMid(entry) {
  const mid = quotedImageId(entry?.reply);
  if (mid) return mid;
  const m = /\[引用#(-?\d+)·/.exec(String(entry?.text || ''));
  return m ? m[1] : '';
}

function hasUsableVisual(media = []) {
  return media.some((m) => (m?.kind === 'image' || m?.kind === 'video') && /^(https?:\/\/|base64:\/\/)/i.test(String(m?.url || '')));
}

async function resolveEntryMedia(entry, { chatKey, store, onebot, stickers, signal = null }) {
  let media = Array.isArray(entry?.media) ? entry.media : [];
  const needRefresh = !hasUsableVisual(media) && VISUAL_PLACEHOLDER_RE.test(String(entry?.text || ''));
  if (needRefresh && entry?.mid != null && typeof onebot?.getMsg === 'function') {
    try {
      const data = await onebot.getMsg(entry.mid);
      const segments = Array.isArray(data?.message) ? data.message : [];
      const fresh = extractMediaFromSegments(segments)
        .filter((item) => ['image', 'video'].includes(item.kind) && (/^(https?:\/\/|base64:\/\/)/i.test(String(item.url || '')) || item.fileId));
      if (fresh.length) {
        media = fresh;
        store?.updateByMid?.(chatKey, entry.mid, { appendMedia: fresh });
      }
    } catch { /* 沿用旧存档 */ }
  }
  const entryTextTrim = String(entry?.text || '').trim();
  const pureStickerText = entryTextTrim === '[动画表情]' || entryTextTrim === '[表情包]';
  const out = [];
  for (const item of media) {
    if (!item || (item.kind !== 'image' && item.kind !== 'video')) continue;
    let url = String(item.url || '').trim();
    if (!url && item.stickerId && typeof stickers?.findForSend === 'function') {
      try { url = String((await stickers.findForSend(item.stickerId))?.url || '').trim(); } catch { /* 忽略 */ }
    }
    if (!url && item.fileId && onebot) {
      url = await resolveFileSegmentUrl({ chatKey, onebot }, { fileSegId: item.fileId }, { signal });
    }
    if (!url && !IMAGE_FILE_RE.test(String(item.file || '')) && item.kind === 'image' && item.file) {
      // 裸文件名不直接请求，交由 getMsg/工具兜底
      url = '';
    }
    if (/^(https?:\/\/|base64:\/\/)/i.test(url)) {
      const isSticker = item.kind === 'image' && Boolean(
        item.isSticker === true
        || item.stickerId
        || /表情/.test(String(item.summary || ''))
        || (pureStickerText && media.length === 1)
      );
      out.push({ kind: item.kind, url, file: String(item.file || ''), isSticker });
    }
  }
  return out;
}

/**
 * Gemini 原生首轮多模态直通：
 * 自动将本轮触发消息及直接 [引用#id] 中的图片/动图/短视频帧条随 Round-0 user 消息直塞模型，
 * 省掉一次“先猜要不要看图 → 调 get_message_images → 再重跑一轮 LLM”的往返延迟。
 */
export async function buildMultimodalInitialContent({
  baseText,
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
  const allowImages = Boolean(canSeeImages && cfg?.messageTypes?.images !== false);
  const allowVideos = Boolean(allowImages && cfg?.messageTypes?.videoFrames !== false);

  const visualCandidates = [];
  const seenKey = new Set();
  const pushCandidates = (entry, labelPrefix, items) => {
    for (const item of items) {
      if (item.kind === 'video' && !allowVideos) continue;
      if (item.kind === 'image' && !allowImages) continue;
      const dedup = `${item.kind}:${item.url}`;
      if (seenKey.has(dedup)) continue;
      seenKey.add(dedup);
      visualCandidates.push({
        mid: String(entry?.mid ?? entry?.id ?? ''),
        label: labelPrefix,
        kind: item.kind,
        url: item.url,
        isSticker: Boolean(item.isSticker)
      });
      if (visualCandidates.length >= INLINE_MAX_VISUAL_ITEMS) return true;
    }
    return false;
  };

  if (allowImages) {
    for (const entry of [...entries].reverse()) {
      const items = await resolveEntryMedia(entry, { chatKey, store, onebot, stickers, signal });
      const midLabel = entry?.mid != null ? `#${entry.mid}` : '本条';
      if (pushCandidates(entry, `消息 ${midLabel}`, items)) break;
      const replyMid = quoteReplyMid(entry);
      if (replyMid && store?.findByMid) {
        const refEntry = store.findByMid(chatKey, replyMid);
        if (canReadQuotedImage(refEntry, chatKey, cfg)) {
          const refItems = await resolveEntryMedia(refEntry, { chatKey, store, onebot, stickers, signal });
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
        const res = await downloadVideoWithMeta(cand.url, itemSignal);
        return { ...cand, dataUrl: res.dataUrl, isGif: false, videoMeta: res.meta };
      }
      const res = await downloadImageWithMeta(cand.url, itemSignal);
      return { ...cand, dataUrl: res.dataUrl, isGif: res.isGif, videoMeta: null };
    } catch {
      return null;
    }
  }));

  const attached = fetchedVisuals.filter(Boolean);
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
        const tr = sanitizeUserText(String(res?.text || '').trim());
        if (tr) {
          audioNotes.push(`- 语音消息 #${audioEntry.mid} 自动转写：「${tr}」${res?.caveat ? `（${res.caveat}）` : ''}`);
        }
      } catch { /* 失败留给 get_message_audio 兜底 */ }
    }
  }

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
  const visualHint = allowImages && !videoCount && !attached.some(item => item.isGif)
    ? visualContinuityHint({ chatKey, triggerEntries: entries, store, cfg, selfId: onebot?.selfId, attachedMids: [...attachedMids] }) : '';
  if (visualHint) appendix.push(visualHint);
  if (manifest.length) {
    appendix.push(
      '【已随本轮自动附带的多模态内容（可直接看懂回应，无需再调 get_message_images；表情包当神态口气随口接、勿直译贴纸五官特效，闲聊顺着对方的话接，别拼凑全图做旁白解说。看图排障先核对报错和当前选中项。开关看对应图标的开合，别靠亮暗或数字猜。菜单看它连着哪个按钮。看不清就保留原设置，先给一个能撤回的验证动作，说清看到什么再继续）】',
      ...manifest
    );
  }
  if (audioNotes.length) {
    appendix.push('【已随本轮自动附带的语音内容】', ...audioNotes);
  }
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
