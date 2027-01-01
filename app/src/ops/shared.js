import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../core/sqlite.js';

const REPO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const IS_WINDOWS = process.platform === 'win32';
const IS_LINUX = process.platform === 'linux';

// ───────────────────────────────── 基础工具 ─────────────────────────────────

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

function envStr(name, fallback = '') {
  const value = process.env[name];
  return value === undefined || value === '' ? fallback : value;
}

function intEnv(name, fallback) {
  const value = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(value) ? value : fallback;
}

function currentUser() {
  try {
    return os.userInfo().username;
  } catch {
    return envStr('USER', 'unknown');
  }
}

function readFileSafe(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function readFileNormalized(file) {
  return readFileSafe(file).replace(/\r\n/g, '\n');
}

function exists(target) {
  try {
    return fs.existsSync(target);
  } catch {
    return false;
  }
}

function formatStamp(date = new Date()) {
  const pad = (value, width = 2) => String(value).padStart(width, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function config(overrides = {}) {
  const rootDir = overrides.dir || envStr('QQ_AGENT_DIR', '/data/qq-agent');
  return {
    rootDir,
    appDir: overrides.app || envStr('QQ_AGENT_APP_DIR', path.join(rootDir, 'app')),
    dataDir: overrides.data || envStr('QQ_AGENT_DATA_DIR', path.join(rootDir, 'data')),
    backupDir: overrides.backupDir || envStr('QQ_AGENT_BACKUP_DIR', path.join(os.homedir(), 'qq-agent', 'backups')),
    service: overrides.service || envStr('QQ_AGENT_SERVICE', 'qq-agent-linux.service'),
    updateTimer: envStr('QQ_AGENT_UPDATE_TIMER', 'qq-agent-linux-update.timer'),
    guardTimer: envStr('QQ_AGENT_GUARD_TIMER', 'process-guard.timer'),
    consolePort: envStr('QQ_AGENT_CONSOLE_PORT', '3210'),
    onebotPort: envStr('QQ_AGENT_ONEBOT_HTTP_PORT', '3390'),
    webuiPort: envStr('QQ_AGENT_WEBUI_PORT', '5099'),
    vncPort: envStr('QQ_AGENT_VNC_PORT', '6081'),
    user: envStr('QQ_AGENT_USER', currentUser()),
    guardUser: envStr('QQ_AGENT_GUARD_USER', envStr('QQ_AGENT_USER', currentUser())),
    keep: intEnv('QQ_AGENT_KEEP', 4),
    snowlumaContainer: envStr('QQ_AGENT_SNOWLUMA_CONTAINER', 'qq-agent-snowluma'),
    // 协议端 compose 项目（.env + docker-compose.yml 所在地）：一键更新与版本检查都读这里
    snowlumaDir: envStr('QQ_AGENT_SNOWLUMA_DIR', path.join(rootDir, 'snowluma')),
    node: envStr('QQ_AGENT_NODE', ''),
    log: envStr('QQ_AGENT_LOG', path.join(os.homedir(), 'qq-agent-undefined-calls.log'))
  };
}

// ───────────────────────────────── 输出 ─────────────────────────────────

const say = (line = '') => { process.stdout.write(`${line}\n`); };

function section(title) {
  say();
  say(`===== ${title} =====`);
}

const auditCounts = { ng: 0, warn: 0 };

const okLine = (msg) => say(`  OK  ${msg}`);
const ngLine = (msg) => { say(`  NG  ${msg}`); auditCounts.ng += 1; };
const noteLine = (msg) => say(`  ${msg}`);
const skipLine = (msg) => say(`  （跳过：${msg}）`);
const okWarn = (msg) => say(`  [正常] ${msg}`);
const badWarn = (msg) => { say(`  [注意] ${msg}`); auditCounts.warn += 1; };
const infoWarn = (msg) => say(`  [信息] ${msg}`);

// ───────────────────────────────── 命令执行 ─────────────────────────────────

function run(cmd, args = [], options = {}) {
  const { timeout = 20000, cwd, env, input } = options;
  try {
    const result = spawnSync(cmd, args, {
      encoding: 'utf8',
      timeout: timeout > 0 ? timeout : undefined,
      input,
      maxBuffer: 64 * 1024 * 1024,
      cwd,
      env: env ? { ...process.env, ...env } : process.env,
      windowsHide: true
    });
    if (result.error) {
      return {
        ok: false,
        missing: result.error.code === 'ENOENT',
        code: null,
        stdout: result.stdout || '',
        stderr: result.stderr || ''
      };
    }
    return {
      ok: result.status === 0,
      missing: false,
      code: result.status,
      stdout: result.stdout || '',
      stderr: result.stderr || ''
    };
  } catch (error) {
    return { ok: false, missing: false, code: null, stdout: '', stderr: String(error && error.message ? error.message : error) };
  }
}

function runSh(line, options = {}) {
  if (IS_WINDOWS) return run('bash', ['-c', line], options);
  return run('/bin/sh', ['-c', line], options);
}

function text(result) {
  return `${result.stdout || ''}${result.stderr || ''}`.trim();
}

function systemctlUser(args, options = {}) {
  return run('systemctl', ['--user', ...args], options);
}

/**
 * 这个 unit 是否真的存在。测试/非 systemd 环境里 systemctl 命令可能装了就绪，
 * 但服务名是假的；此时不能把"起不来"当成恢复失败 —— 那会把一个只恢复数据的演练判红。
 */
function serviceLoaded(name) {
  const unit = String(name || '').trim();
  if (!unit) return false;
  const result = systemctlUser(['show', unit, '-p', 'LoadState', '--value'], { timeout: 5000 });
  if (result.missing) return false;
  return String(result.stdout || '').trim() === 'loaded';
}

// ───────────────────────────────── 参数解析 ─────────────────────────────────

const hasFlag = (args, name) => args.includes(name);
const wantsHelp = (args) => args.includes('--help') || args.includes('-h');

function optValue(args, name, fallback = null) {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === name) return i + 1 < args.length ? args[i + 1] : fallback;
    if (arg.startsWith(`${name}=`)) return arg.slice(name.length + 1);
  }
  return fallback;
}

function numOpt(args, name, fallback) {
  const value = Number.parseFloat(optValue(args, name, ''));
  return Number.isFinite(value) ? value : fallback;
}

function intOpt(args, name, fallback) {
  const value = Number.parseInt(optValue(args, name, ''), 10);
  return Number.isFinite(value) ? value : fallback;
}

function positionalArgs(args) {
  return args.filter((arg) => !arg.startsWith('-'));
}

// ───────────────────────────────── 只读数据访问 ─────────────────────────────────

// 只把成功读取的源码交给调用方。目录枚举失败另计，不能用文件数对平来证明目录完整。
const SOURCE_EXTENSIONS = ['.js', '.mjs'];

// 独立按目录流核对名称，避免部分清单或同名重复仍凭文件计数通过。
function entriesMatch(dir, entries) {
  const names = new Set(entries.map((entry) => entry.name));
  if (names.size !== entries.length) return false;
  const handle = fs.opendirSync(dir);
  try {
    for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
      if (!names.delete(entry.name)) return false;
    }
    return names.size === 0;
  } finally {
    handle.closeSync();
  }
}

