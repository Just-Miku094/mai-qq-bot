// 同一附件只落盘一次。元数据、计帧、编码和无角标重试共享一个受限工作目录。
import fs from 'node:fs';
import path from 'node:path';
import { sleepAbortable } from '../core/util.js';
import { safeFetchBinary } from '../llm/safe-fetch.js';
import { useMediaSource } from '../core/media-source.js';
import { mediaPrefix } from '../core/media-spool.js';
import { mediaError, mediaStage, MEDIA_START_BYTES, withMediaBudget } from '../core/media-budget.js';
import { detectFileImageMime } from '../core/media-file.js';
import { assertGeometry, assertImageGeometry, boundedScale, IMAGE_PIXELS, VIDEO_PIXELS } from './media-geometry.js';
import { runMediaProcess, withMediaInput, PROBE_BYTES } from './media-process.js';

export const OVERSIZE_LIMIT_RE = /响应体超过\s*\d+\s*字节限制/;
const PROBE_TTL_MS = 10 * 60 * 1000;
const INPUT_LIMIT = 64 * 1024 * 1024;
const LINUX_DRAWTEXT_FONT = '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf';
let probeCache = null;
let pendingProbe = null;

async function probeFfmpeg(signal) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const { code } = await runMediaProcess('ffmpeg', ['-version'], signal, {
        maxStdout: PROBE_BYTES, timeout: 5000
      });
      return code === 0 ? 'ffmpeg' : null;
    } catch (err) {
      signal.throwIfAborted();
      if (err?.mediaReason === 'timeout' || err?.mediaReason === 'output') throw err;
      if (attempt === 0) await sleepAbortable(250, signal);
    }
  }
  return null;
}

export async function resolveFfmpeg(signal) {
  signal?.throwIfAborted();
  if (probeCache && Date.now() - probeCache.at < PROBE_TTL_MS) return probeCache.path;

  // 同批媒体共用一次探测。只在最后一个等待者退出时取消，尚未完成的探测不写缓存。
  if (!pendingProbe || pendingProbe.controller.signal.aborted) {
    const controller = new AbortController();
    const job = { controller, waiters: 0 };
    pendingProbe = job;
    job.promise = mediaStage('probe', () => probeFfmpeg(controller.signal)).then(result => {
      if (!controller.signal.aborted) probeCache = { at: Date.now(), path: result };
      return result;
    }).finally(() => {
      if (pendingProbe === job) pendingProbe = null;
    });
  }
  const job = pendingProbe;
  job.waiters++;
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      if (--job.waiters === 0) job.controller.abort(signal.reason);
      else reject(signal.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    const finish = (fn, value) => {
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) reject(signal.reason);
      else fn(value);
    };
    job.promise.then(path => finish(resolve, path), error => finish(reject, error));
  });
}

function reserveInput(buffer, signal, action) {
  signal?.throwIfAborted();
  if (!buffer?.length || buffer.length > INPUT_LIMIT) throw mediaError('input', '媒体输入大小超出限制');
  return withMediaBudget({ bytes: buffer.length, signal }, action);
}

function inputFlags(pixels) {
  return ['-protocol_whitelist', 'file', '-threads', '1', '-max_pixels', String(pixels)];
}

const emptyMeta = () => ({ durationSec: 0, width: 0, height: 0, hasAudio: false });

