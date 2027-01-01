#!/usr/bin/env node
// 每轮只拥有自己的临时根。所有子进程应继承 TMPDIR/TMP/TEMP，另建最小
// 环境的测试也要把临时目录指到自己的夹具。绝不扫描父目录或回收其他轮的残留。
// 正常、失败、INT 和 TERM 都收尾。KILL 后的残留不授权下次清理。
//
// 用法：
//   node scripts/test-suite.mjs             # = npm test（单元 + 提示词/渲染/滚动/用量回归）
//   node scripts/test-suite.mjs unit        # = npm run test:unit
//   node scripts/test-suite.mjs local       # = npm run test:local
//   node scripts/test-suite.mjs regression  # = 四个独立回归脚本
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 单元用例即目录清单：等价于 `node --test test/*.test.mjs`，但不依赖 shell 展开 glob
// （npm 在 Windows 下走 cmd.exe，glob 不展开，交给 shell 会在跨平台时掉用例）。
const UNIT_FILES = fs
  .readdirSync(path.join(repoRoot, 'test'))
  .filter((f) => f.endsWith('.test.mjs'))
  .sort()
  .map((f) => path.join('test', f));

// 并发度默认压到 4：几百个测试文件里不少会临时监听端口/启动 app，默认按 CPU 核数
// 并发时 Windows 上偶发端口抢占（表现为某个文件整体 "test failed"、单独跑却全绿）。
const TEST_CONCURRENCY = String(Math.max(1, Number(process.env.QQ_AGENT_TEST_CONCURRENCY) || 4));

const SUITES = {
  unit: [[process.execPath, [`--test-concurrency=${TEST_CONCURRENCY}`, '--test', ...UNIT_FILES]]],
  regression: [
    [process.execPath, ['test/test-prompt.mjs']],
    [process.execPath, ['test/render-test.mjs']],
    [process.execPath, ['test/scroll-test.mjs']],
    [process.execPath, ['test/usage-e2e.mjs']],
  ],
  local: [[process.execPath, ['test/local/run.mjs']]],
  // 覆盖率：与 unit 同一批文件，只是多一个 Node 内置覆盖率开关；
  // 走这里可以复用 TMPDIR 重定向与统一清理。
  // 2026-11-05 基线：line 68.15% / branch 70.06% / funcs 73.58%，门槛各留约 1 个点余量。
  // ratchet：每个 release 只许上调，不许下调；低于门槛 Node 直接以非 0 退出。
  coverage: [[process.execPath, [
    `--test-concurrency=${TEST_CONCURRENCY}`,
    '--experimental-test-coverage',
    '--test-coverage-lines=67',
    '--test-coverage-branches=69',
    '--test-coverage-functions=72',
    '--test', ...UNIT_FILES
  ]]],
};
// 默认集与改动前的 `npm test` 完全一致：只含 unit + regression，不含 local。
SUITES.all = [...SUITES.unit, ...SUITES.regression];

const requested = process.argv[2] || 'all';
const commands = SUITES[requested];
if (!commands) {
  console.error(`未知测试集：${requested}（可选：${Object.keys(SUITES).join(' / ')}）`);
  process.exit(2);
}

// 解析一次基目录，兼容系统临时目录本身是链接的情况。POSIX 保持目录
// 描述符打开，避免根被删除后 inode 复用。Windows 用文件标识和创建时间。
function hasIdentity(stat) {
  return typeof stat.dev === 'bigint' && typeof stat.ino === 'bigint' && stat.ino > 0n;
}

