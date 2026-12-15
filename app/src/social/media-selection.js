// 极小的 64x36 亮度平面。对比度、局部细节加分，黑边、过曝和全屏噪点扣分。
export function frameQuality(pixels) {
  if (pixels?.length !== 64 * 36) return -1;
  let sum = 0, square = 0, clipped = 0, detail = 0;
  for (let i = 0; i < pixels.length; i++) {
    const v = pixels[i];
    sum += v;
    square += v * v;
    if (v < 12 || v > 243) clipped++;
    if (i % 64) detail += Math.min(48, Math.abs(v - pixels[i - 1]));
    if (i >= 64) detail += Math.min(48, Math.abs(v - pixels[i - 64]));
  }
  const n = pixels.length;
  const mean = sum / n;
  const edge = detail / (2 * n);
  return Math.sqrt(Math.max(0, square / n - mean * mean)) + Math.min(18, edge) * 2
    - Math.abs(128 - mean) / 4 - 110 * clipped / n - Math.max(0, edge - 25) * 2;
}

export function highlightTimes(duration, first, automatic) {
  if (!automatic || duration < 12) return [first];
  return [...new Set([first, Math.floor(duration * 0.62), Math.floor(duration * 0.18)])];
}

export function mediaTerms(lines, { perWord = false } = {}) {
  const counts = new Map();
  const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
  for (const line of lines.slice(0, 200)) {
    const words = [];
    for (const { segment, isWordLike } of segmenter.segment(String(line).slice(0, 90))) {
      if (isWordLike && /^[\p{L}]{2,8}$/u.test(segment)) words.push(segment.toLowerCase());
    }
    for (const word of perWord ? words : new Set(words)) counts.set(word, (counts.get(word) || 0) + 1);
  }
  return [...counts].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([s]) => s);
}

// 只从白名单里的公开字幕提取邻近词。两类来源共用同一截止时间，互不依赖。
function subtitleUrl(track) {
  if (typeof track?.subtitle_url !== 'string' || !/^(?:https:)?\/\//i.test(track.subtitle_url)) return '';
  try {
    const u = new URL(track.subtitle_url, 'https://aisubtitle.hdslb.com');
    if (u.protocol === 'https:' && ['aisubtitle.hdslb.com', 'i0.hdslb.com'].includes(u.host)
        && !u.username && !u.password) return u.href;
  } catch { /* 个别轨道无效，继续选其余轨道 */ }
  return '';
}

export async function mediaContext(info, cid, sec, fetchImpl, signal) {
  if (!/^\d+$/.test(String(cid)) || signal?.aborted) return { terms: [], source: '' };
  const deadline = AbortSignal.timeout(2200);
  const limited = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const get = async (url) => {
    limited.throwIfAborted();
    const r = await fetchImpl(url, { signal: limited, maxBytes: 512 * 1024 });
    if (r.statusCode !== 200) throw new Error('unavailable');
    return r.body;
  };
  async function comments() {
    const xml = await get('https://comment.bilibili.com/' + cid + '.xml');
    const lines = [];
    for (const m of xml.matchAll(/<d p="([\d.]+),[^"]*">([^<]{1,200})<\/d>/g)) {
      if (Math.abs(Number(m[1]) - sec) <= 12) lines.push(m[2]);
    }
    return mediaTerms(lines);
  }
  async function subtitles() {
    let tracks = info.subtitle?.list;
    if (!tracks?.length && /^BV[\da-zA-Z]{10}$/.test(info.bvid)) {
      const player = await get('https://api.bilibili.com/x/player/v2?bvid=' + info.bvid + '&cid=' + cid);
      tracks = JSON.parse(player).data?.subtitle?.subtitles;
    }
    if (!Array.isArray(tracks)) return [];
    // 手工中文优先，坏轨道或时间不匹配时最多再试一条，和弹幕共用总时限。
    const priority = (track) => /^zh(?:-|$)/i.test(track?.lan) ? 0 : /^ai-zh(?:-|$)/i.test(track?.lan) ? 1 : 2;
    const ordered = tracks.slice(0, 40).sort((a, b) => priority(a) - priority(b));
    const urls = [...new Set(ordered.map(subtitleUrl).filter(Boolean))].slice(0, 2);
    for (const url of urls) {
      if (limited.aborted) break;
      try {
        const lines = JSON.parse(await get(url)).body;
        if (!Array.isArray(lines)) continue;
        const nearby = lines.filter((l) => Number.isFinite(l?.from) && Number.isFinite(l.to)
          && l.from >= 0 && l.to >= l.from && l.from <= sec + 4 && l.to >= sec - 4
          && typeof l.content === 'string' && /[\p{L}\p{N}]/u.test(l.content)).map((l) => l.content);
        if (nearby.length) return nearby;
      } catch { /* 一条字幕损坏或失效时允许下一条 */ }
    }
    return [];
  }
  const [words, lines] = await Promise.all([comments().catch(() => []), subtitles().catch(() => [])]);
  const terms = [...new Set([...words.slice(0, 3), ...mediaTerms(lines, { perWord: true }), ...words])].slice(0, 6);
  return { terms, source: lines.length ? 'subtitle' : '' };
}

export async function mediaHints(...args) {
  return (await mediaContext(...args)).terms;
}
