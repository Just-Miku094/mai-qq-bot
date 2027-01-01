import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { databaseCheckPassed, scanDatabaseHealth } from '../core/database-health.js';
import { readTextBounded } from '../core/http-body.js';
import { idList } from '../core/list.js';
import { listSessionFiles, readSessionFile } from '../core/session-files.js';
import { modelLabel, resolveModelPrice, setChannelPrices, setRemotePrices } from '../pricing/model-prices.js';
import { HELP } from './help.js';
import {
  REPO_DIR, auditCounts, badWarn, config, envStr, exists, SOURCE_EXTENSIONS, visitSourceFiles, findRuntimeNode, hasFlag,
  infoWarn, ngLine, noteLine, okLine, okWarn, openReadOnlyDb, optValue, positionalArgs, readFileNormalized,
  readFileSafe, run, runSh, say, section, skipLine, systemctlUser, text, wantsHelp
} from './shared.js';
import { KNOWN_IGNORE, scanDirectory } from './source-scan.js';

/**
 * 把磁盘上的价格表缓存注入查价层（只读，不发网络请求）。
 *   - data/price-feed-cache.json → 远程价格表（项目/社区公共参考价）
 *   - data/channel-prices.json   → 每渠道价目表（只注入 config 里还配着的渠道）
 * 与服务进程启动时的行为一致（src/pricing/price-feed.js / src/pricing/channel-prices.js 也是先吃缓存）。
 */
function injectCachedPriceTables(dataDir, priceCfg) {
  try {
    const cache = JSON.parse(fs.readFileSync(path.join(dataDir, 'price-feed-cache.json'), 'utf8'));
    if (cache?.prices && typeof cache.prices === 'object') {
      setRemotePrices(cache.prices, cache.aliases && typeof cache.aliases === 'object' ? cache.aliases : null);
    }
  } catch { /* 没有缓存就只用内置表 */ }
  try {
    const cache = JSON.parse(fs.readFileSync(path.join(dataDir, 'channel-prices.json'), 'utf8'));
    const feeds = cache?.feeds && typeof cache.feeds === 'object' ? cache.feeds : {};
    const wanted = new Set((Array.isArray(priceCfg?.api?.channelPriceFeeds) ? priceCfg.api.channelPriceFeeds : [])
      .map((f) => String(f?.vendor || '').trim())
      .filter(Boolean));
    for (const [vendor, feed] of Object.entries(feeds)) {
      if (!wanted.has(vendor)) continue;
      const prices = feed?.prices;
      setChannelPrices(vendor, prices && typeof prices === 'object' ? prices : null);
    }
  } catch { /* 同上 */ }
}

/**
 * 价格缺口（只读）：扫会话留档，找出"没有价格"的模型。
 * 与用量页同一条判价链（含账户口径、渠道价目表、远程价格表、"按当前模型估算"），
 * 所以这里剩下的就是真正没算进成本的调用。没有留档时返回 null。
 *
 * 远程表与渠道价目表用**磁盘缓存**注入（不发网络请求）：体检是只读的，
 * 而服务进程启动时也是先吃这两份缓存 —— 不在线拉才能既对齐口径又不打扰外部站点。
 */
function priceGapReport(cfg) {
  // 用配置文件的完整内容判价（ops 自己的 cfg 是扁平结构，缺 api.* 会让
  // 账户口径与按当前模型估算失效，报出的缺口就跟控制台对不上）
  let priceCfg = {};
  try { priceCfg = JSON.parse(fs.readFileSync(path.join(cfg.dataDir, 'config.json'), 'utf8')); } catch { priceCfg = {}; }
  injectCachedPriceTables(cfg.dataDir, priceCfg);
  const dir = path.join(cfg.dataDir, 'sessions');
  const byId = new Map();
  try {
    for (const entry of listSessionFiles(dir)) {
      const cur = byId.get(entry.id);
      if (!cur || (cur.compressed && !entry.compressed)) byId.set(entry.id, entry);
    }
  } catch {
    return null;   // 读不了就报"没有留档"，由调用方说无法判定（不中断体检）
  }
  if (!byId.size) return null;
  const counts = new Map();
  for (const entry of byId.values()) {
    const session = readSessionFile(entry.file);
    if (!session) continue;
    const vendor = String(session?.vendor || '').trim();
    for (const message of (session?.messages || [])) {
      const raw = message?.raw;
      if (!raw || typeof raw !== 'object') continue;
      const usage = raw.usage || {};
      const promptTokens = Number(usage.prompt_tokens) || 0;
      const completionTokens = Number(usage.completion_tokens) || 0;
      if (!promptTokens && !completionTokens) continue;
      const model = String(raw.model || session?.model || '').trim();
      const at = Number(raw.created) ? Number(raw.created) * 1000 : (Number(session?.startedAt) || 0);
      const price = resolveModelPrice(model, priceCfg, null, { vendor, at });
      if (price.unpriced !== true) continue;
      const key = modelLabel(vendor, model);
      const current = counts.get(key) || { key, calls: 0, tokens: 0 };
      current.calls += 1;
      current.tokens += promptTokens + completionTokens;
      counts.set(key, current);
    }
  }
  return [...counts.values()].sort((a, b) => b.calls - a.calls);
}

// ───────────────────────────── 主机体检（原 audit-host.sh） ─────────────────────────────

function auditFailedUnits() {
  const failed = run('systemctl', ['--failed', '--no-pager', '--no-legend']);
  if (failed.missing) return { missing: true, count: 0, first: [] };
  const rows = failed.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
  return { missing: false, count: rows.length, first: rows.slice(0, 5) };
}

function ssListenEntries() {
  const result = run('ss', ['-lntp']);
  if (result.missing || !result.ok) return null;
  const entries = [];
  for (const line of result.stdout.split('\n').slice(1)) {
    const fields = line.trim().split(/\s+/).filter(Boolean);
    if (fields.length < 5) continue;
    entries.push({
      local: fields[3],
      peer: fields[4],
      process: fields.slice(5).join(' ')
    });
  }
  return entries;
}

