// Read-only Bilibili capture for createVideoEvidence. Disabled unless explicitly
// enabled. No account, cookies, fingerprint, history, uploads, cache or media files.
// Only accept a single public MP4 for part 1. A missing stream is not a viewing.
import { cleanVideo } from './clean-video.mjs';
import https from 'node:https';
import { promises as dns } from 'node:dns';
import { addAbortListener } from 'node:events';
import { isIP } from 'node:net';
import { isHostAllowed, isPrivateIp, readBounded } from '../../app/src/llm/safe-fetch.js';
import { mediaStage, withMediaBudget } from '../../app/src/core/media-budget.js';
import { imageType } from '../../app/src/core/image-type.js';
import { runMediaProcess, PROBE_BYTES } from '../../app/src/tools/media-process.js';
import { assertImageGeometry, assertGeometry, boundedScale, VIDEO_PIXELS } from '../../app/src/tools/media-geometry.js';

const KiB = 1024, MiB = 1024 * KiB;
const TOTAL = 6 * MiB, VIDEO = 5 * MiB, VIEW = 512 * KiB, PLAY = 128 * KiB;
const API = 'https://api.bilibili.com';
const domains = { api: ['api.bilibili.com'], video: ['bilivideo.com', 'bilivideo.cn'], cover: ['hdslb.com'] };
const int = (n, min, max) => Number.isSafeInteger(n) && n >= min && n <= max;
const reject = () => { throw new Error('unavailable'); };
const STOP = new Error('stop');
const stop = () => { throw STOP; };

