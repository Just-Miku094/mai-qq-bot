// 零常驻内存 · 本地实况截图与 B 站高清视频抽帧引擎。
// - B 站视频：走官方公开接口（spi 指纹 + view + html5 playurl）+ 本地 ffmpeg HTTP Range 直接单帧抓取（~1.5s，原生 720P，不下载整部视频），
//   若版权/番剧视频无匿名直链则无缝降级为官方高清封面图。
// - 公开网页：严格经 validateFetchUrl 防 SSRF（拦截内网/环回/云元数据），遇到 B 站视频自动转走高清抽帧避免云 IP 拦截页；
//   其余公开页面用按需单次无头 Chrome CDP 抓拍并在 finally 立刻 SIGKILL（0 MB 常驻，全局并发锁=1）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import WebSocket from 'ws';
import { DATA_DIR } from '../core/config.js';
import { sanitizeUserText } from '../core/util.js';
import { safeFetch, safeFetchBinary, validateFetchUrl } from '../llm/safe-fetch.js';

const execFileAsync = promisify(execFile);

const FFMPEG_BIN = '/usr/bin/ffmpeg';
const CHROME_BIN = '/usr/bin/google-chrome';
const SPI_URL = 'https://api.bilibili.com/x/frontend/finger/spi';
const BUVID_TTL_MS = 12 * 3600_000;
const SNAPSHOT_TTL_MS = 24 * 3600_000;
const SNAPSHOT_MAX_FILES = 40;
const SNAPSHOT_ID_RE = /^snap_[a-zA-Z0-9_-]{4,64}$/;
const BVID_RE = /\b(BV[0-9A-Za-z]{10})\b/;
const BILI_SHORT_RE = /^https?:\/\/(?:www\.)?b23\.tv\/[0-9A-Za-z]+/i;
const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

let cachedBuvid = { cookie: '', expiresAt: 0 };
let mediaLockTail = Promise.resolve();

function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

function clean(value, max = 200) {
  return sanitizeUserText(String(value ?? '').replace(/\0/g, '').replace(/\s+/g, ' ').trim()).slice(0, max);
}

/** 串行化 ffmpeg / 无头 Chrome 子进程，避免小内存 VPS 并发抖动。 */
function withMediaLock(fn) {
  const run = mediaLockTail.then(fn, fn);
  mediaLockTail = run.catch(() => {});
  return run;
}

export function snapshotDir(dataDir = DATA_DIR) {
  return path.join(path.resolve(String(dataDir || DATA_DIR)), 'media-snapshots');
}

export function pruneExpiredSnapshots(dataDir = DATA_DIR, now = Date.now()) {
  const dir = snapshotDir(dataDir);
  if (!fs.existsSync(dir)) return 0;
  let removed = 0;
  try {
    const entries = fs.readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => {
        const metaPath = path.join(dir, f);
        let mtime = 0;
        try { mtime = fs.statSync(metaPath).mtimeMs; } catch { mtime = 0; }
        return { id: f.slice(0, -5), metaPath, imgPath: path.join(dir, `${f.slice(0, -5)}.jpg`), mtime };
      })
      .sort((a, b) => b.mtime - a.mtime);

    for (let i = 0; i < entries.length; i += 1) {
      const item = entries[i];
      const expired = now - item.mtime > SNAPSHOT_TTL_MS;
      const overflow = i >= SNAPSHOT_MAX_FILES;
      if (expired || overflow) {
        try { fs.unlinkSync(item.metaPath); } catch {}
        try { fs.unlinkSync(item.imgPath); } catch {}
        removed += 1;
      }
    }
  } catch { /* non-fatal cleanup */ }
  return removed;
}

