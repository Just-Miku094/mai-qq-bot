// 超大图片兜底 + Gemini 原生高清抽帧引擎（自适应多宫格视频故事板 & 智能动图帧条）。
// ffmpeg 是可选能力：缺失或失败时按既定口径抛出错误或回退 null，绝不影响常规图片路径。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { safeFetchBinary } from '../llm/safe-fetch.js';

export const OVERSIZE_LIMIT_RE = /响应体超过\s*\d+\s*字节限制/;

const PROBE_TTL_MS = 10 * 60 * 1000;
const LINUX_DRAWTEXT_FONT = '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf';
let probeCache = { at: 0, path: null };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function probeFfmpegOnce() {
  let child;
  try {
    child = spawn('ffmpeg', ['-version'], { stdio: 'ignore', windowsHide: true });
  } catch {
    return { error: true };
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* 已退出 */ }
      resolve({ error: true });
    }, 5000);
    timer.unref?.();
    child.on('error', (error) => { clearTimeout(timer); resolve({ error }); });
    child.on('exit', (code) => { clearTimeout(timer); resolve({ code }); });
  });
}

export async function resolveFfmpeg() {
  const cached = probeCache.path;
  if (cached && Date.now() - probeCache.at < PROBE_TTL_MS) return cached;
  if (!cached && Date.now() - probeCache.at < PROBE_TTL_MS) return null;
  probeCache.at = Date.now();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const outcome = await probeFfmpegOnce();
    if (!outcome.error) {
      probeCache.path = outcome.code === 0 ? 'ffmpeg' : null;
      return probeCache.path;
    }
    if (attempt === 0) await sleep(250);
  }
  probeCache.path = null;
  return probeCache.path;
}

async function runFfmpegOnce(ffmpegPath, buffer, vf, signal, { quality = 3 } = {}) {
  signal?.throwIfAborted();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-ffmpeg-'));
  const inputPath = path.join(workDir, 'input');
  const cleanup = () => { try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* 尽力清理 */ } };
  const qv = String(Math.max(2, Math.min(10, Number(quality) || 3)));
  let child;
  try {
    fs.writeFileSync(inputPath, buffer);
    child = spawn(ffmpegPath, [
      '-hide_banner', '-loglevel', 'error',
      '-i', inputPath,
      '-vf', vf,
      '-frames:v', '1',
      '-q:v', qv,
      '-f', 'image2pipe',
      '-vcodec', 'mjpeg',
      'pipe:1'
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    cleanup();
    throw error;
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let stderr = '';
    let settled = false;
    let timer = null;
    const onAbort = () => settle(reject, new Error('已中止'));
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      try { child.kill(); } catch { /* 已退出 */ }
      cleanup();
      fn(value);
    };
    timer = setTimeout(() => settle(reject, new Error('ffmpeg 降采样超时（30 秒）')), 30000);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      if (stderr.length > 4000) stderr = stderr.slice(-4000);
    });
    child.on('error', (error) => settle(reject, new Error(`ffmpeg 启动失败：${error.message}`)));
    child.on('close', (code) => {
      const out = Buffer.concat(chunks);
      if (code === 0 && out.length) settle(resolve, out);
      else settle(reject, new Error(`ffmpeg 降采样失败（exit ${code}）：${stderr.trim().split('\n').pop() || '无错误输出'}`));
    });
  });
}

async function runFfmpeg(ffmpegPath, buffer, vf, signal, options = {}) {
  try {
    return await runFfmpegOnce(ffmpegPath, buffer, vf, signal, options);
  } catch (error) {
    if (!/启动失败/.test(String(error?.message ?? ''))) throw error;
    await sleep(250);
    return runFfmpegOnce(ffmpegPath, buffer, vf, signal, options);
  }
}

