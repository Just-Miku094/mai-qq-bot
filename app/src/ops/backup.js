import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { backupKeyFile, loadBackupKey } from '../core/backup-key.js';
import { runTarCreate } from '../core/backup-tar.js';
import { verifyBackupDatabases } from '../core/backup-verify.js';
import { inspectInstanceLock } from '../core/instance-lock.js';
import { acquireMaintenanceLock, createSignalGuard } from '../core/maintenance.js';
import { HELP } from './help.js';
import {
  IS_WINDOWS, config, exists, formatStamp, hasFlag, intOpt, ngLine, noteLine, okLine, optValue, run, say,
  serviceLoaded, skipLine, sleep, systemctlUser, text, wantsHelp
} from './shared.js';

// ─────────────────────────── backup 子命令（原 backup-qq-agent-data.sh） ───────────────────────────
async function cmdBackup(args) {
  if (wantsHelp(args)) { say(HELP.backup); return 0; }
  const cfg = config({
    data: optValue(args, '--data', null),
    backupDir: optValue(args, '--backup-dir', null),
    service: optValue(args, '--service', null)
  });
  const keep = Math.max(1, intOpt(args, '--keep', cfg.keep));
  const dryRun = hasFlag(args, '--dry-run');
  const noEncrypt = hasFlag(args, '--no-encrypt');
  const includeStackCreds = hasFlag(args, '--include-stack-creds');
  const keyFile = optValue(args, '--key-file', '');
  if (hasFlag(args, '--drill')) {
    return runBackupDrill({ cfg, from: optValue(args, '--from', null), keyFile, noEncrypt });
  }
  const keyPath = backupKeyFile(keyFile);
  if (dryRun) {
    say('备份预演（不会停服务、不会写文件）:');
    noteLine(`数据目录: ${cfg.dataDir}`);
    noteLine(`备份目录: ${cfg.backupDir}`);
    noteLine(`服务名: ${cfg.service}（先 stop、打包后 start）`);
    noteLine(`保留份数: ${keep}`);
    noteLine(`含部署凭据: ${includeStackCreds ? '是（.env / .deployment.json / deployment-access.txt → stack-credentials/）' : '否'}`);
    noteLine(`加密: ${noEncrypt ? '关闭（--no-encrypt，不建议）' : 'AES-256-GCM'}`);
    if (!noEncrypt) {
      noteLine(`密钥: ${String(process.env.QQ_AGENT_BACKUP_KEY || '').trim() ? '来自 QQ_AGENT_BACKUP_KEY' : keyPath}`);
    }
    return 0;
  }
  if (!hasFlag(args, '--confirm')) {
    ngLine('备份会停服务并清理旧备份：请加 --confirm 执行（或 --dry-run 预演）');
    return 1;
  }
  if (!exists(cfg.dataDir)) {
    ngLine(`数据目录不存在: ${cfg.dataDir}`);
    return 1;
  }
  let backupLock;
  try {
    backupLock = acquireMaintenanceLock(cfg.dataDir, { kind: 'backup' });
  } catch (error) {
    ngLine(`无法开始备份：${error?.message || error}`);
    return 1;
  }
  // 信号守卫只阻止“立刻退出”，让下面的 finally 有机会把服务拉起来；备份本身会跑完。
  const backupGuard = createSignalGuard({ log: noteLine });
  try {
  const tarProbe = run('tar', ['--version']);
  if (tarProbe.missing) {
    ngLine('本机缺少 tar 命令，无法备份');
    return 1;
  }
  // 包里是 config.json（含密钥）/console-access.txt/messages.sqlite，权限必须收紧；
  // 默认再加密一层 —— 备份一旦离开主机，明文 tar.gz 就是一份完整凭据。
  fs.mkdirSync(cfg.backupDir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(cfg.backupDir, 0o700); } catch { /* Windows/不支持时忽略 */ }
  // 上一次加密备份如果被 SIGKILL/掉电打断，可能留下未加密的 .plain；
  // 只清超过 1 小时的，避免误删另一个正在跑的备份。
  try {
    const now = Date.now();
    for (const name of fs.readdirSync(cfg.backupDir)) {
      if (!/^\.qq-agent-data-.*\.tar\.gz\.plain$/.test(name)) continue;
      const file = path.join(cfg.backupDir, name);
      try {
        if (now - fs.statSync(file).mtimeMs >= 60 * 60 * 1000) fs.rmSync(file, { force: true });
      } catch { /* 单个残留不影响本次备份 */ }
    }
  } catch { /* 目录读不了交由后面的 tar 报错 */ }
  const stamp = formatStamp();
  // 同一秒启动两个备份时，秒级时间戳会撞同名文件；加随机后缀保证各自独立，
  // 交错写同一个 .enc 不会留下半个可用归档。
  const nonce = crypto.randomBytes(3).toString('hex');
  const outFile = path.join(cfg.backupDir, `qq-agent-data-${stamp}-${nonce}.tar.gz${noEncrypt ? '' : '.enc'}`);
  const plainFile = noEncrypt ? outFile : path.join(cfg.backupDir, `.qq-agent-data-${stamp}-${nonce}.tar.gz.plain`);
  const du = run('du', ['-sh', cfg.dataDir]);
  if (!du.missing && du.ok) noteLine(`源大小: ${du.stdout.trim().split(/\s+/)[0]}`);

  // --include-stack-creds：把部署机上的 .env / .deployment.json / deployment-access.txt
  // 复制到临时目录再打进归档顶层。默认不含，避免一份备份把整台机器的凭据都带走。
  let credsTemp = null;
  let credsExtra = null;
  if (includeStackCreds) {
    credsTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-stack-creds-'));
    const stackDir = path.join(credsTemp, 'stack-credentials');
    fs.mkdirSync(stackDir, { recursive: true, mode: 0o700 });
    const candidates = [
      // 按部署记录里的真实路径取，不能按源码 checkout 的父目录猜：标准全栈的 .env
      // 在 <root>/snowluma/.env，旧实现只看 <app>/.env 与 <root>/.env，实际什么都取不到；
      // 从源码目录跑时还可能把无关父项目的 .env 打进来。
      { src: path.join(cfg.appDir, '.env'), name: 'app.env' },
      { src: path.join(cfg.rootDir, '.env'), name: 'deployment.env' },
      { src: path.join(cfg.snowlumaDir, '.env'), name: 'snowluma.env' },
      { src: path.join(cfg.appDir, '.deployment.json'), name: 'deployment.json' },
      { src: path.join(cfg.rootDir, 'deployment-access.txt'), name: 'deployment-access.txt' }
    ];
    let copied = 0;
    for (const item of candidates) {
      if (!exists(item.src)) continue;
      try {
        const dest = path.join(stackDir, item.name);
        fs.copyFileSync(item.src, dest);
        try { fs.chmodSync(dest, 0o600); } catch { /* Windows 上忽略 */ }
        copied += 1;
      } catch (error) {
        noteLine(`部署凭据复制失败（${item.name}）：${error?.message || error}`);
      }
    }
    if (copied) credsExtra = { dir: credsTemp, name: 'stack-credentials' };
    else noteLine('没有找到可打包的部署凭据（.env / .deployment.json / deployment-access.txt）');
  }

  let serviceManaged = false;
  let serviceWasActive = false;
  let restartFailed = false;
  let tarOk = false;
  try {
    serviceManaged = serviceLoaded(cfg.service);
    if (!serviceManaged) {
      skipLine(`服务 ${cfg.service} 不存在或不可用：跳过停服务（直接打包）`);
    } else {
      // 原本停着的服务，备份完不能被顺手拉起来；原本在跑的才恢复。
      const activeProbe = systemctlUser(['is-active', cfg.service]);
      serviceWasActive = String(activeProbe.stdout || '').trim() === 'active';
      const stop = systemctlUser(['stop', cfg.service], { timeout: 60000 });
      if (!stop.ok) {
        // 备份要打的是"停服后的一致性快照"：停不下来就宁可不打，也不生成可能损坏的归档。
        ngLine(`停止服务失败（返回码 ${stop.code}），已中止备份；请手动停止 ${cfg.service} 后重试`);
        return 1;
      }
    }
    await sleep(2000);
    // 停服后仍被锁住 = 还有别的进程在写这个数据目录（自定义 service 名/容器/WSL 等）。
    // 此时打出来的是跨时刻的 SQLite 副本，宁可中止也不生成不可信的归档。
    const lock = inspectInstanceLock(cfg.dataDir);
    if (['live', 'foreign', 'transient'].includes(lock.state)) {
      const who = lock.holder
        ? `pid ${lock.holder.pid}${lock.holder.hostname ? ` @ ${lock.holder.hostname}` : ''}`
        : lock.state;
      ngLine(`数据目录仍被实例占用（${who}），已中止备份；请先停止该实例`);
      return 1;
    }
    // 先以 0600 预创建明文包：tar 覆盖已有文件时保留权限，中断也不会留下 umask 决定的 0644。
    try {
      fs.closeSync(fs.openSync(plainFile, 'w', 0o600));
      try { fs.chmodSync(plainFile, 0o600); } catch { /* Windows 忽略 */ }
    } catch (error) {
      ngLine(`无法创建临时备份文件：${error?.message || error}，本次备份作废`);
      return 1;
    }
    const tar = runTarCreate({
      outFile: plainFile,
      dataDir: cfg.dataDir,
      extra: credsExtra,
      run,
      isWindows: IS_WINDOWS
    });
    tarOk = tar.ok;
    if (!tarOk) ngLine(`tar 打包失败（返回码 ${tar.code}${tar.stderr ? `：${tar.stderr.trim().split('\n')[0]}` : ''}）`);
  } finally {
    if (credsTemp) {
      try { fs.rmSync(credsTemp, { recursive: true, force: true }); } catch { /* 忽略 */ }
    }
    // 只恢复原本在跑的服务；备份前就停着的保持停止，不能被一次备份顺手拉起。
    if (serviceManaged && serviceWasActive) {
      const start = systemctlUser(['start', cfg.service], { timeout: 60000 });
      await sleep(3000);
      const state = systemctlUser(['is-active', cfg.service]);
      const active = String(state.stdout || '').trim() === 'active';
      noteLine(`服务: ${state.stdout.trim() || text(state) || '未知'}`);
      if (!start.ok || !active) {
        restartFailed = true;
        ngLine(`服务重启失败（返回码 ${start.code}）：请手动检查 systemctl --user status ${cfg.service}`);
      }
    } else if (serviceManaged) {
      noteLine(`服务 ${cfg.service} 备份前未运行，保持停止状态`);
    }
  }
  if (!tarOk) {
    try { fs.rmSync(plainFile, { force: true }); } catch { /* 忽略 */ }
    ngLine('tar 失败，本次备份作废（服务已恢复）');
    return 1;
  }
  // 备份一侧也要过恢复侧的两道闸门（条目类型 + 路径）：数据目录里若有符号链接/硬链接，
  // tar 只存链接本身；若条目名带 Windows 非法字符/尾随点空格，restore/drill 也会拒绝。
  // 宁可现在报“备份作废”，也不要留下一个看似成功、真出事时却恢复不了的 .enc。
  const archiveCheck = runTarVerboseList(plainFile);
  if (!archiveCheck.ok) {
    try { fs.rmSync(plainFile, { force: true }); } catch { /* 忽略 */ }
    ngLine(`备份归档读取失败（返回码 ${archiveCheck.code}）：本次备份作废`);
    return 1;
  }
  try {
    validateTarTypes(archiveCheck.stdout);
    const archiveNames = runTarList(plainFile);
    if (!archiveNames.ok) throw new Error(`归档路径读取失败（返回码 ${archiveNames.code}）`);
    validateTarEntries(archiveNames.stdout);
  } catch (error) {
    try { fs.rmSync(plainFile, { force: true }); } catch { /* 忽略 */ }
    ngLine(`${error?.message || error}；本次备份作废（请移除数据目录内的链接/设备文件或非法文件名后重试）`);
    return 1;
  }
  // 服务已经恢复，加密放在这里做：不占停机时间。
  if (!noEncrypt) {
    try {
      await encryptBackupFile(plainFile, outFile, loadBackupKey({ create: true, keyFile, note: noteLine }));
      try { fs.rmSync(plainFile, { force: true }); } catch { /* 忽略 */ }
    } catch (error) {
      try { fs.rmSync(plainFile, { force: true }); } catch { /* 忽略 */ }
      try { fs.rmSync(outFile, { force: true }); } catch { /* 忽略 */ }
      ngLine(`加密失败：${error?.message || error}（本次备份作废）`);
      return 1;
    }
  }
  const backups = listBackupFiles(cfg.backupDir);
  for (const stale of backups.slice(keep)) {
    try { fs.rmSync(stale.file, { force: true }); } catch { /* 忽略 */ }
  }
  const size = (() => {
    try { return (fs.statSync(outFile).size / 1024 / 1024).toFixed(1); } catch { return '?'; }
  })();
  try { fs.chmodSync(outFile, 0o600); } catch { /* 权限设不上不影响备份本身 */ }
  okLine(`备份完成: ${size} MB ${outFile}`);
  if (!noEncrypt) noteLine(`加密: AES-256-GCM；密钥 ${String(process.env.QQ_AGENT_BACKUP_KEY || '').trim() ? '来自环境变量' : keyFile || keyPath}`);
  for (const item of backups.slice(0, keep)) noteLine(`  ${item.name}`);
  if (restartFailed) {
    ngLine('备份文件已生成，但服务未能恢复运行：本次命令按失败返回，请检查服务状态');
    return 1;
  }
  if (backupGuard.interrupted) {
    ngLine(`收到 ${backupGuard.signal}：本次备份已完整生成，按中断返回`);
    return 130;
  }
  return 0;
  } catch (error) {
    ngLine(`备份失败：${error?.message || error}`);
    return 1;
  } finally {
    backupGuard.dispose();
    backupLock.release();
  }
}

