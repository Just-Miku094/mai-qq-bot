// 超大图片兜底 + Gemini 原生高清抽帧引擎（自适应多宫格视频故事板 & 智能动图帧条）。
// ffmpeg 是可选能力：缺失或失败时按既定口径抛出错误或回退 null，绝不影响常规图片路径。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sleepAbortable } from '../core/util.js';
import { safeFetchBinary } from '../llm/safe-fetch.js';

export const OVERSIZE_LIMIT_RE = /响应体超过\s*\d+\s*字节限制/;

const PROBE_TTL_MS = 10 * 60 * 1000;
const LINUX_DRAWTEXT_FONT = '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf';
let probeCache = null;
let pendingProbe = null;

// 等 close 再让上层移除临时文件。超时和撤回优先于已缓冲的输出或迟到的成功退出。
async function runProcess(command, args, signal, { stdio, timeout, timeoutMessage, onOutput, onDiagnostic }) {
  signal?.throwIfAborted();
  const child = spawn(command, args, { windowsHide: true, stdio });
  return new Promise((resolve, reject) => {
    let failure = null;
    const stop = error => {
      if (failure) return;
      failure = error;
      try { child.kill('SIGKILL'); } catch { /* 进程可能已退出 */ }
    };
    const onAbort = () => stop(signal.reason ?? new Error('已中止'));
    const timer = setTimeout(() => stop(new Error(timeoutMessage)), timeout);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout?.on('error', stop);
    child.stderr?.on('error', stop);
    if (onOutput) child.stdout.on('data', chunk => { if (!failure) onOutput(chunk); });
    if (onDiagnostic) child.stderr.on('data', chunk => { if (!failure) onDiagnostic(chunk); });
    child.on('error', error => {
      failure ??= new Error(`ffmpeg 启动失败：${error.message}`, { cause: error });
    });
    child.once('close', code => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) reject(signal.reason);
      else if (failure) reject(failure);
      else resolve(code);
    });
    if (signal?.aborted) onAbort();
  });
}