function createRoot() {
  try {
    const base = fs.realpathSync.native(os.tmpdir());
    const dir = fs.mkdtempSync(path.join(base, 'qq-test-root-'));
    const fd = process.platform === 'win32' ? null : fs.openSync(dir,
      fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    const identity = fd === null
      ? fs.lstatSync(dir, { bigint: true })
      : fs.fstatSync(fd, { bigint: true });
    if (!identity.isDirectory() || !hasIdentity(identity) || fs.realpathSync.native(dir) !== dir) {
      throw new Error('identity-unknown');
    }
    return { base, dir, fd, identity };
  } catch {
    console.error('[test-suite] setup: identity-unknown');
    process.exit(1);
  }
}
const { base, dir: tmpRoot, fd, identity } = createRoot();

function ownershipProblem() {
  try {
    const stat = fs.lstatSync(tmpRoot, { bigint: true });
    if (stat.isSymbolicLink()) return 'root-link';
    if (!stat.isDirectory()) return 'root-type';
    if (path.dirname(tmpRoot) !== base || fs.realpathSync.native(tmpRoot) !== tmpRoot) return 'root-outside';
    if (!hasIdentity(stat)) return 'identity-unknown';
    if (stat.dev !== identity.dev || stat.ino !== identity.ino ||
        (fd === null && stat.birthtimeNs !== identity.birthtimeNs)) return 'root-replaced';
    return null;
  } catch {
    return 'identity-unknown';
  }
}

let cleaned = false;
function cleanup() {
  if (cleaned) return;
  cleaned = true;
  try {
    const problem = ownershipProblem();
    if (problem) {
      console.error('[test-suite] cleanup: ' + problem);
      return;
    }
    // Windows 上刚退出的子进程可能短暂持有文件句柄。
    fs.rmSync(tmpRoot, { recursive: true, maxRetries: fd === null ? 25 : 0, retryDelay: 200 });
  } catch {
    // 保持原退出码，不输出本机路径和异常内容。
    console.error('[test-suite] cleanup: remove-failed');
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); }
      catch { console.error('[test-suite] cleanup: close-failed'); }
    }
  }
}
process.once('exit', cleanup);

// ACP 的账号与历史位于用户目录，单独改 TMP 和 QQ_AGENT_DATA_DIR 无法隔离。
const testHome = fs.mkdtempSync(path.join(tmpRoot, 'home-'));
// 单元测试会频繁 createApp().start()；默认配置里的技能索引是真实 GitHub 地址，
// 启动预热会让每个测试都发一次外网请求（离线 CI 还会拖到超时）。测试集里统一关掉。
const childEnv = {
  ...process.env,
  TMPDIR: tmpRoot, TMP: tmpRoot, TEMP: tmpRoot,
  HOME: testHome, USERPROFILE: testHome,
  QQ_AGENT_SKIP_ACP_AUTO_PRUNE: '1',
  QQ_AGENT_SKIP_INDEX_WARM: '1', QQ_AGENT_SKIP_NETWORK_PROBES: '1'
};
let current = null;
let aborted = null;

function run(cmd, args) {
  return new Promise((resolve) => {
    current = spawn(cmd, args, { cwd: repoRoot, env: childEnv, stdio: 'inherit' });
    current.on('close', (code, signal) => {
      current = null;
      resolve({ code, signal });
    });
  });
}

// 收到信号先把信号转给正在跑的子进程，主循环退出后统一清理。
function onSignal(sig) {
  aborted = aborted || sig;
  if (current) current.kill(sig);
}
process.on('SIGINT', () => onSignal('SIGINT'));
process.on('SIGTERM', () => onSignal('SIGTERM'));

let exitCode = 0;
for (const [cmd, args] of commands) {
  if (aborted) break;
  const { code, signal } = await run(cmd, args);
  if (signal) {
    aborted = signal;
    break;
  }
  if (code !== 0) {
    exitCode = code ?? 1;
    break;
  }
}

// 信号中断时给刚被杀掉的子进程/孙进程一点退出时间再清，否则它们手里的文件句柄会让 rm 失败。
if (aborted) await new Promise((resolve) => setTimeout(resolve, 1000));
cleanup();
if (aborted) process.exit(aborted === 'SIGINT' ? 130 : 143);
// 不用 process.exit：最后一个子进程的 stdio 句柄可能还在异步关闭，
// Windows 上强制退出会撞 libuv 断言（`UV_HANDLE_CLOSING`，表现为用例全过但退出码 127）。
// 设置 exitCode 让事件循环自然结束即可。
process.exitCode = exitCode;
