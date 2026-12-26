import { fileVisualKind } from '../core/media-file.js';
import { isVisual as visual, refreshMedia } from '../core/media-locator.js';
import { readMediaSource } from '../core/media-reads.js';
import { extractMediaFromSegments } from '../onebot/onebot.js';
import { resolveFileSegmentUrl } from '../tools/audio-transcribe.js';

const placeholder = /\[(?:图片|表情包|动画表情|视频)\]|\[文件[^\]]*\.(?:png|jpe?g|webp|gif|bmp|avif|heic|heif|tiff?|mp4|m4v|mov|avi|mkv|webm|3gp|flv)\]/i;
const direct = value => /^(?:https?:\/\/|base64:\/\/)/i.test(String(value || '').trim());

async function fileUrl(ctx, item, signal) {
  return resolveFileSegmentUrl(ctx, { fileSegId: item.fileId, busid: item.busid }, { signal });
}

// 首轮和按需读取共享文件定位规则。按需读取会优先向协议端查询最新的消息段。
export async function messageVisuals(ctx, entry, { refresh = false, videoFrames = true, keepSkipped = false } = {}) {
  const { signal, store, chatKey, onebot, stickers } = ctx;
  signal?.throwIfAborted();
  if (entry?.eventKind === 'recalled') return [];
  let media = Array.isArray(entry?.media) ? entry.media : [];
  const fileOnly = !media.some(visual) && /^\[文件([^\]]+)\]$/.exec(String(entry?.text || '').trim());
  const fileKind = fileOnly && fileVisualKind(fileOnly[1]);
  if (!videoFrames && fileKind === 'video') return [];
  const needRefresh = refresh || (placeholder.test(entry?.text || '')
    && (!media.some(visual) || media.some(m => visual(m) && (videoFrames || m.kind !== 'video')
      && !direct(m.url) && !m.fileId && !m.stickerId)));
  if (needRefresh && entry?.mid != null && typeof onebot?.getMsg === 'function') {
    try {
      const data = await readMediaSource(signal, () => onebot.getMsg(entry.mid, signal));
      signal?.throwIfAborted();
      const fresh = extractMediaFromSegments(Array.isArray(data?.message) ? data.message : [])
        .filter(visual);
      if (fresh.length) {
        media = refreshMedia(media, fresh);
        store?.updateByMid?.(chatKey, entry.mid, { appendMedia: fresh, refreshVisuals: true });
      }
    } catch { signal?.throwIfAborted(); }
  }
  const pureSticker = /^\[(动画表情|表情包)\]$/.test(String(entry?.text || '').trim()) && media.length === 1;
  const out = [];
  const seen = new Set();
  for (const item of media) {
    signal?.throwIfAborted();
    if (out.length >= 4) break;
    if (!visual(item)) continue;
    if (!videoFrames && item.kind === 'video') {
      if (keepSkipped) out.push({ kind: 'video', source: item });
      continue;
    }
    let url = direct(item.url) ? String(item.url).trim() : '';
    let renewed = false;
    if (!url && item.stickerId && typeof stickers?.findForSend === 'function') {
      try {
        const found = await readMediaSource(signal, () => stickers.findForSend(item.stickerId));
        url = String(found?.url || '').trim();
      } catch { signal?.throwIfAborted(); }
    }
    if (!direct(url) && item.fileId && onebot) {
      url = await fileUrl(ctx, item, signal);
      renewed = true;
    }
    if (!url && !item.fromFile && direct(item.file)) url = String(item.file).trim();
    const key = item.kind + ':' + url;
    if (!direct(url)) {
      // 保留失败项的序号，避免后续附图错配。
      if (keepSkipped) out.push({ kind: item.kind, source: item, missing: true });
      continue;
    }
    if (!keepSkipped && seen.has(key)) continue;
    seen.add(key);
    const isSticker = item.kind === 'image' && Boolean(item.isSticker || item.stickerId || /表情/.test(item.summary || '') || pureSticker);
    out.push({ kind: item.kind, url, source: item, isSticker, renewed });
  }
  if (keepSkipped && fileKind && !media.some(visual)) out.push({ kind: fileKind, source: { fromFile: true }, missing: true });
  return out;
}

// 仅当 QQ 给出的旧地址明确过期时换一次。取消、超限和地址校验失败均不换源。
export async function readVisualUrl(ctx, item, signal, download) {
  signal?.throwIfAborted();
  try {
    if (item.missing) throw new Error('附件地址不可用');
    return await download(item.url);
  } catch (error) {
    signal?.throwIfAborted();
    if (item.renewed || !item.source?.fileId || !/^HTTP (401|403|404|410)$/.test(error?.message)) throw error;
    const url = await fileUrl(ctx, item.source, signal);
    signal?.throwIfAborted();
    if (!url || url === item.url) throw error;
    return download(url);
  }
}