export function saveSnapshot(buffer, meta = {}, dataDir = DATA_DIR) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 128) {
    throw new Error('抓拍图片内容无效或为空');
  }
  const dir = snapshotDir(dataDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch {}

  const tag = String(meta.tag || 'media').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 20) || 'media';
  const rand = crypto.randomBytes(4).toString('hex');
  const snapshotId = `snap_${tag}_${rand}`;
  const imgPath = path.join(dir, `${snapshotId}.jpg`);
  const metaPath = path.join(dir, `${snapshotId}.json`);
  const record = {
    snapshotId,
    kind: String(meta.kind || 'bilibili_frame'),
    title: clean(meta.title || '', 160),
    up: clean(meta.up || '', 60),
    bvid: String(meta.bvid || ''),
    url: String(meta.url || ''),
    seekSec: Number.isFinite(Number(meta.seekSec)) ? Math.round(Number(meta.seekSec)) : null,
    durationSec: Number.isFinite(Number(meta.durationSec)) ? Math.round(Number(meta.durationSec)) : null,
    caption: clean(meta.caption || meta.title || '实况截图', 120),
    bytes: buffer.length,
    mime: String(meta.mime || 'image/jpeg'),
    createdAt: Date.now()
  };

  fs.writeFileSync(imgPath, buffer, { mode: 0o600 });
  fs.writeFileSync(metaPath, JSON.stringify(record, null, 2), { mode: 0o600 });
  try { fs.chmodSync(imgPath, 0o600); fs.chmodSync(metaPath, 0o600); } catch {}
  pruneExpiredSnapshots(dataDir);
  return { snapshotId, meta: record, buffer, base64Uri: `base64://${buffer.toString('base64')}` };
}

export function loadSnapshotById(snapshotId, dataDir = DATA_DIR) {
  const id = String(snapshotId || '').trim();
  if (!SNAPSHOT_ID_RE.test(id)) return null;
  const dir = snapshotDir(dataDir);
  const imgPath = path.resolve(dir, `${id}.jpg`);
  const metaPath = path.resolve(dir, `${id}.json`);
  if (!imgPath.startsWith(dir + path.sep) || !metaPath.startsWith(dir + path.sep)) return null;
  if (!fs.existsSync(imgPath) || !fs.existsSync(metaPath)) return null;
  try {
    const buffer = fs.readFileSync(imgPath);
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    return { snapshotId: id, meta, buffer, base64Uri: `base64://${buffer.toString('base64')}` };
  } catch {
    return null;
  }
}

export function extractBvidSync(input) {
  const m = BVID_RE.exec(String(input || '').trim());
  return m ? m[1] : '';
}

async function resolveShortBilibiliUrl(rawUrl, { fetchImpl = safeFetch, signal = null } = {}) {
  const direct = extractBvidSync(rawUrl);
  if (direct) return direct;
  if (!BILI_SHORT_RE.test(String(rawUrl || '').trim())) return '';
  try {
    const res = await fetchImpl(String(rawUrl).trim(), {
      maxBytes: 32 * 1024,
      signal,
      headers: { 'User-Agent': DEFAULT_UA, Referer: 'https://www.bilibili.com/' }
    });
    const fromFinalUrl = extractBvidSync(res?.url || '');
    if (fromFinalUrl) return fromFinalUrl;
    const fromBody = extractBvidSync(res?.body || '');
    if (fromBody) return fromBody;
  } catch { /* fallback empty */ }
  return '';
}

async function ensureBuvidCookie(fetchImpl = safeFetch, { signal = null } = {}) {
  const now = Date.now();
  if (cachedBuvid.cookie && now < cachedBuvid.expiresAt) return cachedBuvid.cookie;
  try {
    const res = await fetchImpl(SPI_URL, {
      maxBytes: 16 * 1024,
      signal,
      headers: { 'User-Agent': DEFAULT_UA, Referer: 'https://www.bilibili.com/' }
    });
    if (res?.statusCode === 200) {
      const payload = JSON.parse(res.body || '{}');
      const b3 = String(payload?.data?.b_3 || '').trim();
      const b4 = String(payload?.data?.b_4 || '').trim();
      if (b3) {
        const cookie = b4 ? `buvid3=${b3}; buvid4=${b4}` : `buvid3=${b3}`;
        cachedBuvid = { cookie, expiresAt: now + BUVID_TTL_MS };
        return cookie;
      }
    }
  } catch { /* non-fatal */ }
  return cachedBuvid.cookie || '';
}

function normalizeHttpsUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.startsWith('//')) return `https:${s}`;
  return s.replace(/^http:\/\//i, 'https://');
}

function detectImageMime(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46) return 'image/webp';
  return 'image/jpeg';
}