// ─────────────────────────── 备份加密 / 恢复 ───────────────────────────

const BACKUP_MAGIC = Buffer.from('QQAGENT1');

async function encryptBackupFile(inFile, outFile, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const writer = fs.createWriteStream(outFile, { mode: 0o600 });
  writer.write(BACKUP_MAGIC);
  writer.write(iv);
  await pipeline(fs.createReadStream(inFile), cipher, writer);
  fs.appendFileSync(outFile, cipher.getAuthTag(), { mode: 0o600 });
}

async function decryptBackupFile(inFile, outFile, key) {
  const size = fs.statSync(inFile).size;
  if (size < BACKUP_MAGIC.length + 12 + 16) throw new Error('备份文件太短，不是有效归档');
  const head = Buffer.alloc(BACKUP_MAGIC.length + 12);
  const tag = Buffer.alloc(16);
  const fd = fs.openSync(inFile, 'r');
  try {
    fs.readSync(fd, head, 0, head.length, 0);
    fs.readSync(fd, tag, 0, tag.length, size - 16);
  } finally {
    fs.closeSync(fd);
  }
  if (!head.subarray(0, BACKUP_MAGIC.length).equals(BACKUP_MAGIC)) {
    throw new Error('不是 QQ Agent 加密备份（文件头不符）');
  }
  const iv = head.subarray(BACKUP_MAGIC.length);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  await pipeline(
    fs.createReadStream(inFile, { start: head.length, end: size - 17 }),
    decipher,
    fs.createWriteStream(outFile, { mode: 0o600 })
  );
}

