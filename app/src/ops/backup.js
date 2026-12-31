import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { backupKeyFile, loadBackupKey } from '../core/backup-key.js';
import { runTarCreate } from '../core/backup-tar.js';
import { runRestore, restoreFailure } from './restore.js';
import { queuedKey, reject } from './restore-files.js';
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
    const from = optValue(args, '--from') ?? listBackupFiles(cfg.backupDir)[0]?.file;
    return runRestore(args, cfg, from, true);
  }
  const queued = hasFlag(args, '--queued');
  if (!queued) return createBackup(args, cfg, { keyFile, noEncrypt, dryRun, keep, includeStackCreds });
  try {
    if (noEncrypt || dryRun || includeStackCreds
      || !hasFlag(args, '--queued-confirm-v1') || hasFlag(args, '--confirm')) reject('key');
    const ticket = queuedKey(keyFile, optValue(args, '--key-identity'), true);
    const code = await createBackup(args, cfg, { keyFile, noEncrypt, dryRun, keep, includeStackCreds, ticket });
    say(JSON.stringify(code === 0 ? { ok: true } : { ok: false, code: 'restore' }));
    return code;
  } catch (error) { return restoreFailure(error, true, 'restore'); }
}

async function createBackup(args, cfg, options) {
  const { keyFile, noEncrypt, dryRun, keep, includeStackCreds, ticket } = options;
  const output = ticket ? () => {} : null;
  const info = output || noteLine;
  const passed = output || okLine;
  const failed = output || ngLine;
  const skipped = output || skipLine;
  const print = output || say;
  const keyPath = backupKeyFile(keyFile);
  if (dryRun) {
    print('备份预演（不会停服务、不会写文件）:');
    info(`数据目录: ${cfg.dataDir}`);
    info(`备份目录: ${cfg.backupDir}`);
    info(`服务名: ${cfg.service}（先 stop、打包后 start）`);
    info(`保留份数: ${keep}`);
    info(`含部署凭据: ${includeStackCreds ? '是（.env / .deployment.json / deployment-access.txt → stack-credentials/）' : '否'}`);
    info(`加密: ${noEncrypt ? '关闭（--no-encrypt，不建议）' : 'AES-256-GCM'}`);
    if (!noEncrypt) {
      info(`密钥: ${String(process.env.QQ_AGENT_BACKUP_KEY || '').trim() ? '来自 QQ_AGENT_BACKUP_KEY' : keyPath}`);
    }
    return 0;
  }
  if (!ticket && !hasFlag(args, '--confirm')) {
    failed('备份会停服务并清理旧备份：请加 --confirm 执行（或 --dry-run 预演）');
    return 1;
  }
  if (!exists(cfg.dataDir)) {
    failed(`数据目录不存在: ${cfg.dataDir}`);
    return 1;
  }
  let backupLock;
  try {
    backupLock = acquireMaintenanceLock(cfg.dataDir, { kind: 'backup' });
  } catch (error) {
    failed(`无法开始备份：${error?.message || error}`);
    return 1;
  }
  // 信号守卫只阻止“立刻退出”，让下面的 finally 有机会把服务拉起来；备份本身会跑完。
  const backupGuard = createSignalGuard({ log: info });
  try {
  const tarProbe = run('tar', ['--version']);
  if (tarProbe.missing) {
    failed('本机缺少 tar 命令，无法备份');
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
  if (!du.missing && du.ok) info(`源大小: ${du.stdout.trim().split(/\s+/)[0]}`);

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
        info(`部署凭据复制失败（${item.name}）：${error?.message || error}`);
      }
    }
    if (copied) credsExtra = { dir: credsTemp, name: 'stack-credentials' };
    else info('没有找到可打包的部署凭据（.env / .deployment.json / deployment-access.txt）');
  }

  let serviceManaged = false;
  let serviceWasActive = false;
  let restartFailed = false;
  let tarOk = false;
  try {
    serviceManaged = serviceLoaded(cfg.service);
    if (!serviceManaged) {
      skipped(`服务 ${cfg.service} 不存在或不可用：跳过停服务（直接打包）`);
    } else {
      // 原本停着的服务，备份完不能被顺手拉起来；原本在跑的才恢复。
      const activeProbe = systemctlUser(['is-active', cfg.service]);
      serviceWasActive = String(activeProbe.stdout || '').trim() === 'active';
      const stop = systemctlUser(['stop', cfg.service], { timeout: 60000 });
      if (!stop.ok) {
        // 备份要打的是"停服后的一致性快照"：停不下来就宁可不打，也不生成可能损坏的归档。
        failed(`停止服务失败（返回码 ${stop.code}），已中止备份；请手动停止 ${cfg.service} 后重试`);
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
      failed(`数据目录仍被实例占用（${who}），已中止备份；请先停止该实例`);
      return 1;
    }
    // 先以 0600 预创建明文包：tar 覆盖已有文件时保留权限，中断也不会留下 umask 决定的 0644。
    try {
      fs.closeSync(fs.openSync(plainFile, 'w', 0o600));
      try { fs.chmodSync(plainFile, 0o600); } catch { /* Windows 忽略 */ }
    } catch (error) {
      failed(`无法创建临时备份文件：${error?.message || error}，本次备份作废`);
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
    if (!tarOk) failed(`tar 打包失败（返回码 ${tar.code}${tar.stderr ? `：${tar.stderr.trim().split('\n')[0]}` : ''}）`);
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
      info(`服务: ${state.stdout.trim() || text(state) || '未知'}`);
      if (!start.ok || !active) {
        restartFailed = true;
        failed(`服务重启失败（返回码 ${start.code}）：请手动检查 systemctl --user status ${cfg.service}`);
      }
    } else if (serviceManaged) {
      info(`服务 ${cfg.service} 备份前未运行，保持停止状态`);
    }
  }
  if (!tarOk) {
    try { fs.rmSync(plainFile, { force: true }); } catch { /* 忽略 */ }
    failed('tar 失败，本次备份作废（服务已恢复）');
    return 1;
  }
  // 备份一侧也要过恢复侧的两道闸门（条目类型 + 路径）：数据目录里若有符号链接/硬链接，
  // tar 只存链接本身；若条目名带 Windows 非法字符/尾随点空格，restore/drill 也会拒绝。
  // 宁可现在报“备份作废”，也不要留下一个看似成功、真出事时却恢复不了的 .enc。
  const archiveCheck = runTarVerboseList(plainFile);
  if (!archiveCheck.ok) {
    try { fs.rmSync(plainFile, { force: true }); } catch { /* 忽略 */ }
    failed(`备份归档读取失败（返回码 ${archiveCheck.code}）：本次备份作废`);
    return 1;
  }
  try {
    validateTarTypes(archiveCheck.stdout);
    const archiveNames = runTarList(plainFile);
    if (!archiveNames.ok) throw new Error(`归档路径读取失败（返回码 ${archiveNames.code}）`);
    validateTarEntries(archiveNames.stdout);
  } catch (error) {
    try { fs.rmSync(plainFile, { force: true }); } catch { /* 忽略 */ }
    failed(`${error?.message || error}；本次备份作废（请移除数据目录内的链接/设备文件或非法文件名后重试）`);
    return 1;
  }
  // 服务已经恢复，加密放在这里做：不占停机时间。
  if (!noEncrypt) {
    try {
      await encryptBackupFile(plainFile, outFile, ticket
        ? queuedKey(keyFile, ticket.stamp).key
        : loadBackupKey({ create: true, keyFile, note: info }));
      try { fs.rmSync(plainFile, { force: true }); } catch { /* 忽略 */ }
    } catch (error) {
      try { fs.rmSync(plainFile, { force: true }); } catch { /* 忽略 */ }
      try { fs.rmSync(outFile, { force: true }); } catch { /* 忽略 */ }
      failed(`加密失败：${error?.message || error}（本次备份作废）`);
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
  passed(`备份完成: ${size} MB ${outFile}`);
  if (!noEncrypt) info(`加密: AES-256-GCM；密钥 ${String(process.env.QQ_AGENT_BACKUP_KEY || '').trim() ? '来自环境变量' : keyFile || keyPath}`);
  for (const item of backups.slice(0, keep)) info(`  ${item.name}`);
  if (restartFailed) {
    failed('备份文件已生成，但服务未能恢复运行：本次命令按失败返回，请检查服务状态');
    return 1;
  }
  if (backupGuard.interrupted) {
    failed(`收到 ${backupGuard.signal}：本次备份已完整生成，按中断返回`);
    return 130;
  }
  return 0;
  } catch (error) {
    failed(`备份失败：${error?.message || error}`);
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


async function cmdRestore(args) {
  if (wantsHelp(args)) { say(HELP.restore); return 0; }
  const cfg = config({ data: optValue(args, '--data'), service: optValue(args, '--service') });
  return runRestore(args, cfg, optValue(args, '--from'));
}

export { cmdBackup, cmdRestore };