function readSourceFile(file, expected) {
  const before = fs.lstatSync(file, { bigint: true });
  if (!before.isFile() || path.relative(expected, fs.realpathSync(file))) return null;
  // 若普通文件在打开前变成链接或 FIFO，不跟读、不阻塞。打开后再核对文件类型和身份。
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) return null;
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function visitSourceFiles(dir, extensions, visit) {
  const root = path.resolve(dir);
  const paths = [];
  const readErrors = [];
  const skipped = [];
  const directoryErrors = [];
  const stack = [root];
  let canonicalRoot;
  let discovered = 0;
  let excluded = 0;
  const relative = (name) => path.relative(root, name).split(path.sep).join('/') || '.';
  while (stack.length) {
    const current = stack.pop();
    let entries;
    let expected;
    try {
      // 允许父目录有别名（例如 macOS 的 /tmp），拒绝根本身和根内的链接。
      canonicalRoot ??= path.join(fs.realpathSync(path.dirname(root)), path.basename(root));
      expected = path.join(canonicalRoot, path.relative(root, current));
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink() || path.relative(expected, fs.realpathSync(current))) {
        directoryErrors.push({ file: relative(current), code: 'SYMLINK' });
        continue;
      }
      entries = fs.readdirSync(current, { withFileTypes: true });
      if (path.relative(expected, fs.realpathSync(current)) || !entriesMatch(current, entries)) {
        directoryErrors.push({ file: relative(current), code: 'INVENTORY_MISMATCH' });
        continue;
      }
    } catch (error) {
      directoryErrors.push({ file: relative(current), code: error.code || 'READDIR' });
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      // 不探测链接指向的是文件还是子树，单列跳过，严格检查不能判绿。
      if (!entry.isSymbolicLink() && !extensions.includes(path.extname(entry.name))) {
        excluded++;
        continue;
      }
      discovered++;
      const file = relative(full);
      if (!entry.isFile()) {
        skipped.push({ file, code: entry.isSymbolicLink() ? 'SYMLINK' : 'NON_FILE' });
        continue;
      }
      let source;
      try {
        source = readSourceFile(full, path.join(expected, entry.name));
        if (source === null) {
          skipped.push({ file, code: 'REPLACED' });
          continue;
        }
      } catch (error) {
        readErrors.push({ file, code: error.code || 'READ' });
        continue;
      }
      visit(file, source.replace(/\r\n/g, '\n'));
      paths.push(file);
    }
  }
  const files = paths.length;
  const complete = files > 0 && !directoryErrors.length && !readErrors.length && !skipped.length
    && discovered === files && new Set(paths).size === files;
  return { root, extensions, discovered, files, paths: paths.sort(), excluded, readErrors, skipped, directoryErrors, complete };
}

function findRuntimeNode(appDir) {
  const runtimeDir = path.join(appDir, '.runtime');
  if (!exists(runtimeDir)) return '';
  let entries = [];
  try {
    entries = fs.readdirSync(runtimeDir);
  } catch {
    return '';
  }
  const candidates = entries.filter((name) => name.startsWith('node-')).sort().reverse();
  for (const name of candidates) {
    const bin = path.join(runtimeDir, name, 'bin', 'node');
    if (exists(bin)) return bin;
  }
  return '';
}

function openReadOnlyDb(file) {
  if (!exists(file)) return null;
  try {
    return openDatabase(file, { readOnly: true });
  } catch {
    return null;
  }
}

export {
  IS_LINUX, IS_WINDOWS, REPO_DIR, auditCounts, badWarn, config, currentUser, envStr, exists, SOURCE_EXTENSIONS, visitSourceFiles,
  findRuntimeNode, formatStamp, hasFlag, infoWarn, intEnv, intOpt, ngLine, noteLine, numOpt, okLine, okWarn,
  openReadOnlyDb, optValue, positionalArgs, readFileNormalized, readFileSafe, run, runSh, say, section,
  serviceLoaded, skipLine, sleep, systemctlUser, text, wantsHelp
};
