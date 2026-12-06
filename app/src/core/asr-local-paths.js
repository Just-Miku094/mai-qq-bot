// 本机转写（whisper.cpp）的模型文件 / 可执行文件定位（从 core/config-legacy.js 机械切出，逻辑不变）。
// 本模块不 import config-legacy（避免静态 import 环）：cfg 由调用方传入，
// config-legacy 里保留同名薄包装（带 getConfig() 默认值），core/config.js 的对外接口不变。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 与 config-legacy 同一目录，路径口径逐字一致。
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DATA_DIR = process.env.QQ_AGENT_DATA_DIR || path.join(ROOT, 'data');

/** PATH 里按顺序尝试的候选名（安装脚本构建出来的名字是 whisper-cli）。 */
export const WHISPER_BIN_CANDIDATES = ['whisper-cli', 'whisper-cpp', 'main'];

/**
 * 本机转写的模型文件：配置 > 环境变量 WHISPER_MODEL > 标准位置里第一个 ggml-*.bin。
 * 标准位置按"越可能被安装到"的顺序找：<数据目录>/asr/（安装脚本的默认落点）、仓库 models/、
 * ~/.cache/whisper.cpp/。同名偏好 small → base → tiny → 其它，保证同一台机器上结果确定。
 *
 * 放在 config-legacy 是因为读盘迁移（判"这台机器装过本机转写吗"）也要用它 —— 判据必须与运行期
 * 完全一致，否则会出现"运行期能用、迁移却判成没装"（2026-09-26 审查 P1）。
 */
export function asrLocalModelFor(cfg) {
  const configured = String(cfg?.asr?.localModel || '').trim();
  if (configured) return configured;
  const fromEnv = String(process.env.WHISPER_MODEL || '').trim();
  if (fromEnv) return fromEnv;
  const dirs = [
    path.join(DATA_DIR, 'asr'),
    path.join(ROOT, 'models'),
    path.join(os.homedir(), '.cache', 'whisper.cpp')
  ];
  const prefer = ['ggml-small.bin', 'ggml-base.bin', 'ggml-tiny.bin'];
  const found = [];
  for (const dir of dirs) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (!/^ggml-.+\.bin$/i.test(name)) continue;
      found.push(path.join(dir, name));
    }
  }
  if (!found.length) return '';
  const rank = (file) => {
    const base = path.basename(file).toLowerCase();
    const hit = prefer.indexOf(base);
    return hit === -1 ? prefer.length : hit;
  };
  return found.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))[0];
}

/**
 * 本机转写的可执行文件：配置 > 环境变量 WHISPER_BIN > 安装脚本的构建产物 > PATH 候选名。
 * 返回"打算用的那个"，真能不能跑由探测决定（见 asr-local.js 的 resolveWhisperBin）。
 */
export function asrLocalBinFor(cfg) {
  // "会用哪个"：配置/环境变量给了就用它（哪怕文件不在——这样用户能看见自己填错的那条路径）；
  // 否则找构建产物 / PATH 候选名。真要判定"能不能跑"用 findWhisperBinSync()（它做存在性检查）。
  const configured = String(cfg?.asr?.localBin || '').trim();
  if (configured) return configured;
  const fromEnv = String(process.env.WHISPER_BIN || '').trim();
  if (fromEnv) return fromEnv;
  return findWhisperBinSyncFor(cfg) || '';
}

/** Windows 上要试 .exe 后缀；其它平台直接按名字找。 */
function binNamesOnPlatform() {
  const names = [...WHISPER_BIN_CANDIDATES];
  if (process.platform === 'win32') return [...names.map((n) => `${n}.exe`), ...names];
  return names;
}

/**
 * 同步找一遍可用的 whisper 二进制（配置里的路径 → 安装脚本的构建产物 → PATH 候选名）。
 * 只做存在性检查，够"要不要把工具注入给模型"用；真能不能跑由 asr-local.js 的异步探测定案。
 */
export function findWhisperBinSyncFor(cfg) {
  const configured = String(cfg?.asr?.localBin || '').trim() || String(process.env.WHISPER_BIN || '').trim();
  const built = path.join(DATA_DIR, 'asr', 'whisper.cpp', 'build', 'bin', 'whisper-cli');
  const seen = new Set();
  for (const candidate of [configured, built, ...binNamesOnPlatform()]) {
    if (!candidate) continue;
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    try {
      if (candidate.includes(path.sep) || candidate.includes('/')) {
        if (fs.existsSync(candidate)) return candidate;
        continue;
      }
      const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
      for (const dir of dirs) {
        const full = path.join(dir, candidate);
        if (fs.existsSync(full)) return candidate;
      }
    } catch { /* 单个目录坏掉就当没找到 */ }
  }
  return null;
}
