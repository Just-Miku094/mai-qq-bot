import { refreshMedia } from './media-locator.js';

// A video and its audio track can share a locator. A late receipt may
// supply a sticker ID instead of the URL used by the original echo.
function mediaKey(item) {
  if (item?.stickerId) return 'sticker:' + item.stickerId;
  const locator = item?.url || (item?.fileId ? 'id:' + item.fileId : item?.file);
  return locator ? (item.kind || 'media') + ':' + locator : '';
}

export function mergeMedia(current, incoming, { refreshVisuals = false } = {}) {
  if (!Array.isArray(incoming) || !incoming.length) return current;
  if (refreshVisuals) return refreshMedia(current, incoming);
  const seen = new Set(current.map(mediaKey));
  const added = [];
  for (const part of incoming) {
    const key = mediaKey(part);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    added.push(part);
  }
  return added.length ? [...current, ...added] : current;
}