export async function fetchOversizedImageAsJpeg(safeUrl, originalError, signal, {
  cap = 12 * 1024 * 1024,
  largeCap = 64 * 1024 * 1024
} = {}) {
  if (!OVERSIZE_LIMIT_RE.test(String(originalError?.message ?? ''))) throw originalError;
  const ffmpegPath = await resolveFfmpeg();
  if (!ffmpegPath) {
    throw new Error(`${originalError.message}；图片超过 ${Math.round(cap / 1024 / 1024)} MiB 且系统未安装 ffmpeg，无法自动降采样（安装 ffmpeg 后即可支持超大图）`);
  }
  let buffer;
  let contentType;
  try {
    ({ buffer, contentType } = await safeFetchBinary(safeUrl, largeCap, signal));
  } catch (error) {
    if (signal?.aborted || error?.name === 'AbortError') throw error;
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
  const ffmpegPath = await resolveFfmpeg();
  if (!ffmpegPath) {
    throw new Error('系统未安装 ffmpeg，无法把该图片转成视觉接口支持的 JPEG');
  }
  return runFfmpeg(ffmpegPath, buffer, `scale='min(${maxDimension},iw)':-2`, signal, { quality: 3 });
}

async function countGifFrames(ffmpegPath, buffer, signal) {
  signal?.throwIfAborted();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-ffmpeg-'));
  const inputPath = path.join(workDir, 'input');
  const cleanup = () => { try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* 尽力清理 */ } };
  let child;
  try {
    fs.writeFileSync(inputPath, buffer);
  } catch {
    cleanup();
    return null;
  }
  return new Promise((resolve) => {
    let stderr = '';
    let settled = false;
    let timer = null;
    const settle = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      try { child.kill(); } catch { /* 已退出 */ }
      cleanup();
      resolve(value);
    };
    const onAbort = () => settle(null);
    try {
      child = spawn(ffmpegPath, [
        '-hide_banner', '-i', inputPath,
        '-map', '0:v:0', '-f', 'null', '-'
      ], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    } catch {
      cleanup();
      resolve(null);
      return;
    }
    timer = setTimeout(() => settle(null), 30000);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      if (stderr.length > 8000) stderr = stderr.slice(-8000);
    });
    child.on('error', () => settle(null));
    child.on('close', () => {
      const matches = [...stderr.matchAll(/frame=\s*(\d+)/g)];
      const total = matches.length ? parseInt(matches[matches.length - 1][1], 10) : 0;
      settle(total > 0 ? total : null);
    });
  });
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
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-ffprobe-'));
  const inputPath = path.join(workDir, 'input');
  try {
    fs.writeFileSync(inputPath, buffer);
    const out = await new Promise((resolve) => {
      const child = spawn(probePath, [
        '-v', 'error',
        '-show_entries', 'format=duration:stream=codec_type,width,height',
        '-of', 'json',
        inputPath
      ], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      let text = '';
      let done = false;
      const settle = (value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(value);
      };
      const onAbort = () => { try { child.kill(); } catch { /* 已退出 */ } settle(''); };
      const timer = setTimeout(() => { try { child.kill(); } catch { /* 已退出 */ } settle(''); }, 8000);
      timer.unref?.();
      signal?.addEventListener('abort', onAbort, { once: true });
      child.stdout.on('data', (c) => { text = (text + c).slice(-16000); });
      child.on('error', () => settle(''));
      child.on('close', () => settle(text));
    });
    const parsed = JSON.parse(String(out || '{}'));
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
    return { durationSec: 0, width: 0, height: 0, hasAudio: false };
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* 尽力清理 */ }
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
  const ffmpegPath = await resolveFfmpeg();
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
        if (signal?.aborted) throw err;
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
    if (signal?.aborted) throw error;
    return null;
  }
}

export async function convertVideoToFrameStrip(buffer, signal) {
  const out = await convertVideoToStoryboard(buffer, signal);
  return out?.buffer ?? null;
}

export async function convertGifToStillStrip(buffer, signal) {
  const ffmpegPath = await resolveFfmpeg();
  if (!ffmpegPath) return null;
  try {
    const frameCount = await countGifFrames(ffmpegPath, buffer, signal);
    const jpeg = await runFfmpeg(ffmpegPath, buffer, gifStripVf(frameCount), signal, { quality: 3 });
    if (!jpeg?.length) return null;
    return jpeg;
  } catch {
    return null;
  }
}