async function probeFfmpeg(signal) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const code = await runProcess('ffmpeg', ['-version'], signal, {
        stdio: 'ignore', timeout: 5000, timeoutMessage: 'ffmpeg 探测超时'
      });
      return code === 0 ? 'ffmpeg' : null;
    } catch {
      signal.throwIfAborted();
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
    job.promise = probeFfmpeg(controller.signal).then(result => {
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

async function withInput(buffer, signal, prefix, action) {
  signal?.throwIfAborted();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    const inputPath = path.join(workDir, 'input');
    await fs.promises.writeFile(inputPath, buffer, { signal: signal ?? undefined });
    signal?.throwIfAborted();
    return await action(inputPath);
  } finally {
    await fs.promises.rm(workDir, { recursive: true, force: true, maxRetries: 2 }).catch(() => { /* 尽力清理 */ });
    signal?.throwIfAborted();
  }
}

async function runFfmpegOnce(ffmpegPath, buffer, vf, signal, { quality = 3 } = {}) {
  return withInput(buffer, signal, 'qq-ffmpeg-', async inputPath => {
    const chunks = [];
    let stderr = '';
    const qv = String(Math.max(2, Math.min(10, Number(quality) || 3)));
    const code = await runProcess(ffmpegPath, [
      '-hide_banner', '-loglevel', 'error', '-protocol_whitelist', 'file', '-i', inputPath,
      '-vf', vf, '-frames:v', '1', '-q:v', qv,
      '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1'
    ], signal, {
      stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000, timeoutMessage: 'ffmpeg 降采样超时（30 秒）',
      onOutput: chunk => chunks.push(chunk),
      onDiagnostic: chunk => { stderr = (stderr + chunk).slice(-4000); }
    });
    const out = Buffer.concat(chunks);
    if (code === 0 && out.length) return out;
    throw new Error(`ffmpeg 降采样失败（exit ${code}）：${stderr.trim().split('\n').pop() || '无错误输出'}`);
  });
}

async function runFfmpeg(ffmpegPath, buffer, vf, signal, options = {}) {
  try {
    return await runFfmpegOnce(ffmpegPath, buffer, vf, signal, options);
  } catch (error) {
    signal?.throwIfAborted();
    if (!/启动失败/.test(String(error?.message ?? ''))) throw error;
    await sleepAbortable(250, signal);
    return runFfmpegOnce(ffmpegPath, buffer, vf, signal, options);
  }
}

export async function fetchOversizedImageAsJpeg(safeUrl, originalError, signal, {
  cap = 12 * 1024 * 1024,
  largeCap = 64 * 1024 * 1024
} = {}) {
  signal?.throwIfAborted();
  if (!OVERSIZE_LIMIT_RE.test(String(originalError?.message ?? ''))) throw originalError;
  const ffmpegPath = await resolveFfmpeg(signal);
  signal?.throwIfAborted();
  if (!ffmpegPath) {
    throw new Error(`${originalError.message}；图片超过 ${Math.round(cap / 1024 / 1024)} MiB 且系统未安装 ffmpeg，无法自动降采样（安装 ffmpeg 后即可支持超大图）`);
  }
  let buffer;
  let contentType;
  try {
    ({ buffer, contentType } = await safeFetchBinary(safeUrl, largeCap, signal));
  } catch (error) {
    signal?.throwIfAborted();
    if (error?.name === 'AbortError') throw error;
    throw originalError;
  }
  if (!buffer?.length || !/^image\//i.test(String(contentType || ''))) throw originalError;
  let vf = "scale='min(2048,iw)':-2";
  if (/^image\/gif/i.test(String(contentType || ''))) {
    vf = gifStripVf(await countGifFrames(ffmpegPath, buffer, signal));
  }
  const jpeg = await runFfmpeg(ffmpegPath, buffer, vf, signal, { quality: 3 });
  return { buffer: jpeg, contentType: 'image/jpeg' };
}

export async function convertStillImageToJpeg(buffer, signal, { maxDimension = 2048 } = {}) {
  signal?.throwIfAborted();
  const ffmpegPath = await resolveFfmpeg(signal);
  signal?.throwIfAborted();
  if (!ffmpegPath) {
    throw new Error('系统未安装 ffmpeg，无法把该图片转成视觉接口支持的 JPEG');
  }
  return runFfmpeg(ffmpegPath, buffer, `scale='min(${maxDimension},iw)':-2`, signal, { quality: 3 });
}

async function countGifFrames(ffmpegPath, buffer, signal) {
  let stderr = '';
  try {
    await withInput(buffer, signal, 'qq-ffmpeg-', inputPath => runProcess(ffmpegPath, [
      '-hide_banner', '-protocol_whitelist', 'file', '-i', inputPath, '-map', '0:v:0', '-f', 'null', '-'
    ], signal, {
      stdio: ['ignore', 'ignore', 'pipe'], timeout: 30000, timeoutMessage: '动图计帧超时',
      onDiagnostic: chunk => { stderr = (stderr + chunk).slice(-8000); }
    }));
    const matches = [...stderr.matchAll(/frame=\s*(\d+)/g)];
    const total = matches.length ? parseInt(matches.at(-1)[1], 10) : 0;
    return total > 0 ? total : null;
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

function gifStripVf(frameCount) {
  if (frameCount === 1) return "scale='min(1024,iw)':-2";
  if (frameCount && frameCount >= 16) {
    const step = Math.ceil(frameCount / 6);
    return `select=not(mod(n\\,${step})),scale=512:-2,tpad=stop_mode=clone:stop=5,tile=3x2`;
  }
  const step = frameCount && frameCount > 4 ? Math.ceil(frameCount / 4) : 1;
  const select = step > 1 ? `select=not(mod(n\\,${step})),` : '';
  return `${select}scale=512:-2,tpad=stop_mode=clone:stop=3,tile=2x2`;
}

export async function probeVideoMeta(ffmpegPath, buffer, signal) {
  signal?.throwIfAborted();
  const probePath = path.join(path.dirname(String(ffmpegPath) || ''), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
  try {
    let text = '';
    await withInput(buffer, signal, 'qq-ffprobe-', inputPath => runProcess(probePath, [
      '-v', 'error', '-show_entries', 'format=duration:stream=codec_type,width,height', '-of', 'json', '-protocol_whitelist', 'file', inputPath
    ], signal, {
      stdio: ['ignore', 'pipe', 'ignore'], timeout: 8000, timeoutMessage: '视频元数据探测超时',
      onOutput: chunk => { text = (text + chunk).slice(-16000); }
    }));
    const parsed = JSON.parse(text || '{}');
    const durationRaw = Number(parsed?.format?.duration);
    const streams = Array.isArray(parsed?.streams) ? parsed.streams : [];
    const videoStream = streams.find((s) => s?.codec_type === 'video') || {};
    const hasAudio = streams.some((s) => s?.codec_type === 'audio');
    return {
      durationSec: Number.isFinite(durationRaw) && durationRaw > 0 ? durationRaw : 0,
      width: Number(videoStream.width) || 0,
      height: Number(videoStream.height) || 0,
      hasAudio
    };
  } catch {
    signal?.throwIfAborted();
    return { durationSec: 0, width: 0, height: 0, hasAudio: false };
  }
}

function chooseStoryboardGrid(durationSec) {
  if (durationSec <= 8) return { cols: 3, rows: 2, frames: 6, tileWidth: 640 };
  if (durationSec <= 40) return { cols: 3, rows: 3, frames: 9, tileWidth: 640 };
  return { cols: 4, rows: 3, frames: 12, tileWidth: 540 };
}

function storyboardFilter({ rate, tileWidth, cols, rows, frames, withTimestamp }) {
  const base = `fps=${rate.toFixed(6)},scale=${tileWidth}:-2`;
  const ts = withTimestamp
    ? `,drawtext=fontfile=${LINUX_DRAWTEXT_FONT}:text='%{pts\\:hms}':x=10:y=10:fontsize=22:fontcolor=white:box=1:boxcolor=black@0.55`
    : '';
  return `${base}${ts},tpad=stop_mode=clone:stop=${frames - 1},tile=${cols}x${rows}`;
}

/**
 * Gemini 高清自适应视频故事板：
 * - ≤8s → 3×2（6 帧，每格 640px 宽）
 * - 8~40s → 3×3（9 帧，每格 640px 宽）
 * - >40s → 4×3（12 帧，每格 540px 宽）
 * 带时间戳角标（字体可用时），失败自动无字重试，输出 high-quality JPEG（-q:v 3）。
 */
export async function convertVideoToStoryboard(buffer, signal) {
  const ffmpegPath = await resolveFfmpeg(signal);
  signal?.throwIfAborted();
  if (!ffmpegPath) return null;
  try {
    const probed = await probeVideoMeta(ffmpegPath, buffer, signal);
    const seconds = probed.durationSec > 0 ? probed.durationSec : 10;
    const grid = chooseStoryboardGrid(seconds);
    const rate = grid.frames / Math.max(1, Math.min(600, seconds));
    const hasFont = fs.existsSync(LINUX_DRAWTEXT_FONT);
    let jpeg = null;
    if (hasFont) {
      try {
        jpeg = await runFfmpeg(
          ffmpegPath,
          buffer,
          storyboardFilter({ rate, ...grid, withTimestamp: true }),
          signal,
          { quality: 3 }
        );
      } catch (err) {
        signal?.throwIfAborted();
        jpeg = null;
      }
    }
    if (!jpeg?.length) {
      jpeg = await runFfmpeg(
        ffmpegPath,
        buffer,
        storyboardFilter({ rate, ...grid, withTimestamp: false }),
        signal,
        { quality: 3 }
      );
    }
    if (!jpeg?.length) return null;
    return {
      buffer: jpeg,
      meta: {
        durationSec: probed.durationSec > 0 ? Number(probed.durationSec.toFixed(1)) : 0,
        width: probed.width,
        height: probed.height,
        hasAudio: probed.hasAudio,
        cols: grid.cols,
        rows: grid.rows,
        frames: grid.frames
      }
    };
  } catch (error) {
    signal?.throwIfAborted();
    return null;
  }
}

export async function convertVideoToFrameStrip(buffer, signal) {
  const out = await convertVideoToStoryboard(buffer, signal);
  return out?.buffer ?? null;
}

export async function convertGifToStillStrip(buffer, signal) {
  const ffmpegPath = await resolveFfmpeg(signal);
  signal?.throwIfAborted();
  if (!ffmpegPath) return null;
  try {
    const frameCount = await countGifFrames(ffmpegPath, buffer, signal);
    const jpeg = await runFfmpeg(ffmpegPath, buffer, gifStripVf(frameCount), signal, { quality: 3 });
    if (!jpeg?.length) return null;
    return jpeg;
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}