function auditHost(args) {
  auditCounts.ng = 0;
  auditCounts.warn = 0;
  const cfg = config({
    dir: optValue(args, '--dir', null),
    data: optValue(args, '--data', null)
  });

  say('════════ A. 系统基础 ════════');
  const kernel = run('uname', ['-r']);
  if (kernel.missing) skipLine('缺少 uname（非 Linux 环境）');
  else {
    const pretty = /PRETTY_NAME="?([^"\n]+)"?/.exec(readFileSafe('/etc/os-release'));
    infoWarn(`内核 ${kernel.stdout.trim()} ｜ ${pretty ? pretty[1] : '未知发行版'}`);
  }
  const boot = run('uptime', ['-s']);
  const uptime = run('uptime', ['-p']);
  if (boot.missing || uptime.missing) skipLine('缺少 uptime 命令');
  else infoWarn(`开机于 ${boot.stdout.trim() || '未知'}，已运行 ${uptime.stdout.trim().replace(/^up\s*/i, '') || '未知'}`);
  const timedatectl = run('timedatectl');
  if (timedatectl.missing) skipLine('缺少 timedatectl 命令');
  else {
    for (const line of timedatectl.stdout.split('\n')) {
      if (/Time zone|synchronized/i.test(line)) say(`  ${line.trim()}`);
    }
  }
  const rebootRequired = exists('/var/run/reboot-required');
  noteLine(`重启需求: ${rebootRequired ? '需要重启（有内核/安全更新生效前）' : '无'}`);

  say('════════ B. systemd 失败单元 ════════');
  const failed = auditFailedUnits();
  if (failed.missing) skipLine('缺少 systemctl（非 Linux/systemd 环境）');
  else {
    noteLine(`系统级失败单元: ${failed.count}${failed.first.length ? ` ${failed.first.join(' | ')}` : ''}`);
    if (failed.count === 0) okWarn('没有失败的系统服务');
    else badWarn(`${failed.count} 个系统服务处于失败状态`);
  }

  say('════════ C. 资源 ════════');
  const free = run('free', ['-m']);
  if (free.missing || !free.ok) skipLine('缺少 free 命令');
  else {
    for (const line of free.stdout.split('\n')) {
      const fields = line.trim().split(/\s+/);
      if (fields[0] === 'Mem:') noteLine(`内存 ${fields[2]}M/${fields[1]}M（可用 ${fields[6] ?? '-'}M）`);
      if (fields[0] === 'Swap:') noteLine(`交换 ${fields[2]}M/${fields[1]}M`);
    }
  }
  const uptimeFull = run('uptime');
  if (uptimeFull.missing) skipLine('缺少 uptime 命令');
  else noteLine(`负载 ${/load average[:：]?\s*(.*)$/.exec(uptimeFull.stdout.trim())?.[1] ?? uptimeFull.stdout.trim()}`);
  const ps = run('ps', ['-eo', 'rss,comm', '--sort=-rss']);
  if (ps.missing || !ps.ok) skipLine('缺少 ps 命令');
  else {
    for (const line of ps.stdout.split('\n').slice(1, 6)) {
      const fields = line.trim().split(/\s+/);
      const rss = Number.parseInt(fields[0], 10);
      if (Number.isFinite(rss) && rss > 0) noteLine(`内存Top: ${(fields.slice(1).join(' ') || '?').padEnd(22)} ${(rss / 1024).toFixed(1)}M`);
    }
  }

  say('════════ D. 磁盘卫生 ════════');
  const dfRoot = run('df', ['-h', '/']);
  if (dfRoot.missing || !dfRoot.ok) skipLine('缺少 df 命令');
  else {
    const fields = (dfRoot.stdout.split('\n')[1] || '').trim().split(/\s+/);
    if (fields.length >= 5) noteLine(`根盘 ${fields[1]} 已用 ${fields[2]} (${fields[4]}，剩 ${fields[3]})`);
  }
  const journalUsage = run('journalctl', ['--disk-usage']);
  if (journalUsage.missing) skipLine('缺少 journalctl 命令');
  else noteLine(`journald 日志占用: ${(/[0-9.]+[KMGT]?B?/.exec(`${journalUsage.stdout}${journalUsage.stderr}`)?.[0]) ?? '未知'}`);
  const duLog = runSh('du -sh /var/log 2>/dev/null | cut -f1');
  const duApt = runSh('du -sh /var/cache/apt 2>/dev/null | cut -f1');
  if (duLog.missing && duApt.missing) skipLine('缺少 du 命令');
  else noteLine(`/var/log 大小: ${duLog.stdout.trim() || '-'}  /var/cache/apt: ${duApt.stdout.trim() || '-'}`);
  const dockerDf = run('docker', ['system', 'df']);
  if (dockerDf.missing) skipLine('缺少 docker 命令');
  else if (!dockerDf.ok) noteLine('docker 不可用，忽略 docker 占用');
  else {
    noteLine('docker 总占用:');
    for (const line of dockerDf.stdout.split('\n').filter(Boolean)) say(`    ${line}`);
  }
  const kernels = runSh("dpkg -l 2>/dev/null | grep -c 'linux-image-[0-9]'");
  if (kernels.missing) skipLine('缺少 dpkg 命令');
  else noteLine(`已安装内核: ${kernels.stdout.trim() || '0'} 个`);
  const bigLogs = runSh('du -sh /var/log/* 2>/dev/null | sort -rh | head -3');
  if (bigLogs.missing) skipLine('缺少 du 命令');
  else noteLine(`/var/log 大头: ${bigLogs.stdout.trim().split('\n').filter(Boolean).join('  ') || '-'}`);

  say('════════ E. Docker 容器 ════════');
  const dockerPs = run('docker', ['ps', '-a', '--format', '{{.Names}}|{{.Status}}']);
  if (dockerPs.missing) skipLine('缺少 docker 命令');
  else if (!dockerPs.ok) noteLine('docker 不可用（守护进程未运行？）');
  else {
    const containers = dockerPs.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
    if (containers.length === 0) noteLine('没有容器');
    for (const line of containers) {
      const [name, status = ''] = line.split('|');
      if (/^Up/i.test(status)) okWarn(`${name} (${status})`);
      else badWarn(`${name} (${status})`);
    }
    for (const line of containers) {
      const name = line.split('|')[0];
      const inspect = run('docker', ['inspect', '-f', '{{.RestartCount}} {{.HostConfig.RestartPolicy.Name}}', name]);
      if (!inspect.ok) continue;
      const [count = '?', policy = '?'] = inspect.stdout.trim().split(/\s+/);
      noteLine(`  ${name}: 重启${count}次 / 策略${policy}`);
    }
  }

  say('════════ F. 监听端口（本机视角）════════');
  const listeners = ssListenEntries();
  if (listeners === null) skipLine('缺少 ss 命令（iproute2）');
  else {
    const rows = listeners
      .filter((entry) => !/127\.0\.0\.1|\[::1\]/.test(entry.local))
      .map((entry) => `  ${entry.local}  <-  ${entry.process}`.trimEnd());
    for (const row of [...new Set(rows)].slice(0, 20)) say(row);
    noteLine('（以上为对 0.0.0.0/[::] 监听的端口；仅 127.0.0.1 的已略）');
  }

  say('════════ G. SSH 与登录安全 ════════');
  const sshd = run('sshd', ['-T']);
  if (sshd.missing || !sshd.ok) skipLine('读 sshd 生效配置需要 root，本次略过');
  else {
    for (const line of sshd.stdout.split('\n')) {
      if (/^(passwordauthentication|permitrootlogin|port)\s/i.test(line.trim())) noteLine(line.trim());
    }
  }
  const authLog = readFileSafe('/var/log/auth.log');
  noteLine(`今天失败的 SSH 认证次数: ${authLog ? (authLog.match(/Failed password|Invalid user/g) || []).length : 'n/a'}`);
  const last = run('last', ['-n', '5', '-w']);
  if (last.missing) skipLine('缺少 last 命令');
  else for (const line of last.stdout.split('\n').slice(0, 6)) if (line.trim()) say(`  ${line.trim()}`);
  const loginUsers = readFileSafe('/etc/passwd')
    .split('\n')
    .map((line) => line.split(':'))
    .filter((fields) => fields.length > 6 && /(bash|sh)$/.test(fields[6]))
    .map((fields) => fields[0]);
  noteLine(`可登录的用户: ${loginUsers.join(' ') || '（读不到 /etc/passwd）'}`);
  const groups = run('groups', [cfg.user]);
  if (!groups.missing) noteLine(`${cfg.user} 的 sudo 组成员: ${groups.stdout.trim().replace(/^[^:]*:\s*/, '') || '未知'}`);
  const fail2ban = run('fail2ban-client', ['status']);
  if (fail2ban.missing) noteLine('fail2ban: 未安装');
  else noteLine(`fail2ban: ${fail2ban.stdout.split('\n').slice(0, 2).join(' / ').trim() || '已安装'}`);

  say('════════ H. 防火墙 ════════');
  const ufw = run('ufw', ['status']);
  if (ufw.missing) skipLine('缺少 ufw 命令');
  else noteLine(`ufw: ${(ufw.stdout.split('\n')[0] || text(ufw)).trim()}`);
  const iptables = run('iptables', ['-S']);
  if (iptables.missing) skipLine('缺少 iptables 命令');
  else for (const line of iptables.stdout.split('\n').slice(0, 5)) if (line.trim()) say(`  ${line.trim()}`);

  say('════════ I. 定时任务 ════════');
  const rootCron = run('crontab', ['-l', '-u', 'root']);
  if (rootCron.missing) skipLine('缺少 crontab 命令');
  else noteLine(`root crontab: ${rootCron.stdout.split('\n').filter((line) => /^[^#]/.test(line) && line.trim()).length} 条`);
  const userCron = run('crontab', ['-l']);
  if (!userCron.missing) noteLine(`${cfg.user} crontab: ${userCron.stdout.split('\n').filter((line) => /^[^#]/.test(line) && line.trim()).length} 条`);
  const timers = run('systemctl', ['list-timers', '--no-pager', '--no-legend']);
  if (timers.missing) skipLine('缺少 systemctl 命令');
  else {
    const names = timers.stdout.split('\n').map((line) => line.trim().split(/\s+/).pop()).filter(Boolean);
    noteLine(`系统 timer: ${names.join(' ')}`);
  }

  say('════════ J. 系统更新 ════════');
  const upgradable = runSh('apt list --upgradable 2>/dev/null | grep -c upgradable');
  if (upgradable.missing) skipLine('缺少 apt 命令');
  else noteLine(`可升级包: ${upgradable.stdout.trim() || '0'} 个（安全更新用 apt 注意评估）`);
  const unattended = run('systemctl', ['is-active', 'unattended-upgrades']);
  if (unattended.missing) skipLine('缺少 systemctl 命令');
  else noteLine(`unattended-upgrades: ${unattended.stdout.trim() || unattended.stderr.trim() || '未知'}`);

  say('════════ K. TLS 证书 ════════');
  const certbot = run('certbot', ['certificates']);
  if (certbot.missing) skipLine('缺少 certbot 命令');
  else for (const line of certbot.stdout.split('\n')) if (/Certificate Name|Expiry/i.test(line)) noteLine(line.trim());
  const liveDir = '/etc/letsencrypt/live';
  if (exists(liveDir)) {
    // 证书目录通常是 root-only：普通用户 stat 得到但读不了，必须吞掉 EACCES 而不是整段崩掉
    // （原 shell 版靠 glob 展开为空自然跳过，Node 的 readdirSync 会直接抛）。
    let certNames = [];
    try {
      certNames = fs.readdirSync(liveDir);
    } catch (error) {
      skipLine(`读取 ${liveDir} 失败（${error?.code || error?.message || error}），跳过证书到期检查`);
    }
    for (const name of certNames) {
      const fullchain = path.join(liveDir, name, 'fullchain.pem');
      if (!exists(fullchain)) continue;
      const expiry = run('openssl', ['x509', '-enddate', '-noout', '-in', fullchain]);
      if (expiry.missing) { skipLine('缺少 openssl 命令'); break; }
      noteLine(`${name}: 到期 ${expiry.stdout.trim().replace(/^notAfter=/, '') || '未知'}`);
    }
  } else skipLine('没有 /etc/letsencrypt/live 目录');

  say('════════ L. 备份状况 ════════');
  let bakCount = 0;
  if (exists(cfg.dataDir)) {
    try {
      bakCount = fs.readdirSync(cfg.dataDir).filter((name) => name.includes('.bak')).length;
    } catch { bakCount = 0; }
  }
  noteLine(`${cfg.dataDir} 下的 .bak* 现场备份: ${bakCount} 个（补丁过程的现场备份，不是定时备份）`);
  const cronBackup = runSh("grep -rE 'backup|rsync|tar' /etc/cron* /var/spool/cron 2>/dev/null | grep -cv '^#'");
  if (cronBackup.missing) skipLine('缺少 grep/cron 目录，无法统计定时备份');
  else noteLine(`有无定时备份任务: ${cronBackup.stdout.trim() || '0'} 条`);

  say();
  say('════════ 结论 ════════');
  say(`  需要注意的事项: ${auditCounts.warn} 项（见上面 [注意] 行）`);
  return 0;
}