async function probeInput(ffmpeg, input, signal, video = true) {
  const ffprobe = path.join(path.dirname(ffmpeg), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
  const result = await mediaStage('probe', async () => {
    const { code, stdout } = await runMediaProcess(ffprobe, [
      '-v', 'error', '-show_entries', 'format=duration:stream=codec_type,width,height', '-of', 'json',
      ...inputFlags(video ? VIDEO_PIXELS : IMAGE_PIXELS), input
    ], signal, { maxStdout: PROBE_BYTES, timeout: 8000 });
    if (code !== 0 || !stdout.length) throw mediaError('decode', '媒体元数据缺失');
    let data;
    try { data = JSON.parse(stdout.toString('utf8')); } catch { throw mediaError('decode', '媒体元数据缺失'); }
    const streams = Array.isArray(data?.streams) ? data.streams : [];
    const visuals = streams.filter(s => s?.codec_type === 'video');
    if (!visuals.length) throw mediaError('decode', '媒体元数据缺失');
    for (const stream of visuals) assertGeometry(stream.width, stream.height, video);
    const duration = Number(data?.format?.duration);
    return { buffer: stdout, meta: {
      durationSec: Number.isFinite(duration) && duration > 0 ? duration : 0,
      width: visuals[0].width, height: visuals[0].height,
      hasAudio: streams.some(s => s?.codec_type === 'audio')
    } };
  });
  return result.meta;
}

export async function probeVideoMeta(ffmpegPath, buffer, signal) {
  return reserveInput(buffer, signal, async () => {
    try {
      return await withMediaInput(buffer, signal, input => probeInput(ffmpegPath, input, signal));
    } catch (error) {
      signal?.throwIfAborted();
      if (error?.mediaReason && error.mediaReason !== 'decode') throw error;
      return emptyMeta();
    }
  });
}

async function encode(ffmpeg, input, filter, signal, pixels = IMAGE_PIXELS) {
  return mediaStage('transcode', async () => {
    const args = [
      '-hide_banner', '-nostdin', '-loglevel', 'error', '-filter_threads', '1',
      ...inputFlags(pixels), '-flags', '+drop_changed', '-i', input,
      '-an', '-sn', '-vf', filter, '-frames:v', '1', '-q:v', '3',
      '-threads', '1', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1'
    ];
    let result;
    try {
      result = await runMediaProcess(ffmpeg, args, signal);
    } catch (error) {
      signal?.throwIfAborted();
      if (!/启动失败/.test(error?.message)) throw error;
      await sleepAbortable(250, signal);
      result = await runMediaProcess(ffmpeg, args, signal);
    }
    if (result.code !== 0 || !result.stdout.length) throw mediaError('decode', 'ffmpeg 降采样失败');
    return result.stdout;
  });
}

async function countGifFrames(ffmpeg, input, signal) {
  const { stderr } = await mediaStage('probe', async () => {
    const result = await runMediaProcess(ffmpeg, [
      '-hide_banner', '-nostdin', '-filter_threads', '1', ...inputFlags(IMAGE_PIXELS), '-flags', '+drop_changed',
      '-i', input, '-map', '0:v:0', '-threads', '1', '-f', 'null', '-'
    ], signal, { diagnostic: true, maxStdout: 0 });
    if (result.code !== 0) throw mediaError('decode', 'ffmpeg 降采样失败');
    return result;
  });
  const matches = [...stderr.matchAll(/frame=\s*(\d+)/g)];
  return Number(matches.at(-1)?.[1]) || 0;
}

function gifStripVf(frameCount) {
  if (frameCount === 1) return boundedScale(1024, 1024);
  const cols = frameCount >= 16 ? 3 : 2;
  const step = Math.ceil(frameCount / (cols * 2));
  const select = step > 1 ? `select=not(mod(n\\,${step})),` : '';
  return `${select}${boundedScale(512, 512, true)},tpad=stop_mode=clone:stop=${cols * 2 - 1},tile=${cols}x2`;
}

async function convertImage(buffer, signal, { gif = false, maxDimension = 2048 } = {}) {
  return reserveInput(buffer, signal, async () => {
    const mime = detectFileImageMime(mediaPrefix(buffer));
    const dimensions = assertImageGeometry(mediaPrefix(buffer), mime);
    const ffmpeg = await resolveFfmpeg(signal);
    signal?.throwIfAborted();
    if (!ffmpeg) {
      if (gif) return null;
      throw mediaError('decode', '系统未安装 ffmpeg，无法把该图片转成视觉接口支持的 JPEG');
    }
    return withMediaInput(buffer, signal, async input => {
      if (mime && !dimensions) {
        await probeInput(ffmpeg, input, signal, false);
      }
      const size = Math.min(2048, Math.max(2, Math.floor(Number(maxDimension)) || 2048));
      const vf = gif ? gifStripVf(await countGifFrames(ffmpeg, input, signal)) : boundedScale(size, size);
      return encode(ffmpeg, input, vf, signal);
    });
  });
}

export async function convertStillImageToJpeg(buffer, signal, { maxDimension = 2048 } = {}) {
  return convertImage(buffer, signal, { maxDimension });
}

export async function convertGifToStillStrip(buffer, signal) {
  return convertImage(buffer, signal, { gif: true });
}

export async function convertOversizedImageToJpeg(buffer, signal) {
  signal?.throwIfAborted();
  const mime = detectFileImageMime(mediaPrefix(buffer));
  if (!mime) throw mediaError('decode', 'ffmpeg 降采样失败');
  const jpeg = await convertImage(buffer, signal, { gif: mime === 'image/gif' });
  if (!jpeg) throw mediaError('decode', '系统未安装 ffmpeg，无法自动降采样');
  return jpeg;
}

export async function fetchOversizedImageAsJpeg(safeUrl, originalError, signal, {
  cap = 12 * 1024 * 1024, largeCap = INPUT_LIMIT
} = {}) {
  signal?.throwIfAborted();
  if (!OVERSIZE_LIMIT_RE.test(String(originalError?.message ?? ''))) throw originalError;
  const bytes = Math.min(largeCap, INPUT_LIMIT);
  return withMediaBudget({ bytes: Math.min(bytes, MEDIA_START_BYTES), signal }, async () => {
    const ffmpeg = await resolveFfmpeg(signal);
    signal?.throwIfAborted();
    if (!ffmpeg) throw new Error(`${originalError.message}；图片超过 ${Math.round(cap / 1024 / 1024)} MiB 且系统未安装 ffmpeg，无法自动降采样（安装 ffmpeg 后即可支持超大图）`);
    let downloaded = false;
    try {
      return await useMediaSource(signal, 'large-image', (deadline, reserveBytes, createSink) =>
        safeFetchBinary(safeUrl, bytes, deadline, { reserveBytes, createSink }), async file => {
        downloaded = true;
        if (!file.buffer?.length || !/^image\//i.test(String(file.contentType || ''))) throw originalError;
        return { buffer: await convertOversizedImageToJpeg(file.buffer, signal), contentType: 'image/jpeg' };
      });
    } catch (error) {
      signal?.throwIfAborted();
      if (downloaded || error?.mediaReason || error?.name === 'TimeoutError' || error?.name === 'AbortError') throw error;
      throw originalError;
    }
  });
}

function chooseStoryboardGrid(durationSec) {
  if (durationSec <= 8) return { cols: 3, rows: 2, frames: 6, tileWidth: 640 };
  if (durationSec <= 40) return { cols: 3, rows: 3, frames: 9, tileWidth: 640 };
  return { cols: 4, rows: 3, frames: 12, tileWidth: 540 };
}

function storyboardFilter({ rate, tileWidth, cols, rows, frames }, withTimestamp) {
  // FFmpeg applies the rotation matrix before this filter. Use the resulting
  // display ratio, with square pixels as the fallback for an unspecified SAR.
  const ratio = '(iw/ih*if(gt(sar,0),sar,1))';
  const even = expr => "'max(2,2*trunc((" + expr + ")/2))'";
  const width = even(`min(${tileWidth},768*${ratio})`);
  const height = even(`min(768,${tileWidth}/${ratio})`);
  const base = `fps=${rate.toFixed(6)},scale=${width}:${height},setsar=1`;
  const ts = withTimestamp
    ? `,drawtext=fontfile=${LINUX_DRAWTEXT_FONT}:text='%{pts\\:hms}':x=10:y=10:fontsize=22:fontcolor=white:box=1:boxcolor=black@0.55`
    : '';
  return `${base}${ts},tpad=stop_mode=clone:stop=${frames - 1},tile=${cols}x${rows}`;
}

export async function convertVideoToStoryboard(buffer, signal) {
  return reserveInput(buffer, signal, async () => {
    const ffmpeg = await resolveFfmpeg(signal);
    signal?.throwIfAborted();
    if (!ffmpeg) throw mediaError('unavailable', '视频抽帧缺少 ffmpeg');
    return withMediaInput(buffer, signal, async input => {
      const meta = await probeInput(ffmpeg, input, signal);
      const seconds = meta.durationSec || 10;
      const grid = chooseStoryboardGrid(seconds);
      const rate = grid.frames / Math.max(1, Math.min(600, seconds));
      const render = stamp => encode(ffmpeg, input, storyboardFilter({ rate, ...grid }, stamp), signal, VIDEO_PIXELS);
      let jpeg;
      if (fs.existsSync(LINUX_DRAWTEXT_FONT)) {
        try { jpeg = await render(true); }
        catch (error) {
          signal?.throwIfAborted();
          if (error?.mediaReason !== 'decode') throw error;
        }
      }
      jpeg ??= await render(false);
      return {
        buffer: jpeg,
        meta: {
          ...meta, durationSec: Number(meta.durationSec.toFixed(1)),
          cols: grid.cols, rows: grid.rows, frames: grid.frames
        }
      };
    });
  });
}

export async function convertVideoToFrameStrip(buffer, signal) {
  try {
    return (await convertVideoToStoryboard(buffer, signal)).buffer;
  } catch (error) {
    signal?.throwIfAborted();
    if (['decode', 'unavailable'].includes(error?.mediaReason)) return null;
    throw error;
  }
}