function listBackupFiles(dir) {
  try {
    return fs.readdirSync(dir)
      .filter((name) => /^qq-agent-data-.*\.tar\.gz(\.enc)?$/.test(name))
      .map((name) => {
        const file = path.join(dir, name);
        return { name, file, mtime: fs.statSync(file).mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime);
  } catch {
    return [];
  }
}

/** Windows 上先试 GNU tar 的 --force-local，遇到 bsdtar（不认这个选项）再退回不加。 */
function runTarWithFallback(args, options) {
  const attempts = IS_WINDOWS ? [['--force-local', ...args], [...args]] : [args];
  let last = { ok: false, code: null, stderr: '' };
  for (const attempt of attempts) {
    const result = run('tar', attempt, options);
    if (result.ok) return result;
    last = result;
  }
  return last;
}

function runTarList(file) {
  return runTarWithFallback(['-tzf', file], { timeout: 120000 });
}

/** 详细列表（首列是条目类型）：-tzf 只给名字，识别不了符号链接/硬链接/设备节点。 */
function runTarVerboseList(file) {
  return runTarWithFallback(['-tvzf', file], { timeout: 120000 });
}

function runTarExtract(file, destDir) {
  fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
  // GNU tar（Git for Windows）的 --force-local 管不到 -C 的盘符路径，会把它当成远端主机；
  // 改成先切到目标目录再解包，两种 tar 都能用（2026-11-13 全量测试实测）。
  const args = IS_WINDOWS ? ['-xzf', file] : ['-xzf', file, '-C', destDir];
  return runTarWithFallback(args, { timeout: 30 * 60 * 1000, cwd: IS_WINDOWS ? destDir : undefined });
}

function unsafeArchiveName(raw) {
  let name = String(raw || '').replace(/\\/g, '/');
  while (name.startsWith('./')) name = name.slice(2);
  name = name.replace(/\/+$/, '');
  if (!name || name === '.') return false;
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) return true;
  return name.split('/').some((segment) => {
    if (!segment || segment === '.' || segment === '..') return true;
    if (/[<>:"|?*\x00-\x1f]/.test(segment)) return true;
    // Windows 会剥掉段末尾的点和空格（restore 也在 Windows 上跑）
    if (segment.replace(/[. ]+$/g, '') !== segment) return true;
    return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(segment);
  });
}

function validateTarEntries(stdout) {
  const entries = String(stdout || '').split('\n').map((line) => line.trim()).filter(Boolean);
  const unsafe = entries.filter((entry) => unsafeArchiveName(entry));
  if (unsafe.length) throw new Error(`归档包含不安全路径：${unsafe.slice(0, 3).join('、')}`);
  return entries;
}

/** 拒绝符号链接/硬链接/设备/FIFO：恢复时 cpSync 会把链接原样带进数据目录。 */
function validateTarTypes(stdout) {
  const lines = String(stdout || '').split('\n').filter((line) => line.trim());
  const bad = lines.filter((line) => !['-', 'd'].includes(line[0]));
  if (bad.length) {
    throw new Error(`归档包含不允许的条目类型（只允许普通文件/目录）：${bad.slice(0, 3).join('、')}`);
  }
  return lines;
}

/** 归档里数据目录可能在顶层，也可能套了一层（`data/config.json`）。 */
function locateDataRoot(dir) {
  if (exists(path.join(dir, 'config.json'))) return dir;
  let children = [];
  try { children = fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()); } catch { return null; }
  for (const child of children) {
    if (child.name.startsWith('.')) continue;
    const candidate = path.join(dir, child.name);
    if (exists(path.join(candidate, 'config.json'))) return candidate;
  }
  return null;
}

/** 恢复演练：解密 -> 校验路径 -> 解到临时目录 -> SQLite integrity_check。不碰生产数据。 */
async function runBackupDrill({ cfg, from = null, keyFile = '', noEncrypt = false } = {}) {
  const source = from
    ? { name: path.basename(from), file: path.resolve(from) }
    : listBackupFiles(cfg.backupDir)[0];
  if (!source || !exists(source.file)) {
    ngLine(`没有可演练的备份文件（目录：${cfg.backupDir}）`);
    return 1;
  }
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-backup-drill-'));
  const tarFile = path.join(temp, 'restore.tar.gz');
  try {
    if (!noEncrypt && source.file.endsWith('.enc')) {
      await decryptBackupFile(source.file, tarFile, loadBackupKey({ keyFile }));
    } else {
      fs.copyFileSync(source.file, tarFile);
    }
    const listed = runTarList(tarFile);
    if (listed.missing) { ngLine('本机缺少 tar，无法演练'); return 1; }
    if (!listed.ok) { ngLine(`归档读取失败：${(listed.stderr || '').trim().split('\n')[0] || listed.code}`); return 1; }
    const verbose = runTarVerboseList(tarFile);
    if (!verbose.ok) { ngLine(`归档类型读取失败：${(verbose.stderr || '').trim().split('\n')[0] || verbose.code}`); return 1; }
    const entries = validateTarEntries(listed.stdout);
    validateTarTypes(verbose.stdout);
    const extractDir = path.join(temp, 'extract');
    const extracted = runTarExtract(tarFile, extractDir);
    if (!extracted.ok) { ngLine(`解包失败：${(extracted.stderr || '').trim().split('\n')[0] || extracted.code}`); return 1; }
    const dataRoot = locateDataRoot(extractDir);
    if (!dataRoot) { ngLine('归档里没有 config.json，不像 QQ Agent 数据目录'); return 1; }
    const verification = verifyBackupDatabases(dataRoot);
    if (!verification.ok) {
      ngLine(verification.message);
      return 1;
    }
    okLine(`演练通过: ${source.name}（${entries.length} 个条目，${verification.count} 个 SQLite）`);
    return 0;
  } catch (error) {
    ngLine(`演练失败：${error?.message || error}`);
    return 1;
  } finally {
    try { fs.rmSync(temp, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
}

async function cmdRestore(args) {
  if (wantsHelp(args)) { say(HELP.restore); return 0; }
  const from = String(optValue(args, '--from', '') || '').trim();
  if (!from) { ngLine('缺少 --from <备份文件>'); return 2; }
  if (!exists(from)) { ngLine(`备份文件不存在: ${from}`); return 2; }
  const cfg = config({
    data: optValue(args, '--data', null),
    service: optValue(args, '--service', null)
  });
  const keyFile = optValue(args, '--key-file', '');
  const noEncrypt = hasFlag(args, '--no-encrypt');
  const dryRun = hasFlag(args, '--dry-run');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-restore-'));
  const tarFile = path.join(temp, 'restore.tar.gz');
  let restoreLock = null;
  let restoreGuard = null;
  try {
    if (!noEncrypt && from.endsWith('.enc')) {
      await decryptBackupFile(from, tarFile, loadBackupKey({ keyFile }));
    } else {
      fs.copyFileSync(from, tarFile);
    }
    const listed = runTarList(tarFile);
    if (listed.missing) { ngLine('本机缺少 tar，无法恢复'); return 1; }
    if (!listed.ok) { ngLine(`归档读取失败：${(listed.stderr || '').trim().split('\n')[0] || listed.code}`); return 1; }
    const verbose = runTarVerboseList(tarFile);
    if (!verbose.ok) { ngLine(`归档类型读取失败：${(verbose.stderr || '').trim().split('\n')[0] || verbose.code}`); return 1; }
    const entries = validateTarEntries(listed.stdout);
    validateTarTypes(verbose.stdout);
    noteLine(`归档条目: ${entries.length}`);
    if (dryRun) {
      for (const entry of entries.slice(0, 20)) noteLine(`  ${entry}`);
      if (entries.length > 20) noteLine(`  … 还有 ${entries.length - 20} 条`);
      say('恢复预演（未停服务、未写数据目录）');
      return 0;
    }
    if (!hasFlag(args, '--confirm')) {
      ngLine('恢复会覆盖数据目录：请加 --confirm（或 --dry-run 预览）');
      return 1;
    }
    try {
      restoreLock = acquireMaintenanceLock(cfg.dataDir, { kind: 'restore' });
    } catch (error) {
      ngLine(`无法开始恢复：${error?.message || error}`);
      return 1;
    }
    restoreGuard = createSignalGuard({ log: noteLine });
    const extractDir = path.join(temp, 'extract');
    const extracted = runTarExtract(tarFile, extractDir);
    if (!extracted.ok) { ngLine(`解包失败：${(extracted.stderr || '').trim().split('\n')[0] || extracted.code}`); return 1; }
    const dataRoot = locateDataRoot(extractDir);
    if (!dataRoot) { ngLine('归档里没有 config.json，不像 QQ Agent 数据目录'); return 1; }
    // 解包期间收到信号：还没停服务，直接放弃最安全；停服后的信号交给内层 finally
    // 把服务拉起来，不在这里抛（否则会跳过服务恢复）。
    if (restoreGuard.interrupted) {
      ngLine(`收到 ${restoreGuard.signal}：已中止恢复（服务未停、数据未动）`);
      return 130;
    }

    const stamp = formatStamp();
    // 数据目录可能是软链：恢复要替换链接指向的真实目录，保留软链布局，
    // 否则 rename 会把链接本身挪走、cpSync 在原路径建一个真实目录，数据落到错误磁盘。
    let targetDir = cfg.dataDir;
    try { targetDir = fs.realpathSync(cfg.dataDir); } catch { /* 目录不存在/断链：按原路径处理 */ }
    const pre = `${targetDir}.pre-restore-${stamp}`;
    const serviceManaged = serviceLoaded(cfg.service);
    if (!serviceManaged) {
      skipLine(`服务 ${cfg.service} 不存在或不可用：跳过停服务（只恢复数据）`);
    } else {
      const stop = systemctlUser(['stop', cfg.service], { timeout: 60000 });
      if (!stop.ok) {
        ngLine(`停止服务失败（返回码 ${stop.code}），已中止恢复；请手动停止 ${cfg.service} 后重试`);
        systemctlUser(['start', cfg.service], { timeout: 60000 });
        return 1;
      }
    }
    await sleep(2000);
    // 停服后仍被锁住 = 还有进程在写这个数据目录（自定义 service 名/容器/WSL 等）。
    // 此时 rename+覆盖会让在线进程与磁盘分叉，必须拒绝。
    const lock = inspectInstanceLock(cfg.dataDir);
    if (['live', 'foreign', 'transient'].includes(lock.state)) {
      const who = lock.holder
        ? `pid ${lock.holder.pid}${lock.holder.hostname ? ` @ ${lock.holder.hostname}` : ''}`
        : lock.state;
      ngLine(`数据目录仍被实例占用（${who}）：${lock.file}`);
      ngLine('请先停止该实例；确认进程已退出后删除锁文件再重试');
      if (serviceManaged) systemctlUser(['start', cfg.service], { timeout: 60000 });
      return 1;
    }

    let committed = false;
    let rolledBackPrevious = false;
    let previousMoved = false;
    const hadPrevious = exists(targetDir);
    try {
      if (hadPrevious) { fs.renameSync(targetDir, pre); previousMoved = true; }
      fs.mkdirSync(path.dirname(targetDir), { recursive: true });
      fs.cpSync(dataRoot, targetDir, { recursive: true, force: true });
      // 旧归档可能带着源主机的锁/中断标记（pid/hostname 都不属于本机）：恢复后必须清掉。
      for (const runtimeFile of ['.server.lock', '.auto-update.lock', '.auto-update.lock.takeover',
        '.deploy.lock', '.deploy.lock.takeover', '.deploy-in-progress', '.maintenance.lock']) {
        try { fs.rmSync(path.join(targetDir, runtimeFile), { recursive: true, force: true }); } catch { /* 忽略 */ }
      }
      try { fs.chmodSync(targetDir, 0o700); } catch { /* 忽略 */ }
      committed = true;
    } catch (error) {
      ngLine(`恢复失败：${error?.message || error}`);
      // cpSync 在创建目标目录之后失败会留下半套数据；旧逻辑只在"目标不存在"时才回滚，
      // 结果服务会带着部分恢复的目录启动（2026-10-31 盲审 P1）。这里先挪走半成品再换回旧数据。
      try {
        if (previousMoved && exists(targetDir)) {
          if (hadPrevious) {
            const partial = `${targetDir}.restore-partial-${stamp}`;
            fs.renameSync(targetDir, partial);
            ngLine(`部分恢复的数据留在 ${partial}`);
          } else {
            fs.rmSync(targetDir, { recursive: true, force: true });
          }
        }
        if (previousMoved && hadPrevious && exists(pre)) {
          fs.renameSync(pre, targetDir);
          rolledBackPrevious = true;
        } else if (!previousMoved && hadPrevious && exists(targetDir)) {
          // 改名就没成功：旧目录还是完整的，可以直接启动。
          rolledBackPrevious = true;
        }
      } catch (rollbackError) {
        ngLine(`回滚失败，恢复前的数据仍在 ${pre}：${rollbackError?.message || rollbackError}`);
      }
      return 1;
    } finally {
      const canStart = committed || rolledBackPrevious;
      if (serviceManaged && !canStart) {
        ngLine('恢复未完成且旧数据未能自动换回：服务保持停止，请人工检查后再启动');
      } else if (serviceManaged) {
        const start = systemctlUser(['start', cfg.service], { timeout: 60000 });
        await sleep(3000);
        const state = systemctlUser(['is-active', cfg.service]);
        const active = String(state.stdout || '').trim() === 'active';
        noteLine(`服务: ${state.stdout.trim() || text(state) || '未知'}`);
        // Type=simple 的 start 返回 0 不代表进程没在几秒内崩掉：必须看 is-active。
        if (committed && (!start.ok || !active)) {
          ngLine('恢复后服务起不来：正在回滚到恢复前的数据');
          systemctlUser(['stop', cfg.service], { timeout: 60000 });
          // 首次恢复到不存在的目录时没有 pre 快照：绝不能把唯一一份已恢复数据改名挪走，
          // 否则服务会对着空目录启动。保留数据、保持停止，让管理员检查后手动启动。
          if (!hadPrevious || !exists(pre)) {
            ngLine('没有恢复前快照：保留已恢复的数据，服务保持停止；请检查日志后手动启动');
            return 1;
          }
          try {
            const failed = `${targetDir}.restore-failed-${stamp}`;
            if (exists(targetDir)) fs.renameSync(targetDir, failed);
            fs.renameSync(pre, targetDir);
            systemctlUser(['start', cfg.service], { timeout: 60000 });
            ngLine(`已回滚；恢复失败的数据留在 ${failed}`);
          } catch (rollbackError) {
            ngLine(`回滚失败：${rollbackError?.message || rollbackError}`);
          }
          return 1;
        }
      }
    }
    okLine(`恢复完成: ${cfg.dataDir}`);
    if (exists(pre)) noteLine(`恢复前的数据已留档: ${pre}`);
    if (restoreGuard?.interrupted) {
      ngLine(`收到 ${restoreGuard.signal}：恢复已完成，按中断返回`);
      return 130;
    }
    return 0;
  } catch (error) {
    ngLine(`恢复失败：${error?.message || error}`);
    return 1;
  } finally {
    restoreGuard?.dispose();
    restoreLock?.release();
    try { fs.rmSync(temp, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
}

export {
  cmdBackup, cmdRestore
};