// ─────────────────────────── 服务体检（原 audit-server.sh） ───────────────────────────

const AUDIT_MARKERS = [
  // `export` 前缀可省：这条从 CJS 时代留下，文件改成 ESM 后 `^function` 永远匹配不上，
  // 体检就会常驻一条假 NG（2026-10-01 在服务器上实测到）。锚点保留，仍只认定义那一行。
  ['normalizeMid 定义', 1, 'src/tools/message-target.js', '^(?:export )?function normalizeMid\\(value\\)'],
  ['normalizeMid 调用点（消息）', 2, 'src/tools/tool-messaging.js', 'replyToMessageId: normalizeMid\\('],
  ['normalizeMid 调用点（账号）', 1, 'src/tools/tool-account.js', 'replyToMessageId: normalizeMid\\('],
  ['store.findByMid 归一化', 1, 'src/core/store-history.js', 'normalizeMid\\(mid\\)'],
  ['贴纸同步防清空守卫', 1, 'src/onebot/stickers.js', 'if \\(!fetchedIds\\.size\\) return out'],
  ['主动间隔守卫', 1, 'src/core/proactive-runner.js', 'minGapMs'],
  ['主动判定落盘', 2, 'src/core/proactive-runner.js', 'writeProactiveAttempt\\(PROACTIVE_STATE_FILE, scope, nowTick\\)'],
  ['主动判定原子写', 1, 'src/core/proactive-state.js', 'renameSync\\(tmp, file\\)'],
  ['多窗口工具函数', 1, 'src/core/proactive-runner.js', 'function proactiveWindowState'],
  ['补话安排', 1, 'src/core/proactive-runner.js', 'maybeScheduleFollowUp\\(agent, chatKey'],
  ['重连补课', 2, 'src/console/ingress.js', 'catchUpMissedMessages|scheduleCatchUp'],
  ['空间互动失败退避', 2, 'src/features/qzone-interactions-policy.js', 'failStreak|backoff'],
  // 重试实现早就改成"按可确认未送达的错误判断"，不再用 isTransient 命名 ——
  // 标记要跟着指向现在的实现，否则每次体检都误报一项。
  ['发送网络级重试', 1, 'src/onebot/sender.js', '能证明请求没被对方收到|1.5 秒后重试一次'],
  ['QQ表情标签', 1, 'src/onebot/onebot.js', 'QQ表情'],
  ['看图先读情绪', 1, 'src/llm/prompt.js', '看图先读情绪'],
  ['表情编号≠stickerId 提醒', 1, 'src/llm/prompt.js', '别拿这个编号去 .*send_sticker'],
  ['发言唯一通道提示', 1, 'src/llm/prompt.js', '发言的唯一通道'],
  ['收尾自检段', 2, 'src/llm/prompt.js', '沉默就是零输出|每次结束前必读'],
  ['多气泡鼓励', 1, 'src/llm/prompt.js', '别把一轮压成一句点评'],
  ['一轮说完', 1, 'src/llm/prompt.js', '有想法就一轮里说完'],
  ['贴纸选图提示', 1, 'src/onebot/stickers.js', '选图很简单'],
  ['审核拦截重试', 1, 'src/llm/llm.js', 'trimForModerationRetry.*args[.]messages'],
  ['兜底模型接入', 1, 'src/llm/llm.js', 'fbResponse = await runCompletionWithRetries'],
  // 这条以前查 config.json（实例当前人设）：管理员改过人设就不含这句话，于是永远误报。
  // 改查随版本发布的内置卡，才对应"这个补丁在不在"的本意。
  ['人设·别当评委', 1, 'roles/xiaojingyu.md', '不要总结、不要升华'],
  ['闲聊带自己', 1, 'src/llm/prompt.js', '把自己的那半句补上'],
  ['表情清单动态段', 1, 'src/llm/prompt.js', 'function stickerPromptBlock']
];