export async function captureBilibiliSnapshot({
  input = '',
  mode = 'frame',
  atPercent = 35,
  atSeconds = null,
  dataDir = DATA_DIR,
  signal = null,
  fetchImpl = safeFetch,
  fetchBinaryImpl = safeFetchBinary,
  validateUrlImpl = validateFetchUrl,
  execFileImpl = execFileAsync
} = {}) {
  const bvid = await resolveShortBilibiliUrl(input, { fetchImpl, signal });
  if (!bvid) {
    throw new Error('无法从输入中识别 B 站 BV 号（请传入如 BV1xxx 或 bilibili.com/video/BV1xxx）');
  }

  const cookie = await ensureBuvidCookie(fetchImpl, { signal });
  const apiHeaders = {
    'User-Agent': DEFAULT_UA,
    Referer: `https://www.bilibili.com/video/${bvid}/`,
    ...(cookie ? { Cookie: cookie } : {})
  };

  const viewRes = await fetchImpl(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`, {
    maxBytes: 1024 * 1024,
    ...(signal ? { signal } : {}),
    headers: apiHeaders
  });
  if (viewRes?.statusCode !== 200) {
    throw new Error(`获取 B 站视频信息失败（HTTP ${viewRes?.statusCode || '?'}）`);
  }
  const viewJson = JSON.parse(viewRes.body || '{}');
  if (viewJson?.code !== 0 || !viewJson?.data) {
    throw new Error(`B 站视频不可访问（code=${viewJson?.code ?? '?'}）`);
  }

  const info = viewJson.data;
  const title = clean(info.title || bvid, 140);
  const up = clean(info.owner?.name || '', 60);
  const durationSec = Math.max(1, Number(info.duration) || 30);
  const cid = info.cid;
  const coverUrl = normalizeHttpsUrl(info.pic);
  const videoUrl = `https://www.bilibili.com/video/${bvid}`;

  const wantCover = String(mode || 'frame').toLowerCase() === 'cover';
  let frameBuffer = null;
  let actualMode = wantCover ? 'cover' : 'frame';
  let seekSec = null;
  let fallbackReason = '';

  if (!wantCover && cid) {
    const pct = clamp(Number(atPercent ?? 35), 5, 92);
    const hasCustomSec = atSeconds !== null && atSeconds !== undefined && Number.isFinite(Number(atSeconds));
    seekSec = hasCustomSec
      ? clamp(Math.floor(Number(atSeconds)), 1, Math.max(1, durationSec - 2))
      : clamp(Math.floor((durationSec * pct) / 100), 1, Math.max(1, durationSec - 2));

    try {
      const playRes = await fetchImpl(
        `https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(bvid)}&cid=${encodeURIComponent(cid)}&qn=64&fnval=1&platform=html5&high_quality=1`,
        { maxBytes: 256 * 1024, ...(signal ? { signal } : {}), headers: apiHeaders }
      );
      const playJson = playRes?.statusCode === 200 ? JSON.parse(playRes.body || '{}') : null;
      const streamUrl = String(playJson?.data?.durl?.[0]?.url || '').trim();
      if (streamUrl) {
        await validateUrlImpl(streamUrl, { allowPrivate: false });
        const tmpOut = path.join(snapshotDir(dataDir), `.tmp_${bvid}_${Date.now()}_${process.pid}.jpg`);
        fs.mkdirSync(snapshotDir(dataDir), { recursive: true, mode: 0o700 });
        try {
          await withMediaLock(async () => {
            await execFileImpl(FFMPEG_BIN, [
              '-y',
              '-headers', `Referer: https://www.bilibili.com/video/${bvid}/\r\nUser-Agent: ${DEFAULT_UA}\r\n`,
              '-ss', String(seekSec),
              '-i', streamUrl,
              '-frames:v', '1',
              '-vf', "scale='min(1280,iw)':-2",
              '-q:v', '3',
              tmpOut
            ], { timeout: 20000, maxBuffer: 2 * 1024 * 1024, ...(signal ? { signal } : {}) });
          });
          if (fs.existsSync(tmpOut)) {
            const buf = fs.readFileSync(tmpOut);
            if (buf.length >= 1024) frameBuffer = buf;
          }
        } finally {
          try { fs.unlinkSync(tmpOut); } catch {}
        }
      } else {
        fallbackReason = '该视频无公开 HTML5 播放直链，已改用官方高清封面';
      }
    } catch (e) {
      fallbackReason = `视频抽帧失败（${clean(e?.message || e, 60)}），已改用官方高清封面`;
    }
  }

  let mime = 'image/jpeg';
  if (!frameBuffer) {
    if (!coverUrl) throw new Error(fallbackReason || '该视频无法抽帧且无可用封面');
    actualMode = 'cover';
    seekSec = null;
    const bin = await fetchBinaryImpl(coverUrl, 6 * 1024 * 1024, signal, {
      headers: { 'User-Agent': DEFAULT_UA, Referer: 'https://www.bilibili.com/' }
    });
    if (!bin?.buffer?.length) throw new Error('下载 B 站视频封面失败');
    frameBuffer = bin.buffer;
    mime = detectImageMime(frameBuffer);
  }

  const saved = saveSnapshot(frameBuffer, {
    tag: bvid,
    kind: actualMode === 'frame' ? 'bilibili_frame' : 'bilibili_cover',
    title,
    up,
    bvid,
    url: videoUrl,
    seekSec,
    durationSec,
    mime,
    caption: actualMode === 'frame'
      ? `B站视频《${title}》第 ${seekSec} 秒实况截帧`
      : `B站视频《${title}》高清封面`
  }, dataDir);

  return {
    ...saved,
    actualMode,
    viewCount: Number(info.stat?.view) || 0,
    likeCount: Number(info.stat?.like) || 0,
    fallbackReason
  };
}

export async function captureWebpageSnapshot({
  url = '',
  dataDir = DATA_DIR,
  signal = null,
  validateUrlImpl = validateFetchUrl
} = {}) {
  const raw = String(url || '').trim();
  if (!raw) throw new Error('网页地址不能为空');

  // 遇到 B 站视频或短链自动转走官方高清抽帧，避免无头浏览器撞云 IP 拦截页
  if (extractBvidSync(raw) || BILI_SHORT_RE.test(raw)) {
    return captureBilibiliSnapshot({ input: raw, mode: 'frame', dataDir, signal });
  }

  const validated = await validateUrlImpl(raw, { allowPrivate: false });
  const safeHref = typeof validated === 'string' ? validated : (validated?.url?.href || validated?.href || raw);
  const host = new URL(safeHref).hostname.toLowerCase();
  if (/(?:^|\.)bilibili\.com$/.test(host)) {
    throw new Error('B 站网页对云端无头浏览器有限制，请直接传具体视频 BV 号或视频链接走高清抽帧');
  }
  if (!fs.existsSync(CHROME_BIN)) {
    throw new Error('当前环境未安装无头浏览器，暂不支持普通网页截屏');
  }

  const result = await withMediaLock(async () => {
    const proc = spawn(CHROME_BIN, [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--disable-background-networking',
      '--mute-audio',
      '--window-size=1280,800',
      '--remote-debugging-port=0',
      'about:blank'
    ], { stdio: ['ignore', 'ignore', 'pipe'] });

    let browserWs = null;
    let pageWs = null;
    const onAbort = () => { try { proc.kill('SIGKILL'); } catch {} };
    signal?.addEventListener?.('abort', onAbort, { once: true });

    try {
      const wsUrl = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('浏览器启动超时')), 8000);
        let buf = '';
        proc.stderr.on('data', (chunk) => {
          buf += chunk.toString();
          const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
          if (m) { clearTimeout(timer); resolve(m[1]); }
        });
        proc.on('exit', (code) => { clearTimeout(timer); reject(new Error(`浏览器异常退出 (${code})`)); });
      });

      browserWs = new WebSocket(wsUrl);
      await new Promise((res, rej) => { browserWs.once('open', res); browserWs.once('error', rej); });
      let seq = 0;
      const send = (ws, method, params = {}) => new Promise((resolve, reject) => {
        const id = ++seq;
        const timer = setTimeout(() => { ws.off('message', onMsg); reject(new Error(`CDP ${method} 超时`)); }, 12000);
        const onMsg = (msgBuf) => {
          let parsed;
          try { parsed = JSON.parse(msgBuf.toString()); } catch { return; }
          if (parsed.id === id) {
            clearTimeout(timer);
            ws.off('message', onMsg);
            if (parsed.error) reject(new Error(parsed.error.message || 'CDP error'));
            else resolve(parsed.result);
          }
        };
        ws.on('message', onMsg);
        ws.send(JSON.stringify({ id, method, params }));
      });

      const { targetId } = await send(browserWs, 'Target.createTarget', { url: 'about:blank' });
      const pageWsUrl = wsUrl.replace(/\/devtools\/browser\/.*/, `/devtools/page/${targetId}`);
      pageWs = new WebSocket(pageWsUrl);
      await new Promise((res, rej) => { pageWs.once('open', res); pageWs.once('error', rej); });

      await send(pageWs, 'Page.enable');
      await send(pageWs, 'Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await send(pageWs, 'Network.enable');
      await send(pageWs, 'Network.setUserAgentOverride', { userAgent: DEFAULT_UA, acceptLanguage: 'zh-CN,zh;q=0.9' });
      await send(pageWs, 'Page.navigate', { url: safeHref });
      await new Promise((r) => setTimeout(r, 3200));

      const evalTitle = await send(pageWs, 'Runtime.evaluate', { expression: 'document.title || ""', returnByValue: true });
      const pageTitle = clean(evalTitle?.result?.value || host, 140);
      const shot = await send(pageWs, 'Page.captureScreenshot', { format: 'jpeg', quality: 82 });
      const buffer = Buffer.from(shot.data || '', 'base64');
      if (buffer.length < 2048) throw new Error('网页截图为空白');
      return { buffer, pageTitle };
    } finally {
      signal?.removeEventListener?.('abort', onAbort);
      try { pageWs?.close(); } catch {}
      try { browserWs?.close(); } catch {}
      try { proc.kill('SIGKILL'); } catch {}
    }
  });

  return saveSnapshot(result.buffer, {
    tag: 'web',
    kind: 'webpage_screenshot',
    title: result.pageTitle,
    url: safeHref,
    mime: 'image/jpeg',
    caption: `网页实况截图：${result.pageTitle}`
  }, dataDir);
}

