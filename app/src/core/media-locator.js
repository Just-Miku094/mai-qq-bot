export const isVisual = item => item?.kind === 'image' || item?.kind === 'video';

// A partial get_msg response can omit a URL, file ID, or entire segments.
// Match only keys that identify one item on each side. Never zip by position.
function keys(items, field) {
  const index = new Map();
  for (const item of items) {
    if (!item[field]) continue;
    const key = item.kind + ':' + item[field];
    index.set(key, index.has(key) ? null : item);
  }
  return index;
}

function compatible(old, next, field) {
  if (old.fileId && next.fileId && old.fileId !== next.fileId) return false;
  if (old.busid != null && next.busid != null && old.busid !== next.busid) return false;
  // A single ordinary image can be re-encoded with a different name.
  if (field === 'kind' && (old.fromFile || next.fromFile || old.fileId || next.fileId)
    && old.file && next.file && old.file !== next.file) return false;
  return true;
}

function refreshed(old, next) {
  const item = { ...old, ...next, file: next.file || old.file, url: next.url || old.url };
  if (!next.summary && old.summary) item.summary = old.summary;
  return item;
}

export function refreshMedia(current, incoming) {
  const fresh = incoming.filter(isVisual);
  if (!fresh.length) return current;
  const archive = current.filter(isVisual);
  if (!archive.length) return [...current, ...fresh];
  const matches = new Map();
  const used = new Map();
  for (const field of ['fileId', 'url', 'file', 'kind']) {
    const existing = keys(archive, field);
    for (const [key, next] of keys(fresh, field)) {
      const old = existing.get(key);
      if (!next || !old || matches.has(old) || used.has(next) || !compatible(old, next, field)) continue;
      // A type-only match is not enough to inherit a sticker annotation.
      const replacement = field === 'kind' && !old.fileId && !old.fromFile && next.url;
      matches.set(old, replacement ? next : refreshed(old, next));
      used.set(next, matches.get(old));
    }
  }

  // Preserve nonvisual entries (in particular a video's separate audio track).
  // A newly recovered complete list can include missing items before a known one.
  if (fresh.length > archive.length && matches.size === archive.length) {
    const byFresh = fresh.map(next => used.get(next) ?? next);
    return [...current.filter(m => !isVisual(m)), ...byFresh];
  }
  const merged = current.map(item => matches.get(item) ?? item);
  const kinds = new Set(archive.map(item => item.kind));
  for (const next of fresh) {
    if (!kinds.has(next.kind)) merged.push(next);
  }
  return merged;
}