function loadConfigJson(dataDir) {
  const file = path.join(dataDir, 'config.json');
  if (!exists(file)) return null;
  try {
    return JSON.parse(readFileSafe(file));
  } catch {
    return { __invalid: true };
  }
}


function configToken(cfgJson) {
  const envToken = envStr('QQ_AGENT_CONSOLE_TOKEN');
  if (envToken) return { token: envToken, from: 'env' };
  const fileToken = cfgJson && !cfgJson.__invalid ? String(cfgJson.server?.token || '').trim() : '';
  return fileToken ? { token: fileToken, from: 'config.json' } : { token: '', from: '' };
}

function onebotToken(cfgJson) {
  const envToken = envStr('QQ_AGENT_ONEBOT_TOKEN');
  if (envToken) return envToken;
  return String(cfgJson?.onebot?.accessToken || cfgJson?.onebot?.httpAccessToken || '').trim();
}

async function fetchJson(url, headers = {}, timeoutMs = 6000) {
  try {
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    // 有界读：探测目标是本机/局域网服务，2MB 上限只是兜"端点发疯"（2026-10-10 审查）
    const body = await readTextBounded(response, 2 * 1024 * 1024);
    let json = null;
    try { json = JSON.parse(body); } catch { json = null; }
    return { ok: response.ok, status: response.status, body, json };
  } catch (error) {
    return { ok: false, status: 0, body: '', json: null, error: error && error.message ? error.message : String(error) };
  }
}

