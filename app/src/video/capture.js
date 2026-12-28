import { isMediaStopped } from '../core/media-lifecycle.js';
import { noteVideoFault, observeDownloadLimit } from './metrics.js';
import { cleanVideo } from './clean-video.js';
import https from 'node:https';
import { promises as dns } from 'node:dns';
import { addAbortListener } from 'node:events';
import { isIP } from 'node:net';
import { isHostAllowed, isPrivateIp, readBounded } from '../llm/safe-fetch.js';
import { mediaStage, withMediaBudget } from '../core/media-budget.js';

const KiB = 1024, MiB = 1024 * KiB;
const TOTAL = 6 * MiB, VIDEO = 5 * MiB, VIEW = 512 * KiB, PLAY = 128 * KiB;
const API = 'https://api.bilibili.com';
const domains = { api: ['api.bilibili.com'], video: ['bilivideo.com', 'bilivideo.cn'] };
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

async function singleHttps(raw, limit, signal, { headers, reserveBytes, short = false, check }) {
  const url = new URL(raw);
  const ip = await pinned(url.hostname, signal);
  signal.throwIfAborted();
  check();
  return new Promise((resolve, fail) => {
    const req = https.request({
      method:'GET', hostname:ip, port:443, agent:false, servername:url.hostname,
      path:url.pathname + url.search, headers:{ ...headers, host:url.host },
      signal, timeout:4000, rejectUnauthorized:true, maxHeaderSize:16384
    }, res => {
      if (short) {
        if ([301,302,303,307,308].includes(res.statusCode)) resolve({ location:res.headers.location });
        else fail(STOP);
        res.destroy();
        return;
      }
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
    req.on('timeout', () => {
      noteVideoFault(signal, 'timeout');
      req.destroy(new Error('stop'));
    });
    req.on('error', fail);
    req.end();
  });
}

function downloader(fetchBinary, bvid, signal, check, tracker) {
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
    const limitSignal = AbortSignal.timeout(kind === 'video' ? 8500 : 3500);
    const limited = AbortSignal.any([signal, limitSignal]);
    const drop = observeDownloadLimit(tracker,limited,limitSignal);
    const { buffer } = await mediaStage('download', async () => {
      let result;
      try { check(); result = await fetchBinary(url, cap, limited, { headers, reserveBytes, check }); }
      catch { signal.throwIfAborted(); stop(); }
      finally { drop(); }
      if (!Buffer.isBuffer(result?.buffer)) reject();
      if (limited.aborted || !int(result.buffer.length, 1, cap)) {
        result.buffer.fill(0);
        limited.throwIfAborted();
        reject();
      }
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

function part(info) {
  const first = info.pages?.[0];
  if (first && (first.page !== 1 || first.cid !== info.cid)) reject();
  if (!first && info.videos > 1) reject();
  const duration = first?.duration ?? info.duration;
  return { cid:info.cid, duration:int(duration, 1, 86400) ? duration : null };
}

// A share URL is a locator only. Never fetch the Location value itself.
export function canonicalRedirect(raw) {
  if (typeof raw !== 'string' || raw.length > 4096 || /[\s\\;#\x00-\x1f\x7f]/.test(raw)) reject();
  const match=/^https?:\/\/(?:(?:www|m)\.)?bilibili\.com\/video\/(BV[a-zA-Z0-9]{10})\/?(?:\?[^?]*)?$/.exec(raw);
  if (!match) reject();
  for (const [name,value] of new URL(raw).searchParams) {
    if (!/^[a-zA-Z0-9_-]+$/.test(name) || (name.toLowerCase()==='p' && value!=='1')) reject();
  }
  return match[1];
}

async function resolveInput(input,fetchBinary,signal,check,tracker) {
  if (typeof input !== 'string') reject();
  if (/^BV[a-zA-Z0-9]{10}$/.test(input)) return input;
  if (!/^https:\/\/b23\.tv\/[a-zA-Z0-9]{4,32}$/.test(input)) reject();
  const timer = AbortSignal.timeout(3500);
  const limited = AbortSignal.any([signal, timer]);
  const drop = observeDownloadLimit(tracker,limited,timer);
  try {
    check();
    const result=await fetchBinary(input,0,limited,{short:true, check,
      headers:{'User-Agent':'Stardust-QQBot/1.0','Accept-Encoding':'identity'}});
    limited.throwIfAborted();
    return canonicalRedirect(result.location);
  } finally { drop(); }
}

async function load(read, bvid, cid, duration, signal) {
  const data = await json(read, '/x/player/playurl?bvid=' + bvid + '&cid=' + cid +
    '&qn=16&fnval=1&platform=html5', PLAY);
  if ((data.bvid !== undefined && data.bvid !== bvid) || (data.cid !== undefined && data.cid !== cid)
      || data.is_preview || data.need_buy || data.is_drm) stop();
  if (!Array.isArray(data.durl) || data.durl.length !== 1) reject();
  const [file] = data.durl;
  if (file?.size > VIDEO) return { reason:'too_large' };
  if ((file?.order ?? 1) !== 1 || (file.size != null && !int(file.size, 32, VIDEO))) reject();
  const bytes = await read(file.url, 'video', VIDEO);
  try {
    safeMp4(bytes, file.size);
    const clip = await cleanVideo(bytes,signal);
    if (signal.aborted || Math.abs(clip.duration - duration)>1) {
      clip.buffer.fill(0);
      reject();
    }
    return clip;
  } finally { bytes.fill(0); }
}

export async function fetchClip({input,signal,fetchBinary=singleHttps,check=()=>{}}) {
  const limit = AbortSignal.timeout(22000);
  const linked = signal ? AbortSignal.any([signal, limit]) : limit;
  const drop = observeDownloadLimit(signal,linked,limit);
  let clip;
  try {
    await withMediaBudget({bytes:TOTAL,signal:linked},async active => {
      const bvid = await resolveInput(input,fetchBinary,active,check,linked);
      const read = downloader(fetchBinary,bvid,active,check,linked);
      const info = await json(read,'/x/web-interface/view?bvid=' + bvid,VIEW);
      if (info.bvid!==bvid || (info.state ?? 0)!==0 || info.redirect_url) reject();
      const {cid,duration} = part(info);
      if (!int(cid,1,Number.MAX_SAFE_INTEGER) || duration<2) reject();
      if (info.rights?.pay || info.rights?.ugc_pay || info.rights?.is_stein_gate ||
          info.rights?.arc_pay || info.need_buy || info.is_preview || info.is_drm) reject();
      if (duration>120) { clip={reason:'too_long'}; return; }
      clip=await load(read,bvid,cid,duration,active);
    });
    linked.throwIfAborted();
    check();
    return clip;
  } catch (error) {
    if (isMediaStopped(error)) noteVideoFault(linked, 'draining');
    clip?.buffer?.fill(0);
    signal?.throwIfAborted();
    return {reason:'unavailable'};
  } finally { drop(); }
}
