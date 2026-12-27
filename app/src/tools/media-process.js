// 独立进程组使超时/撤回能同时终止工具及其派生进程。等待 close 后才可回收输入。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mediaError } from '../core/media-budget.js';
import { trackMedia } from '../core/media-lifecycle.js';

export const JPEG_BYTES = 6 * 1024 * 1024;
export const PROBE_BYTES = 64 * 1024;
const DIAGNOSTIC_BYTES = 128 * 1024;

function stopTree(child) {
  if (child.pid && process.platform !== 'win32') {
    try { process.kill(-child.pid, 'SIGKILL'); return; } catch { /* 已退出或无独立进程组 */ }
  }
  if (child.pid && process.platform === 'win32') {
    const kill = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    kill.once('error', () => child.kill('SIGKILL'));
    kill.once('close', code => { if (code !== 0) child.kill('SIGKILL'); });
    return;
  }
  try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
}

export function runMediaProcess(command, args, signal, options) {
  return trackMedia(signal, linked => runProcess(command, args, linked, options));
}

async function runProcess(command, args, signal, {
  timeout = 30000, maxStdout = JPEG_BYTES, diagnostic = false, input = null
} = {}) {
  signal?.throwIfAborted();
  const child = spawn(command, args, {
    windowsHide: true, detached: process.platform !== 'win32',
    stdio: [input ? 'pipe' : 'ignore', maxStdout ? 'pipe' : 'ignore', diagnostic ? 'pipe' : 'ignore']
  });
  return new Promise((resolve, reject) => {
    const output = [];
    let bytes = 0, stderrBytes = 0, stderr = '';
    let failure = null;
    const stop = error => {
      if (failure) return;
      failure = error;
      stopTree(child);
    };
    const onAbort = () => stop(signal.reason ?? new Error('已中止'));
    const timer = setTimeout(() => stop(mediaError('timeout', '媒体处理超时')), timeout);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout?.on('error', stop);
    child.stderr?.on('error', stop);
    child.stdout?.on('data', chunk => {
      if (failure) return;
      bytes += chunk.length;
      if (bytes > maxStdout) return stop(mediaError('output', '媒体输出超出限制'));
      output.push(chunk);
    });
    child.stderr?.on('data', chunk => {
      if (failure) return;
      stderrBytes += chunk.length;
      if (stderrBytes > DIAGNOSTIC_BYTES) return stop(mediaError('output', '媒体诊断输出超出限制'));
      // 动图计帧只用最后一条进度，不把输入路径或工具诊断带入错误或遥测。
      stderr = (stderr + chunk).slice(-4096);
    });
    child.once('error', () => {
      failure ??= mediaError('decode', 'ffmpeg 启动失败');
    });
    child.once('close', code => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) reject(signal.reason);
      else if (failure) reject(failure);
      else resolve({ code, stdout: Buffer.concat(output, bytes), stderr });
    });
    if (signal?.aborted) onAbort();
    if (input) {
      child.stdin.on('error', stop);
      child.stdin.end(input);
    }
  });
}

export function withMediaInput(buffer, signal, action) {
  return trackMedia(signal, linked => useInput(buffer, linked, action));
}

async function useInput(buffer, signal, action) {
  signal?.throwIfAborted();
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'qq-ffmpeg-'));
  try {
    const input = path.join(dir, 'input');
    await fs.promises.writeFile(input, buffer, { signal: signal ?? undefined, mode: 0o600 });
    signal?.throwIfAborted();
    return await action(input);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 });
    signal?.throwIfAborted();
  }
}