function checkMarker(name, want, file, pattern) {
  if (!exists(file)) {
    ngLine(`${name}：文件缺失（${file}）`);
    return;
  }
  let regex;
  try {
    regex = new RegExp(pattern);
  } catch (error) {
    ngLine(`${name}：正则无效（${pattern}）`);
    return;
  }
  const count = readFileNormalized(file).split('\n').filter((line) => regex.test(line)).length;
  if (count >= want) okLine(`${name}（${count}）`);
  else ngLine(`${name} 期望≥${want} 实际 ${count}（${file}）`);
}

function reportCoverage(report) {
  const { root, extensions, discovered, files, excluded, readErrors, skipped, directoryErrors, complete } = report;
  noteLine(`扫描根 ${root} [${extensions.join(', ')}] ${complete ? '已完成' : '未完成'}`
    + ` 发现=${discovered} 成功读取=${files} 读取失败=${readErrors.length} 跳过=${skipped.length}`
    + ` 目录失败=${directoryErrors.length} 非目标扩展名=${excluded}`);
  for (const { file, code } of directoryErrors) {
    const reason = code === 'ENOENT' ? '目录不存在' : code === 'ENOTDIR' ? '路径非目录' : '目录枚举失败';
    noteLine(`${reason}: ${file} (${code})`);
  }
  for (const { file, code } of readErrors) noteLine(`读取失败: ${file} (${code})`);
  for (const { file, code } of skipped) noteLine(`跳过: ${file} (${code})`);
  if (!complete) ngLine(discovered === 0 && !directoryErrors.length ? '扫描未完成，无目标文件' : '扫描未完成，覆盖不足');
}

// 语法巡检限后端和 UI。通过 stdin 检查刚读到的 ESM 源码，不执行脚本，也不让子进程再次按路径打开。
function checkSourceSyntax(appDir, nodeBin) {
  const errors = [];
  const reports = ['src', 'ui'].map((name) => {
    return visitSourceFiles(path.join(appDir, name), SOURCE_EXTENSIONS, (file, source) => {
      const check = run(nodeBin, ['--check', '--input-type=module'], { timeout: 30000, input: source });
      if (!check.ok) errors.push(`${name}/${file}${check.stderr ? ` (${check.stderr.trim().split('\n')[0]})` : ''}`);
    });
  });
  return { reports, errors };
}

