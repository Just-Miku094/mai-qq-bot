import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { containerUpdateHint, isContainerRuntime } from '../core/runtime.js';
import { SNOWLUMA_BASELINE_IMAGE, createSnowlumaUpdater } from '../core/snowluma-update.js';
import { HELP } from './help.js';
import {
  IS_WINDOWS, badWarn, config, envStr, exists, hasFlag, infoWarn, ngLine, noteLine, numOpt, okLine, okWarn,
  optValue, readFileSafe, run, say, sleep, wantsHelp
} from './shared.js';

// ─────────────────────────── deploy 子命令（原 deploy_qq_agent.sh） ───────────────────────────

async function cmdDeploy(args) {
  if (wantsHelp(args)) { say(HELP.deploy); return 0; }
  if (isContainerRuntime()) { badWarn(containerUpdateHint()); return 1; }
  const cfg = config({ dir: optValue(args, '--root-dir', null) });
  const srcDir = path.resolve(optValue(args, '--dir', envStr('QQ_AGENT_SRC_DIR', path.join(os.homedir(), 'qq-agent-src'))));
  const image = envStr('SNOWLUMA_IMAGE', SNOWLUMA_BASELINE_IMAGE);
  // 与 install.sh 全栈默认一致（3000/3001）；旧的 3390/3391 会让既有全栈安装
  // 在 check-stack-update 处被判成“OneBot 端点不一致”。
  const obHttp = envStr('QQ_AGENT_ONEBOT_HTTP_PORT', '3000');
  const obWs = envStr('QQ_AGENT_ONEBOT_WS_PORT', '3001');
  const baseUrl = envStr('QQ_AGENT_MODEL_BASE_URL');
  const model = envStr('QQ_AGENT_MODEL');
  const dryRun = hasFlag(args, '--dry-run');

  let key = envStr('QQ_AGENT_MODEL_API_KEY');
  const keyFile = envStr('QQ_AGENT_MODEL_KEY_FILE');
  if (!key && keyFile) {
    key = readFileSafe(keyFile).replace(/[\r\n]+/g, '');
    if (!key) noteLine(`（提示）读取 API Key 文件失败或为空: ${keyFile}`);
  }
  // 缺凭据只在"真的要部署"时才算失败：--dry-run 仍应能看清计划（否则在没有凭据的机器上预演都跑不了）。
  const missing = [];
  if (!key) missing.push('QQ_AGENT_MODEL_API_KEY（或 QQ_AGENT_MODEL_KEY_FILE）');
  if (!baseUrl || !model) missing.push('QQ_AGENT_MODEL_BASE_URL / QQ_AGENT_MODEL');
  const deployScript = path.join(srcDir, 'deploy-all.sh');
  const scriptArgs = ['deploy-all.sh', '-y', '--root-dir', cfg.rootDir, '--onebot-http-port', obHttp, '--onebot-ws-port', obWs, '--image', image];

  const plan = () => {
    noteLine(`源码目录: ${srcDir}`);
    noteLine(`部署根目录: ${cfg.rootDir}`);
    noteLine(`协议端镜像: ${image}`);
    noteLine(`OneBot 端口: HTTP ${obHttp} / WS ${obWs}`);
    noteLine(`模型: ${model || '(未设置)'} @ ${baseUrl || '(未设置)'}`);
    noteLine(`模型凭据: ${key ? '有（未打印）' : '缺失'}`);
  };
  if (dryRun) {
    say('部署预演（不会执行任何命令）:');
    plan();
    say(`  将执行: cd ${srcDir} && bash ${scriptArgs.join(' ')}`);
    if (missing.length) noteLine(`（预演）真实部署前需要补: ${missing.join('、')}`);
    return 0;
  }
  if (missing.length) {
    ngLine(`缺少必要配置: ${missing.join('、')}`);
    return 1;
  }
  if (!hasFlag(args, '--confirm')) {
    say('部署会修改服务与数据目录：请加 --confirm 执行（或 --dry-run 预演）');
    plan();
    return 1;
  }
  if (!exists(deployScript)) {
    ngLine(`找不到部署脚本: ${deployScript}（用 --dir= 指定已 clone 的源码目录）`);
    return 1;
  }
  plan();
  const id = run('id', ['-un']);
  if (!id.missing) {
    const groups = run('id', ['-nG']);
    noteLine(`当前用户: ${id.stdout.trim()}  分组含 docker: ${/\bdocker\b/.test(groups.stdout) ? 'yes' : 'no'}`);
  }
  const free = run('free', ['-m']);
  if (!free.missing && free.ok) {
    const mem = free.stdout.split('\n').find((line) => line.startsWith('Mem:'))?.trim().split(/\s+/) || [];
    noteLine(`可用内存: ${mem[6] ?? '-'} MB`);
  }
  const df = run('df', ['-h', '/']);
  if (!df.missing && df.ok) {
    const fields = (df.stdout.split('\n')[1] || '').trim().split(/\s+/);
    noteLine(`磁盘可用: ${fields[3] ?? '-'}`);
  }
  const bashProbe = run('bash', ['--version']);
  if (bashProbe.missing) {
    ngLine('本机缺少 bash（deploy-all.sh 需要 bash）');
    return 1;
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  // 模型 Key 不进子进程环境（/proc/<pid>/environ 能读到）：写一个 0600 临时文件，
  // 由 deploy-all.sh 按 QQ_AGENT_MODEL_KEY_FILE 读进去（它自己还会再转到 0600 文件给部署步骤）。
  let modelKeyDir = '';
  const childEnv = {
    ...process.env,
    XDG_RUNTIME_DIR: envStr('XDG_RUNTIME_DIR', `/run/user/${uid}`),
    LANG: envStr('LANG', 'C.UTF-8'),
    QQ_AGENT_MODEL_BASE_URL: baseUrl,
    QQ_AGENT_MODEL: model
  };
  delete childEnv.QQ_AGENT_MODEL_API_KEY;
  if (key) {
    modelKeyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-agent-model-key-'));
    const keyFile = path.join(modelKeyDir, 'model-key');
    fs.writeFileSync(keyFile, key, { mode: 0o600 });
    childEnv.QQ_AGENT_MODEL_KEY_FILE = keyFile;
  }
  say();
  const child = spawn('bash', scriptArgs, { cwd: srcDir, stdio: 'inherit', env: childEnv, windowsHide: true });
  const exitCode = await new Promise((resolve) => {
    child.on('error', (error) => {
      ngLine(`无法启动部署脚本: ${error && error.message ? error.message : error}`);
      resolve(1);
    });
    child.on('close', (code) => resolve(code ?? 1));
  });
  if (modelKeyDir) {
    try { fs.rmSync(modelKeyDir, { recursive: true, force: true }); } catch { /* 残留只是空目录+旧 key 文件，下次覆盖 */ }
  }
  return exitCode;
}

// ─────────────────────────── console 子命令（原 qq-console.bat） ───────────────────────────

function sshTarget() {
  const sshSpec = envStr('QQ_AGENT_SSH');
  let host = envStr('SSHHOST');
  let user = envStr('SSHUSER', 'ubuntu');
  // 允许 SSHHOST / QQ_AGENT_SSH 写成 user@host（旧 bat 的写法）。
  if (host && host.includes('@')) {
    const [specUser, specHost] = host.split('@');
    if (specUser) user = specUser;
    host = specHost;
  }
  if (!host && sshSpec) {
    if (sshSpec.includes('@')) {
      const [specUser, specHost] = sshSpec.split('@');
      user = specUser || user;
      host = specHost;
    } else host = sshSpec;
  }
  return {
    host,
    user,
    port: envStr('SSHPORT', '22'),
    consolePort: envStr('QQ_AGENT_CONSOLE_PORT', '3210'),
    webuiPort: envStr('QQ_AGENT_WEBUI_PORT', '5099'),
    vncPort: envStr('QQ_AGENT_VNC_PORT', '6081'),
    token: envStr('QQ_AGENT_CONSOLE_TOKEN')
  };
}

async function waitForUrl(url, timeoutSec, child) {
  const deadline = Date.now() + timeoutSec * 1000;
  while (Date.now() < deadline) {
    if (child && child.exitCode !== null) return { ready: false, exited: true };
    try {
      await fetch(url, { signal: AbortSignal.timeout(2000) });
      return { ready: true, exited: false };
    } catch {
      await sleep(1000);
    }
  }
  return { ready: false, exited: false };
}

function openBrowser(url) {
  const command = IS_WINDOWS ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  // cmd.exe 把 & | ^ < > " 当元字符，而 Node 只对含空格/制表符的参数加引号 —— URL 里
  // 带控制台令牌时，`/c start "" http://…?token=a&<命令>` 会被当命令分隔符执行本地命令
  // （2026-10-09 审查）。控制台自己轮换的令牌不含这些字符，但运维注入的令牌可能：
  // 拒绝并让用户手动复制，别赌。
  // 2026-10-09 复核补两个：`%VAR%` 在 cmd 里会展开，而展开结果里的元字符会被重新解析
  //（实测 `set X=^&calc` 再 `echo %X%` 真的会执行 calc），`!` 是延迟展开的同一类风险；
  // CR/LF/TAB 则直接断行。代价是含 `%` 的合法 URL（如已编码的 `%20`）也会被拒 —— 只影响
  // "自动打开"这一步（提示里让人手动复制，不阻断任何东西），所以宁可保守。
  if (IS_WINDOWS && /["&|^<>%!\r\n\t]/.test(String(url))) {
    noteLine('（地址里含有 cmd 不接受的字符，为安全起见未自动打开；请手动复制到浏览器）');
    return;
  }
  const openArgs = IS_WINDOWS ? ['/c', 'start', '', url] : [url];
  const result = run(command, openArgs, { timeout: 10000 });
  if (result.missing) noteLine(`（未找到打开浏览器的命令，请手动访问 ${url}）`);
}

/**
 * 现场读服务器上的 deployment-access.txt，打印"登进去要用"的凭据。
 *
 * 为什么在这里：只给 URL 不给密码，用户打开 SnowLuma WebUI 会卡在登录页 ——
 * 而那份文件是部署脚本写的（0600），密码只有它和 compose 的 .env 里有。
 * 读不到就静默跳过（不打扰正常流程），也不打印 OneBot/控制台令牌（控制台里能看/改）。
 */
function printRemoteCredentials(target) {
  const cmd = 'for f in /mnt/data/qq-agent/deployment-access.txt /data/qq-agent/deployment-access.txt; '
    + 'do if [ -f "$f" ]; then grep -E "^(SnowLuma password|noVNC password): " "$f"; break; fi; done';
  const res = run('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-p', target.port,
    `${target.user}@${target.host}`, cmd], { timeout: 15000 });
  const lines = String(res.stdout || '').split('\n').map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return;
  noteLine('（来自服务器上的 deployment-access.txt）');
  for (const line of lines) {
    noteLine(line.startsWith('SnowLuma') ? `  ${line}　← SnowLuma WebUI 登录用（账号固定 admin，只要密码）` : `  ${line}　← QQ 扫码/远程桌面用`);
  }
}

async function cmdConsole(args) {
  if (wantsHelp(args)) { say(HELP.console); return 0; }
  const target = sshTarget();
  if (!target.host) {
    ngLine('请设置 SSHHOST=user@host（或 QQ_AGENT_SSH=user@host）');
    return 1;
  }
  const consoleUrl = `http://127.0.0.1:${target.consolePort}/${target.token ? `?token=${encodeURIComponent(target.token)}` : ''}`;
  const sshArgs = [
    '-N',
    '-o', 'ServerAliveInterval=30',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'ConnectTimeout=15',
    '-o', 'ExitOnForwardFailure=yes',
    '-p', target.port,
    '-L', `${target.consolePort}:127.0.0.1:${target.consolePort}`,
    '-L', `${target.webuiPort}:127.0.0.1:${target.webuiPort}`,
    '-L', `${target.vncPort}:127.0.0.1:${target.vncPort}`,
    `${target.user}@${target.host}`
  ];
  if (hasFlag(args, '--print')) {
    say(`ssh ${sshArgs.join(' ')}`);
    noteLine(`QQ Agent 控制台 ....... http://127.0.0.1:${target.consolePort}`);
    noteLine(`SnowLuma WebUI ........ http://127.0.0.1:${target.webuiPort}`);
    noteLine(`QQ 远程桌面 / 扫码 .... http://127.0.0.1:${target.vncPort}`);
    printRemoteCredentials(target);
    noteLine(`控制台 URL（已带 token 时为免登录）: ${consoleUrl}`);
    return 0;
  }
  const sshProbe = run('ssh', ['-V'], { timeout: 8000 });
  if (sshProbe.missing) {
    ngLine('本机缺少 ssh 命令（Windows 10+ 可在“可选功能”里安装 OpenSSH 客户端）');
    return 1;
  }
  say('============================================================');
  say(`  QQ Agent 控制台（通过 SSH 隧道访问 ${target.user}@${target.host}）`);
  say('============================================================');
  say();
  say('正在建立 SSH 隧道（需已配置密钥登录）...');
  say(`  QQ Agent 控制台 ....... http://127.0.0.1:${target.consolePort}`);
  say(`  SnowLuma WebUI ........ http://127.0.0.1:${target.webuiPort}`);
  say(`  QQ 远程桌面 / 扫码 .... http://127.0.0.1:${target.vncPort}`);
  printRemoteCredentials(target);
  say();
  say('关闭本窗口 / Ctrl+C = 断开隧道；服务器上的机器人照常运行。');
  if (!target.token) say('（未设置 QQ_AGENT_CONSOLE_TOKEN，打开控制台后需手动登录）');
  say();
  const child = spawn('ssh', sshArgs, { stdio: 'inherit', windowsHide: true });
  let childError = '';
  child.on('error', (error) => { childError = error && error.message ? error.message : String(error); });
  const timeoutSec = Math.max(1, numOpt(args, '--timeout', 45));
  const ready = await waitForUrl(consoleUrl, timeoutSec, child);
  if (ready.exited || childError) {
    ngLine(`SSH 隧道已退出${childError ? `：${childError}` : ''}。可能原因：网络不通 / SSH 密钥失效 / 地址或端口不对。`);
    return 1;
  }
  if (!ready.ready) {
    ngLine(`${timeoutSec} 秒内没能连上控制台。可在另一个窗口手动试: ssh ${target.user}@${target.host}`);
    try { child.kill(); } catch { /* 忽略 */ }
    return 1;
  }
  okLine(`隧道就绪（控制台 ${consoleUrl}）`);
  if (hasFlag(args, '--open')) openBrowser(consoleUrl);
  say('隧道保持中；按 Ctrl+C 断开。');
  return await new Promise((resolve) => {
    const onSignal = () => {
      try { child.kill('SIGINT'); } catch { /* 忽略 */ }
      resolve(0);
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    child.on('close', (code) => resolve(typeof code === 'number' ? code : 0));
  });
}

// ───────────────────────── 协议端（SnowLuma）版本与更新子命令 ─────────────────────────
// 这两个命令是"控制台一键更新协议端"的同一实现（控制台走 core/snowluma-update.js 的
// SnowlumaUpdater，命令行走这里），运维排查时可以直接在服务器上跑。
function makeSnowlumaUpdater(args) {
  const cfg = config({ dir: optValue(args, '--root-dir', null) });
  return {
    cfg,
    updater: createSnowlumaUpdater({
      composeDir: cfg.snowlumaDir,
      container: cfg.snowlumaContainer,
      webuiPort: Number(cfg.webuiPort) || 5099,
      log: (line) => infoWarn(line)
    })
  };
}

async function cmdSnowlumaVersion(args) {
  if (wantsHelp(args)) { say(HELP['snowluma-version']); return 0; }
  const { updater } = makeSnowlumaUpdater(args);
  const st = await updater.status();
  if (!st.installed) {
    badWarn(`没找到协议端 compose 项目：${st.composeDir}/.env 不存在（这台机器可能没装协议端）`);
    return 1;
  }
  say(`协议端 compose 目录: ${st.composeDir}`);
  say(`容器: ${st.container}（${st.running ? '运行中' : `状态 ${st.runningState || '未知'}`}）`);
  say(`当前镜像: ${st.currentImage || '(未知)'}${st.currentVersion ? `（版本 ${st.currentVersion}）` : ''}`);
  say(`目标镜像: ${st.targetImage || '(未知)'}${st.targetVersion ? `（版本 ${st.targetVersion}）` : ''}`);
  if (st.outdated) {
    badWarn(`协议端落后于项目基线 ${st.targetVersion}：控制台「设置 → OneBot」页可一键更新（或跑 snowluma-update）`);
  } else if (st.belowRecommended) {
    badWarn(`协议端低于推荐版本 ${st.minRecommended}（贴纸会显示成图片）—— 建议升级`);
  } else {
    okWarn('协议端版本不落后');
  }
  return 0;
}

async function cmdSnowlumaUpdate(args) {
  if (wantsHelp(args)) { say(HELP['snowluma-update']); return 0; }
  // 容器里没有宿主 docker 套接字，也没有协议端 compose 项目可改；更新只能换镜像。
  if (isContainerRuntime()) {
    badWarn(containerUpdateHint());
    return 1;
  }
  const { updater } = makeSnowlumaUpdater(args);
  const to = optValue(args, '--to', '');
  const dryRun = hasFlag(args, '--dry-run');
  const st = await updater.status();
  if (!st.installed) {
    badWarn(`没找到协议端 compose 项目：${st.composeDir}/.env 不存在`);
    return 1;
  }
  if (dryRun) {
    const plan = await updater.update({ to, dryRun: true });
    say(`[dry-run] ${plan.envChange}`);
    say(`[dry-run] 步骤: ${(plan.steps || []).map((s) => `${s.cmd} ${s.args.join(' ')}`).join(' → ')}`);
    say('（dry-run 不写 .env、不动容器）');
    return 0;
  }
  if (!st.outdated && !to) {
    okWarn(`协议端已经是最新（${st.currentVersion}），无需更新。`
      + `要重建容器请手工执行：docker compose --project-directory <协议端目录> up -d --force-recreate`);
    return 0;
  }
  infoWarn(`开始更新协议端：${st.currentVersion || st.currentImage} → ${to || st.targetVersion || st.targetImage}`);
  const res = await updater.update({ to });
  for (const line of res.log || []) say(`  · ${line}`);
  if (res.ok) {
    okWarn(`协议端已更新到 ${res.to}（等待就绪 ${Math.round((res.waitedMs || 0) / 1000)}s；备份 ${res.backupDir}）`);
    return 0;
  }
  badWarn(`更新失败：${res.error}${res.rolledBack ? '（已自动回滚到旧镜像）' : res.restored ? '（.env 已还原）' : ''}`);
  return 1;
}

export {
  cmdConsole, cmdDeploy, cmdSnowlumaUpdate, cmdSnowlumaVersion
};