function checkedUrl(raw, kind) {
  if (typeof raw !== 'string' || raw.length > 4096 || /[\\\s\x00-\x1f\x7f#]/.test(raw)
      || !/^(?:https?:)?\/\/[a-zA-Z0-9.-]+\//.test(raw)) reject();
  const url = new URL(raw.replace(/^(?:https?:)?\/\//, 'https://'));
  if (url.protocol !== 'https:' || url.port || url.username || url.password
      || !isHostAllowed(url.hostname, domains[kind])
      || url.hostname.split('.').some(s => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s))) reject();
  return url.href;
}

// Never load application configuration or inherit its proxy exceptions.
// Verify all addresses, pin one public IP and allow exactly one HTTPS hop.
async function pinned(host, signal) {
  signal.throwIfAborted();
  const aborted = Promise.withResolvers();
  const listener = addAbortListener(signal, () => aborted.reject(signal.reason));
  try {
    const rows = await Promise.race([dns.lookup(host, { all:true, verbatim:true }), aborted.promise]);
    if (!rows.length) reject();
    for (const { address } of rows) {
      if (!isIP(address) || isPrivateIp(address)) reject();
      if (isIP(address) === 6 && (!/^[23][\da-f]{3}:/i.test(address) ||
          /^(?:2001:0{0,4}:|2002:)/i.test(address) || address.includes('%'))) reject();
      if (isIP(address) === 4 && /^(?:192\.0\.2|198\.51\.100|203\.0\.113)\./.test(address)) reject();
    }
    return rows.find(r => isIP(r.address) === 4)?.address ?? rows[0].address;
  } finally { listener[Symbol.dispose](); }
}

async function singleHttps(raw, limit, signal, { headers, reserveBytes }) {
  const url = new URL(raw);
  const ip = await pinned(url.hostname, signal);
  signal.throwIfAborted();
  return new Promise((resolve, fail) => {
    const req = https.request({
      method:'GET', hostname:ip, port:443, agent:false, servername:url.hostname,
      path:url.pathname + url.search, headers:{ ...headers, host:url.host },
      signal, timeout:4000, rejectUnauthorized:true, maxHeaderSize:16384
    }, res => {
      const size = res.headers['content-length'];
      if (res.statusCode !== 200 || (size !== undefined && !int(Number(size), 1, limit))
          || (res.headers['content-encoding'] ?? 'identity') !== 'identity') {
        fail(new Error('stop'));
        res.destroy();
        return;
      }
      readBounded(res, limit + 1, false, reserveBytes, size).then(({ body, truncated }) => {
        if (truncated || !res.complete) return fail(new Error('stop'));
        resolve({ buffer:body });
      }, fail);
    });
    req.on('timeout', () => req.destroy(new Error('stop')));
    req.on('error', fail);
    req.end();
  });
}

function downloader(fetchBinary, bvid, signal) {
  let left = TOTAL;
  return async function read(raw, kind, limit) {
    signal.throwIfAborted();
    const url = checkedUrl(raw, kind);
    const cap = Math.min(limit, left);
    if (cap < 1) reject();
    // Reserve the entire attempt even when a fault interrupts the response.
    left -= cap;
    const reserveBytes = n => { if (!int(n, 0, cap)) reject(); };
    const headers = {
      'User-Agent':'Stardust-QQBot/1.0', 'Accept-Encoding':'identity',
      Referer:'https://www.bilibili.com/video/' + bvid + '/'
    };
    const limited = AbortSignal.any([signal, AbortSignal.timeout(kind === 'video' ? 8500 : 3500)]);
    const { buffer } = await mediaStage('download', async () => {
      let result;
      try { result = await fetchBinary(url, cap, limited, { headers, reserveBytes }); }
      catch { signal.throwIfAborted(); stop(); }
      limited.throwIfAborted();
      if (!Buffer.isBuffer(result?.buffer) || !int(result.buffer.length, 1, cap)) reject();
      return result;
    });
    return buffer;
  };
}

async function json(read, endpoint, cap) {
  const bytes = await read(API + endpoint, 'api', cap);
  const payload = JSON.parse(bytes.toString('utf8'));
  if (payload?.code !== 0 || !payload?.data || typeof payload.data !== 'object') stop();
  return payload.data;
}

function safeMp4(bytes, declared) {
  if (bytes.length < 32 || bytes.toString('ascii',4,8) !== 'ftyp' ||
      (declared != null && bytes.length !== declared)) reject();
}

function inputFlags() {
  return [
    '-v','error','-protocol_whitelist','pipe','-codec_whitelist','h264,aac',
    '-max_alloc',String(32*MiB),'-max_pixels',String(VIDEO_PIXELS),'-threads','1',
    '-f','mov','-enable_drefs','0','-use_absolute_path','0','-i','pipe:0'
  ];
}

async function extract(bytes, duration, signal) {
  await mediaStage('probe', async () => {
    const { code, stdout } = await runMediaProcess('/usr/bin/ffprobe', [
      '-count_packets','-show_entries',
      'stream=codec_type,codec_name,width,height,nb_read_packets:stream_disposition=attached_pic:format=duration',
      '-of','json', ...inputFlags()
    ], signal, { input:bytes, maxStdout:PROBE_BYTES, timeout:2500 });
    if (code !== 0) reject();
    const { streams, format } = JSON.parse(stdout.toString('utf8'));
    const seconds = Number(format?.duration);
    if (!Array.isArray(streams) || streams.length > 2 || !Number.isFinite(seconds)
        || seconds < 1 || Math.abs(seconds - duration) > 1) reject();
    const visual = streams.filter(s => s.codec_type === 'video');
    if (visual.length !== 1 || streams.some(s => s.codec_type !== 'video' && s.codec_name !== 'aac')) reject();
    const [video] = visual;
    if (video.codec_name !== 'h264' || video.disposition?.attached_pic !== 0 ||
        !int(Number(video.nb_read_packets), 2, 12000)) reject();
    assertGeometry(video.width, video.height, true);
  });
  const seekSec = Math.max(1, Math.floor(duration * 0.35));
  const buffer = await mediaStage('transcode', async () => {
    // Consume the pipe to EOF, selecting only the first frame in the target
    // second. Stopping at -frames:v 1 can break stdin for large buffers.
    const filter = "select='gte(t," + seekSec + ")*lt(t," + (seekSec + 1)
      + ")*isnan(prev_selected_t)'," + boundedScale(1280, 1280) + ',setsar=1';
    const { code, stdout } = await runMediaProcess('/usr/bin/ffmpeg', [
      '-nostdin','-hide_banner','-xerror','-filter_threads','1','-flags','+drop_changed',
      ...inputFlags(), '-map','0:v:0','-an','-sn','-dn','-map_metadata','-1',
      '-vf',filter,'-fps_mode','vfr','-q:v','3','-threads','1','-f','image2pipe','-vcodec','mjpeg','pipe:1'
    ], signal, { input:bytes, maxStdout:2*MiB, timeout:5000 });
    if (code || stdout.length < 1024 || imageType(stdout) !== 'image/jpeg'
        || stdout.readUInt16BE(stdout.length - 2) !== 0xffd9) reject();
    const size = assertImageGeometry(stdout, 'image/jpeg');
    if (!size || size.width > 1280 || size.height > 1280) reject();
    return stdout;
  });
  return { buffer, seekSec };
}

function snapshot(bvid, durationSec, actualMode, buffer, seekSec = null) {
  return {
    actualMode, buffer,
    meta: {
      kind:'bilibili_' + actualMode, bvid, durationSec, seekSec,
      sampled:actualMode === 'frame' ? 1 : 0, bytes:buffer?.length ?? 0,
      mime:buffer ? imageType(buffer) : '', terms:[], mediaSource:''
    }
  };
}

function part(info) {
  const first = info.pages?.[0];
  if (first && (first.page !== 1 || first.cid !== info.cid)) reject();
  if (!first && info.videos > 1) reject();
  const duration = first?.duration ?? info.duration;
  return { cid:info.cid, duration:int(duration, 1, 86400) ? duration : null };
}

// The receipt cannot be synthesized from platform metadata. Claim it once,
// only for the exact requested item. Any drop before handoff wipes the clip.
const clips = new WeakMap();
export function claimClip(receipt, expected) {
  const item = clips.get(receipt);
  if (!item) return null;
  clips.delete(receipt);
  item.listener[Symbol.dispose]();
  if (item.bvid === expected && !item.signal.aborted) return item.clip;
  item.clip.buffer.fill(0);
  return null;
}
function sealClip(clip, bvid, duration, signal) {
  if (signal.aborted || Math.abs(clip.duration-duration)>1) {
    clip.buffer.fill(0);
    reject();
  }
  const receipt = Object.freeze({actualMode:'video'});
  const listener=addAbortListener(signal,()=>{clip.buffer.fill(0);clips.delete(receipt);});
  clips.set(receipt,{clip:{...clip,durationSec:duration},bvid,signal,listener});
  return receipt;
}
async function selectedFrame(read, bvid, cid, duration, maxBytes, signal, native, compact) {
  const data = await json(read, '/x/player/playurl?bvid=' + bvid + '&cid=' + cid +
    '&qn=16&fnval=1&platform=html5', PLAY);
  if ((data.bvid !== undefined && data.bvid !== bvid) || (data.cid !== undefined && data.cid !== cid)
      || data.is_preview || data.need_buy || data.is_drm) stop();
  if (!Array.isArray(data.durl) || data.durl.length !== 1) reject();
  const [file] = data.durl;
  if ((file?.order ?? 1) !== 1 || (file.size != null && !int(file.size, 32, maxBytes))) reject();
  const bytes = await read(file.url, 'video', maxBytes);
  try {
    safeMp4(bytes, file.size);
    if (native && duration <= 120) return sealClip(await cleanVideo(bytes,signal,{compact}), bvid, duration, signal);
    const { buffer, seekSec } = await extract(bytes, duration, signal);
    return snapshot(bvid, duration, 'frame', buffer, seekSec);
  } finally { bytes.fill(0); }
}

export function createBilibiliCapture({
  enabled = false, level = 'frame', maxVideoBytes = VIDEO, fetchBinary = singleHttps
} = {}) {
  if (typeof enabled !== 'boolean' || !['frame','cover','metadata'].includes(level)
      || !int(maxVideoBytes, 1, VIDEO) || typeof fetchBinary !== 'function')
    throw new TypeError('invalid capture options');
  return async function capture({ input, mode = 'frame', compact = false, signal } = {}) {
    if (!enabled || typeof input !== 'string' || !/^BV[a-zA-Z0-9]{10}$/.test(input)
        || !['video','frame','cover','metadata'].includes(mode)) return null;
    const limit = AbortSignal.timeout(22000);
    const linked = signal ? AbortSignal.any([signal, limit]) : limit;
    try {
      return await withMediaBudget({ bytes:TOTAL, signal:linked }, async active => {
        const read = downloader(fetchBinary, input, active);
        const info = await json(read, '/x/web-interface/view?bvid=' + input, VIEW);
        if (info.bvid !== input || (info.state ?? 0) !== 0 || info.redirect_url) reject();
        const { cid, duration } = part(info);
        const metadata = snapshot(input, duration, 'metadata');
        if ([mode, level].includes('metadata') || info.rights?.pay || info.rights?.ugc_pay ||
            info.rights?.is_stein_gate || info.rights?.arc_pay || info.need_buy || info.is_preview) return metadata;
        if (['video','frame'].includes(mode) && level === 'frame' && int(cid, 1, Number.MAX_SAFE_INTEGER) && duration >= 2) {
          try { return await selectedFrame(read, input, cid, duration, maxVideoBytes, active, mode==='video', compact); }
          catch (err) {
            active.throwIfAborted();
            if (err === STOP) return metadata;
          }
        }
        try {
          const buffer = await read(info.pic, 'cover', VIDEO);
          const mime = imageType(buffer);
          if (buffer.length < 128 || !['image/jpeg','image/png','image/webp'].includes(mime)
              || !assertImageGeometry(buffer,mime)
              || (mime === 'image/jpeg' && buffer.readUInt16BE(buffer.length - 2) !== 0xffd9)) reject();
          return snapshot(input, duration, 'cover', buffer);
        } catch {
          active.throwIfAborted();
          return metadata;
        }
      });
    } catch {
      signal?.throwIfAborted();
      return null;
    }
  };
}