async function auditServer(args) {
  auditCounts.ng = 0;
  auditCounts.warn = 0;
  const cfg = config({
    dir: optValue(args, '--dir', null),
    app: optValue(args, '--app', null),
    data: optValue(args, '--data', null)
  });
  const overrideConf = envStr('QQ_AGENT_OVERRIDE_CONF', path.join(os.homedir(), '.config', 'systemd', 'user', `${cfg.service}.d`, 'override.conf'));
  const cfgJson = loadConfigJson(cfg.dataDir);
  const consoleInfo = configToken(cfgJson);
  const scanIgnore = new Set(KNOWN_IGNORE);

  section('1. 服务与定时器');
  const active = systemctlUser(['is-active', cfg.service]);
  if (active.missing) skipLine('缺少 systemctl（非 Linux/systemd 环境）');
  else {
    const enabled = systemctlUser(['is-enabled', cfg.service]);
    noteLine(`qq-agent 状态: ${active.stdout.trim() || '未知'} / 开机自启: ${text(enabled) || '未知'}`);
    const restarts = systemctlUser(['show', cfg.service, '-p', 'NRestarts', '--value']);
    const started = systemctlUser(['show', cfg.service, '-p', 'ActiveEnterTimestamp', '--value']);
    noteLine(`重启次数: ${restarts.stdout.trim() || '未知'}  启动时间: ${started.stdout.trim() || '未知'}`);
    noteLine(`更新定时器（应为 enabled，它负责定期检查更新）: ${text(systemctlUser(['is-enabled', cfg.updateTimer])) || '未知'}`);
    noteLine(`进程看门狗（应为 enabled）: ${text(systemctlUser(['is-enabled', cfg.guardTimer])) || '未知'}`);
    const timers = systemctlUser(['list-timers', '--all', '--no-pager']);
    for (const line of timers.stdout.split('\n').slice(0, 6)) if (line.trim()) noteLine(line.trim());
  }

  section('2. 启动补丁链完整性');
  if (!exists(overrideConf)) skipLine(`未找到 ${overrideConf}`);
  else {
    const lines = readFileNormalized(overrideConf).split('\n');
    const scripts = lines.filter((line) => line.startsWith('ExecStartPost=')).map((line) => line.slice('ExecStartPost='.length).trim()).filter(Boolean);
    let missing = 0;
    for (const script of scripts) {
      let executable = true;
      try {
        fs.accessSync(script, fs.constants.X_OK);
      } catch {
        executable = false;
      }
      if (!executable) {
        noteLine(`  NG  不可执行/缺失: ${script}`);
        missing += 1;
      }
    }
    noteLine(`注册脚本数: ${scripts.length}，不可用: ${missing}`);
    if (missing === 0) okLine('补丁链引用的脚本都存在且可执行');
    else ngLine(`有 ${missing} 个脚本不可用`);
  }

  section('3. 源码语法（src、ui 下的 .js 和 .mjs）');
  const nodeBin = cfg.node || findRuntimeNode(cfg.appDir) || process.execPath;
  if (!run(nodeBin, ['--version']).ok) ngLine('无法运行 node（设 QQ_AGENT_NODE）');
  else {
    const { reports, errors } = checkSourceSyntax(cfg.appDir, nodeBin);
    for (const report of reports) reportCoverage(report);
    for (const error of errors) ngLine(`语法错误: ${error}`);
    if (errors.length) ngLine(`语法错误文件数: ${errors.length}`);
    else if (reports.every((report) => report.complete)) {
      okLine(`所有源码语法通过（${reports.reduce((sum, report) => sum + report.files, 0)} 个）`);
    }
  }

  section('4. 未定义调用扫描');
  const scanDir = path.join(cfg.appDir, 'src');
  const scan = scanDirectory(scanDir, scanIgnore);
  const scanTotal = scan.total;
  reportCoverage(scan);
  for (const line of scan.lines) noteLine(line);
  noteLine(`可疑未定义调用点: ${scanTotal}`);
  if (scanTotal > 0) noteLine('（仅记录，不阻断；已知误报可用 --ignore 过滤）');
  else if (scan.complete) okLine('未发现可疑未定义调用');

  section('5. 关键补丁标记');
  for (const [name, want, relative, pattern] of AUDIT_MARKERS) {
    const file = relative === 'config.json' ? path.join(cfg.dataDir, 'config.json') : path.join(cfg.appDir, relative);
    checkMarker(name, want, file, pattern);
  }
  // 原补丁标记的分母固定为 src 下的 .js，不让新纳入扫描的 .mjs 抵消缺失。
  let inlineFiles = 0;
  const markers = visitSourceFiles(scanDir, ['.js'], (_file, source) => {
    if (source.includes('import { resolveToolCalls }')) inlineFiles++;
  });
  reportCoverage(markers);
  if (inlineFiles >= 5 && markers.complete) okLine(`内联工具兜底接入（${inlineFiles} 个文件）`);
  else if (inlineFiles < 5) ngLine(`内联工具兜底接入 期望≥5 个文件，实际 ${inlineFiles}`);

  section('6. 配置');
  if (!cfgJson) skipLine(`未找到 ${path.join(cfg.dataDir, 'config.json')}`);
  else if (cfgJson.__invalid) ngLine('config.json 不是合法 JSON');
  else {
    const proactive = cfgJson.proactive || {};
    const windows = (proactive.activeHours?.windows || []).map((win) => `[${win.start}-${win.end}]`).join(' ');
    const interval = (min, max) => `${(Number(min) / 3.6e6).toFixed(1)}-${(Number(max) / 3.6e6).toFixed(1)}h`;
    noteLine(`主动开话题: enabled=${proactive.enabled} 范围=群聊:${proactive.groupEnabled !== false}/私聊:${proactive.privateEnabled === true} 概率=${proactive.probability} 间隔=${interval(proactive.checkIntervalMinMs, proactive.checkIntervalMaxMs)} 窗口=${windows} 冷场=${Math.round(Number(proactive.idleThresholdMs || 0) / 60000)}分钟`);
    noteLine(`主动开口另两项: 补话=${proactive.followUpEnabled !== false} 自安排唤醒=${proactive.selfWakeEnabled !== false}`);
    noteLine(`思考开关: ${JSON.stringify(cfgJson.api?.thinking ?? null)}`);
    noteLine(`自动更新: ${cfgJson.autoUpdate?.enabled}`);
    noteLine(`时间控制: ${cfgJson.timeControl?.enabled}`);
    noteLine(`节奏(pacing): ${cfgJson.pacing?.enabled}`);
    noteLine(`空间互动: ${cfgJson.qzoneInteractions?.enabled}`);
    noteLine(`说说/每日总结: ${cfgJson.dailyMoments?.enabled}`);
    noteLine(`表情包: enabled=${cfgJson.sticker?.enabled} 积极度=${cfgJson.sticker?.encourage} 自动收藏=${cfgJson.sticker?.autoCollect}`);
    noteLine(`模型: ${cfgJson.api?.model} @ ${cfgJson.api?.baseUrl}`);
    const fallback = cfgJson.api?.fallback || {};
    noteLine(`兜底模型: ${fallback.model && fallback.enabled !== false ? `${fallback.model} @ ${fallback.baseUrl}` : '（未配置/已停用）'}`);
    noteLine(`白名单群/私聊: ${idList(cfgJson.allow?.groups).length} / ${idList(cfgJson.allow?.private).length}`);
    noteLine(`模型密钥(api.apiKey): ${cfgJson.api?.apiKey ? '有' : '无'}`);
    noteLine(`控制台令牌(server.token): ${cfgJson.server?.token ? '有' : '无'}`);
    noteLine(`OneBot 令牌(onebot.accessToken/httpAccessToken): ${cfgJson.onebot?.accessToken || cfgJson.onebot?.httpAccessToken ? '有' : '无'}`);
    okLine('config.json 是合法 JSON');
  }

  section('7. 数据文件');
  const stickersFile = path.join(cfg.dataDir, 'stickers.json');
  if (exists(stickersFile)) {
    try {
      const parsed = JSON.parse(readFileSafe(stickersFile));
      const items = Array.isArray(parsed) ? parsed : (parsed.items || parsed.stickers || []);
      const ids = items.map((item) => item?.id);
      const unique = new Set(ids);
      const noted = items.filter((item) => item?.localNote).length;
      noteLine(`表情库: ${items.length} 条，重复 id: ${ids.length - unique.size}，有备注: ${noted}`);
    } catch (error) {
      ngLine(`stickers.json 读取失败: ${error && error.message ? error.message : error}`);
    }
  } else skipLine(`缺 stickers.json（${stickersFile}）`);
  for (const row of scanDatabaseHealth(cfg.dataDir, { full: true }).items) {
    const emit = databaseCheckPassed(row) ? noteLine : ngLine;
    emit(`SQLite ${row.key} · ${row.state} · ${row.ms} ms`);
  }
  const sessionsDir = path.join(cfg.dataDir, 'sessions');
  let sessionFiles = [];
  try { sessionFiles = listSessionFiles(sessionsDir); } catch { sessionFiles = []; }
  const sessionCount = new Set(sessionFiles.map((f) => f.id)).size;
  const compressedCount = sessionFiles.filter((f) => f.compressed).length;
  noteLine(`会话文件: ${sessionCount} 个（压缩归档 ${compressedCount} 个）`);

  // 价格缺口（只读）：出现过的模型里，哪些没有价格。
  // 判价逻辑与用量页一致（含账户口径与"按当前模型估算"），所以这里报出来的
  // 是真正没算进成本的那些调用 —— 免得用户过几天才发现成本少算了。
  section('7.1 价格缺口（模型有没有价）');
  const gaps = priceGapReport(cfg);
  if (gaps === null) skipLine('没有会话留档，无法判定');
  else if (!gaps.length) okLine('出现过的模型都有价格（或已按当前模型估算）');
  else {
    const calls = gaps.reduce((sum, g) => sum + g.calls, 0);
    const tokens = gaps.reduce((sum, g) => sum + g.tokens, 0);
    badWarn(`有 ${gaps.length} 个模型没有价格：`
      + gaps.slice(0, 5).map((g) => `${g.key}（${g.calls} 次）`).join('、')
      + `${gaps.length > 5 ? ' 等' : ''}`);
    noteLine(`  → 共 ${calls} 次调用 / ${tokens} token 没算进成本`);
    noteLine('  → 到控制台「设置 → 模型价格」定价，或打开"按当前模型估算"（默认已开）');
  }

  section('8. 运行态');
  if (!consoleInfo.token) skipLine('未设置 QQ_AGENT_CONSOLE_TOKEN，且 config.json 无 server.token，跳过控制台状态接口');
  else {
    // 令牌必须走请求头：查询串令牌已收窄到 /api/events（2026-10-06 复审），
    // 这里还用 ?token= 的话拿到的是 401，而 fetchJson 无论状态码都解析 JSON ——
    // 巡检会打印一条"看着正常"的假数据并误判通过（2026-10-07 复审 P2）。
    const status = await fetchJson(`http://127.0.0.1:${cfg.consolePort}/api/status`, { 'x-console-token': consoleInfo.token });
    if (!status.json || status.json.error) ngLine(`控制台状态接口不可达（${status.error || status.json?.error || `HTTP ${status.status}`}）`);
    else {
      const data = status.json;
      const onebot = data.onebot || {};
      const orchestrator = data.orchestrator || {};
      noteLine(`OneBot: connected=${onebot.connected} error=${JSON.stringify(onebot.error ?? null)} self=${onebot.self?.userId ?? '-'}`);
      // 连接还在、心跳/事件停了 = 半开连接或上游卡死。只看 connected 会把这种情况当正常。
      const lastBeat = Number(onebot.lastHeartbeatAt) || Number(onebot.lastEventAt) || 0;
      if (onebot.connected && lastBeat && Date.now() - lastBeat > 10 * 60_000) {
        badWarn(`OneBot 已 ${Math.round((Date.now() - lastBeat) / 60_000)} 分钟没有心跳/事件（连接仍在，可能已半开）`);
      } else {
        noteLine(`OneBot 入站: 最后事件 ${lastBeat ? new Date(lastBeat).toLocaleString() : '尚未收到'}，最后心跳 ${onebot.lastHeartbeatAt ? new Date(onebot.lastHeartbeatAt).toLocaleString() : '尚未收到'}`);
      }
      noteLine(`编排器: paused=${orchestrator.paused} mode=${orchestrator.mode} 运行中=${orchestrator.running} 并发上限=${orchestrator.maxConcurrentRuns}`);
      noteLine(`今日用量: ${data.usage?.totalTokens} tokens / ${data.usage?.runs} 次运行`);
      const incidents = data.incidentPilot?.counts || {};
      noteLine(`告警: open=${incidents.open} resolved=${incidents.resolved} pendingNotify=${data.incidentPilot?.pendingNotifications}`);
      noteLine(`（token 来源：${consoleInfo.from}，未打印）`);
    }
  }
  const obToken = onebotToken(cfgJson);
  if (!obToken) skipLine('未设置 QQ_AGENT_ONEBOT_TOKEN，且 config.json 无 OneBot 令牌，跳过 OneBot 直连检查');
  else {
    const status = await fetchJson(`http://127.0.0.1:${cfg.onebotPort}/get_status`, { Authorization: `Bearer ${obToken}` });
    noteLine(`OneBot 直连: ${status.body ? status.body.trim().slice(0, 200) : `不可达（${status.error || `HTTP ${status.status}`}）`}`);
  }
  const messagesDb = path.join(cfg.dataDir, 'messages.sqlite');
  const db = openReadOnlyDb(messagesDb);
  if (!db) noteLine(`（缺 messages.sqlite，跳过队列统计）`);
  else {
    try {
      const pending = db.prepare("SELECT COUNT(*) AS count FROM messages WHERE state='pending'").get();
      const runs = db.prepare("SELECT COUNT(*) AS count FROM runs WHERE state NOT IN ('acked','failed')").get();
      noteLine(`待处理消息: ${pending?.count ?? '?'} 条`);
      noteLine(`未完成 run: ${runs?.count ?? '?'} 个`);
    } catch (error) {
      noteLine(`队列统计失败: ${error && error.message ? error.message : error}`);
    } finally {
      try { db.close(); } catch { /* 忽略 */ }
    }
  }

  section('9. 最近日志（6 小时，剔除 SQLite 实验性警告）');
  const journal = run('journalctl', ['--user', '-u', cfg.service, '--since', '6 hours ago', '--no-pager'], { timeout: 60000 });
  if (journal.missing) skipLine('缺少 journalctl 命令');
  else {
    const hits = journal.stdout.split('\n')
      .filter((line) => !/ExperimentalWarning|trace-warnings/.test(line))
      .filter((line) => /error|fail|异常|失败|refus|crash/i.test(line))
      .slice(-8);
    for (const line of hits) noteLine(line);
    noteLine('（以上是含 error/fail 的行，空=没有）');
  }

  section('10. 主机资源与容器');
  const free = run('free', ['-m']);
  if (free.missing) skipLine('缺少 free 命令');
  else {
    const mem = free.stdout.split('\n').find((line) => line.startsWith('Mem:'))?.trim().split(/\s+/) || [];
    const swap = free.stdout.split('\n').find((line) => line.startsWith('Swap:'))?.trim().split(/\s+/) || [];
    if (mem.length) noteLine(`内存: 总 ${mem[1]}M 用 ${mem[2]}M 可用 ${mem[6] ?? '-'}M  交换: ${swap[2] ?? '-'}M/${swap[1] ?? '-'}M`);
  }
  const disk = run('df', ['-h', cfg.dataDir]);
  const rootDisk = run('df', ['-h', '/']);
  if (disk.missing && rootDisk.missing) skipLine('缺少 df 命令');
  else {
    const root = (rootDisk.stdout.split('\n')[1] || '').trim().split(/\s+/);
    const data = (disk.stdout.split('\n')[1] || '').trim().split(/\s+/);
    noteLine(`磁盘 /: ${root[1] ?? '-'} 已用 ${root[2] ?? '-'} (${root[4] ?? '-'})  数据盘: ${data[1] ?? '-'} 已用 ${data[2] ?? '-'} (${data[4] ?? '-'})`);
  }
  const uptime = run('uptime');
  if (!uptime.missing) noteLine(`负载: ${/load average[:：]?\s*(.*)$/.exec(uptime.stdout.trim())?.[1] ?? uptime.stdout.trim()}`);
  const ps = run('ps', ['-u', cfg.user, '-o', 'pid=']);
  if (ps.missing) skipLine('缺少 ps 命令');
  else noteLine(`${cfg.user} 进程数: ${ps.stdout.split('\n').filter((line) => line.trim()).length}`);
  const dockerPs = run('docker', ['ps', '--format', '{{.Names}} | {{.Status}} | {{.Ports}}']);
  if (dockerPs.missing) skipLine('缺少 docker 命令');
  else if (dockerPs.ok) for (const line of dockerPs.stdout.split('\n').slice(0, 12)) if (line.trim()) noteLine(`  ${line.trim()}`);
  const listeners = ssListenEntries();
  if (listeners === null) skipLine('缺少 ss 命令（iproute2）');
  else {
    noteLine(`端口绑定（控制台 ${cfg.consolePort} 可能是唯一对外端口，其余应在 127.0.0.1）:`);
    const pattern = new RegExp(`:(${cfg.consolePort}|${cfg.onebotPort}|3391|5099|6081|5900)\\b`);
    const rows = [...new Set(listeners.filter((entry) => pattern.test(entry.local)).map((entry) => `    ${entry.local}  ${entry.process}`.trimEnd()))];
    for (const row of rows) say(row);
  }

  section('11. 主机级自动更新定时器（可选）');
  const hostPattern = envStr('QQ_AGENT_HOST_UPDATE_PATTERN', 'hermes|unattended|update');
  const hostTimers = run('systemctl', ['list-timers', '--all', '--no-pager']);
  if (hostTimers.missing) skipLine('缺少 systemctl 命令');
  else {
    let regex;
    try { regex = new RegExp(hostPattern, 'i'); } catch { regex = null; }
    const hits = regex ? hostTimers.stdout.split('\n').filter((line) => regex.test(line)) : [];
    if (hits.length === 0) noteLine('（未找到）');
    else for (const line of hits) noteLine(line);
  }

  say();
  section('自检结论');
  if (auditCounts.ng === 0) say('  全部通过（0 项异常）');
  else say(`  有 ${auditCounts.ng} 项异常，见上面 NG 行`);
  say(`  未定义调用扫描: 可疑未定义调用点: ${scanTotal}`);
  return 0;
}