export function createMomentCaptureBilibiliToolDef({
  context,
  dataDir = DATA_DIR,
  loadImageCandidate,
  captureImpl = captureBilibiliSnapshot
}) {
  return {
    name: 'capture_bilibili_frame',
    description: '为 B 站视频现场抽取一帧 720P 真实高清画面（或官方封面）并展示给你看，满意即可把返回的 imageId 直接填进 submit_daily_moment 的 imageIds 配图。',
    parameters: {
      type: 'object',
      properties: {
        urlOrBvid: { type: 'string', description: 'B 站 BV 号或视频链接' },
        mode: { type: 'string', enum: ['frame', 'cover'], description: 'frame=抽真实视频帧（默认）；cover=官方高清封面' },
        atPercent: { type: 'integer', description: '抽帧进度百分比（5~92，默认 35）' },
        atSeconds: { type: 'integer', description: '可选：精确抽帧秒数' }
      },
      required: ['urlOrBvid']
    },
    execute: async (args) => {
      if (!context.cfg.allowImages || !context.visionEnabled) {
        return { content: '错误：配图已关闭', isError: true };
      }
      context.snapCalls = (context.snapCalls || 0) + 1;
      if (context.snapCalls > 3) {
        return { content: '错误：本轮最多现场抽帧 3 次', isError: true };
      }
      const snap = await captureImpl({
        input: String(args.urlOrBvid || ''),
        mode: args.mode || 'frame',
        atPercent: args.atPercent ?? 35,
        atSeconds: args.atSeconds,
        dataDir,
        signal: context.signal
      });
      const imageId = `snap-${context.snapshot.imageMap.size + 1}`;
      context.snapshot.imageMap.set(imageId, {
        id: imageId,
        type: 'snapshot',
        snapshotId: snap.snapshotId,
        bvid: snap.meta.bvid,
        fallbackUrl: snap.base64Uri,
        label: snap.meta.caption
      });
      const prepared = await loadImageCandidate(imageId);
      if (!prepared) return { content: '错误：视频抽帧编码失败', isError: true };
      context.inspectedImages.add(imageId);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: true,
              imageId,
              title: snap.meta.title,
              up: snap.meta.up,
              seekSec: snap.meta.seekSec,
              caption: snap.meta.caption,
              tip: '画面已自动标记为已查看，满意可直接把 imageId 放进 submit_daily_moment 的 imageIds。'
            })
          },
          { type: 'image_url', image_url: { url: prepared.dataUrl } }
        ]
      };
    }
  };
}