// ─────────────────────────── scan 子命令（原 check-undefined-calls.sh） ───────────────────────────

function cmdScan(args) {
  if (wantsHelp(args)) { say(HELP.scan); return 0; }
  const positional = positionalArgs(args.filter((_, index) => !['--ignore', '--log'].includes(args[index - 1])));
  if (positional.length > 1 || positional[0] === '') {
    ngLine('扫描未完成，请指定一个有效目录');
    return hasFlag(args, '--strict') ? 1 : 0;
  }
  const dir = positional[0] ? path.resolve(positional[0]) : path.join(REPO_DIR, 'src');
  const ignoreRaw = optValue(args, '--ignore', null);
  const ignore = hasFlag(args, '--no-ignore') ? new Set()
    : ignoreRaw === null ? new Set(KNOWN_IGNORE)
      : new Set(ignoreRaw.split(',').map((item) => item.trim()).filter(Boolean));
  const report = scanDirectory(dir, ignore);
  reportCoverage(report);
  for (const line of report.lines) say(line);
  say();
  say(`可疑未定义调用点: ${report.total}`);
  const logFile = optValue(args, '--log', null);
  if (logFile && report.total > 0) {
    const now = new Date();
    const pad = (value) => String(value).padStart(2, '0');
    const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    const header = `[${stamp}] 启动自检发现可疑未定义调用（${report.total} 处）`;
    try {
      fs.appendFileSync(logFile, `${[header, ...report.lines].join('\n')}\n`, 'utf8');
      say(`已记录到 ${logFile}`);
    } catch (error) {
      ngLine(`写日志失败: ${error && error.message ? error.message : error}`);
    }
  }
  // 原则：只记录、不阻断（挂在服务启动链上时不能因为扫描结果把服务拦下来）。
  // CI 或人工把关时用 --strict：扫描未完成或有可疑调用就以 1 退出。
  if (hasFlag(args, '--strict') && (!report.complete || report.total > 0)) return 1;
  return 0;
}

export {
  auditHost, auditServer, checkSourceSyntax, cmdScan, configToken, fetchJson, loadConfigJson, onebotToken
};
