import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pruneAudit } from '../core/audit-log.js';
import { containerUpdateHint, isContainerRuntime } from '../core/runtime.js';
import { HELP } from './help.js';
import {
  REPO_DIR, badWarn, config, envStr, hasFlag, intEnv, intOpt, ngLine, noteLine, okLine, optValue, say, skipLine,
  systemctlUser, text, wantsHelp
} from './shared.js';

// ─────────────────────────── install-timers 子命令（原 ops/systemd/） ───────────────────────────

function unitFiles(cfg) {
  const nodeBin = process.execPath;
  const opsPath = path.join(REPO_DIR, 'src', 'ops.js');
  const serviceName = cfg.service;
  const backupService = `[Unit]
# QQ Agent 数据目录每周备份（由 qq-agent-backup.timer 触发）。
# 由 node src/ops.js install-timers 生成；路径按实际部署改。
Description=QQ Agent data weekly backup

[Service]
Type=oneshot
# 显式带路径：ops.js 的默认值可能与本机部署不一致（本单元要在无人值守下自足）。
# 2026-10-01 审查：这几行原先是注释，于是自定义部署下备份会打包错误的目录、
# 停错服务（QQ_AGENT_SERVICE 默认 qq-agent-linux.service）；停错服务/打包错目录都是数据安全事故。
Environment="QQ_AGENT_DIR=${cfg.rootDir}"
Environment="QQ_AGENT_DATA_DIR=${cfg.dataDir}"
Environment="QQ_AGENT_BACKUP_DIR=${cfg.backupDir}"
Environment="QQ_AGENT_SERVICE=${serviceName}"
Environment="QQ_AGENT_KEEP=${cfg.keep}"
Environment="QQ_AGENT_BACKUP_KEY_FILE=${envStr('QQ_AGENT_BACKUP_KEY_FILE', path.join(os.homedir(), '.config', 'qq-agent', 'backup.key'))}"
ExecStart=${nodeBin} ${opsPath} backup --confirm
`;
  const backupTimer = `[Unit]
# 每周日凌晨 4:10 备份一次数据目录；关机错过会在下次开机补跑（Persistent=true）。
Description=Weekly QQ Agent data backup (Sun 04:10)

[Timer]
OnCalendar=Sun *-*-* 04:10:00
Persistent=true
Unit=qq-agent-backup.service

[Install]
WantedBy=timers.target
`;
  const backupDrillService = `[Unit]
# 每月恢复演练：解密最近一份备份到临时目录 + SQLite integrity_check。
# 不碰生产数据；密钥必须放在文件里（unit 不带 QQ_AGENT_BACKUP_KEY 环境变量）。
Description=QQ Agent backup restore drill

[Service]
Type=oneshot
Environment="QQ_AGENT_DATA_DIR=${cfg.dataDir}"
Environment="QQ_AGENT_BACKUP_DIR=${cfg.backupDir}"
Environment="QQ_AGENT_BACKUP_KEY_FILE=${envStr('QQ_AGENT_BACKUP_KEY_FILE', path.join(os.homedir(), '.config', 'qq-agent', 'backup.key'))}"
ExecStart=${nodeBin} ${opsPath} backup --drill
`;
  const backupDrillTimer = `[Unit]
# 每月 1 日 05:10 演练一次（排在 04:10 的每周备份之后）。
Description=Monthly QQ Agent backup restore drill (1st 05:10)

[Timer]
OnCalendar=*-*-01 05:10:00
Persistent=true
Unit=qq-agent-backup-drill.service

[Install]
WantedBy=timers.target
`;
  const guardService = `[Unit]
# 进程看门狗：用户进程数异常增长（脚本失控递归）时清理并记录。
# 由 node src/ops.js install-timers 生成；路径按实际部署改。
Description=Watchdog: kill runaway process trees in a user account

[Service]
Type=oneshot
ExecStart=${nodeBin} ${opsPath} guard --confirm
# 需要盯别的用户/改阈值时打开（默认盯当前用户、阈值 800）：
# Environment=QQ_AGENT_GUARD_USER=${cfg.guardUser}
# Environment=QQ_AGENT_PROC_LIMIT=${intEnv('QQ_AGENT_PROC_LIMIT', 800)}
`;
  const guardTimer = `[Unit]
# 每 10 分钟跑一次进程看门狗（首次在开机 3 分钟后）。
Description=Run process watchdog every 10 minutes

[Timer]
OnBootSec=3min
OnUnitActiveSec=10min
AccuracySec=1min

[Install]
WantedBy=timers.target
`;
  const healthService = `[Unit]
# 每 5 分钟巡检一次 Agent 健康（改进方案 C8/#7）：控制台/OneBot/入站处理水位/磁盘/
# 自动更新状态/部署中断标记/sqlite 完整性；连续 3 次失败才给管理员发 QQ 私聊。
# 由 node src/ops.js install-timers 生成；路径按实际部署改。
Description=QQ Agent health probe

[Service]
Type=oneshot
# 显式带路径：ops.js 的默认值可能与本机部署不一致（本单元要在无人值守下自足）。
# QQ_AGENT_SERVICE 决定加固探测（NoNewPrivileges / umask）检查的是哪个 unit —— 自定义
# 部署下漏了这个变量会去探测默认 unit 名，巡检把错误的 unit 判成"未加固"（2026-10-12 审查）。
Environment="QQ_AGENT_DIR=${cfg.rootDir}"
Environment="QQ_AGENT_DATA_DIR=${cfg.dataDir}"
Environment="QQ_AGENT_ONEBOT_HTTP_PORT=${cfg.onebotPort}"
Environment="QQ_AGENT_SERVICE=${serviceName}"
ExecStart=${nodeBin} ${opsPath} health-check --confirm
`;
  const healthTimer = `[Unit]
# 每 5 分钟巡检一次（首次在开机 5 分钟后）；关机错过会在下次开机补跑。
Description=Run QQ Agent health probe every 5 minutes

[Timer]
OnBootSec=5min
OnUnitActiveSec=5min
AccuracySec=1min

[Install]
WantedBy=timers.target
`;
  const auditPruneService = `[Unit]
# 审计日志清理（改进方案 #5）：删除超过保留月数的 data/audit-log/audit-YYYYMM.jsonl。
# 由 node src/ops.js install-timers 生成；路径按实际部署改。
Description=QQ Agent audit log prune

[Service]
Type=oneshot
# ops.js 的默认值可能与本机部署不一致（本单元要在无人值守下自足）
Environment="QQ_AGENT_DATA_DIR=${cfg.dataDir}"
ExecStart=${nodeBin} ${opsPath} audit-prune --confirm
`;
  const auditPruneTimer = `[Unit]
# 每月 1 日 04:20 清理一次（排在 backup 之后）；关机错过会在下次开机补跑。
Description=Monthly QQ Agent audit log prune (1st 04:20)

[Timer]
OnCalendar=*-*-01 04:20:00
Persistent=true
Unit=qq-agent-audit-prune.service

[Install]
WantedBy=timers.target
`;
  return [
    ['qq-agent-backup.service', backupService],
    ['qq-agent-backup.timer', backupTimer],
    ['qq-agent-backup-drill.service', backupDrillService],
    ['qq-agent-backup-drill.timer', backupDrillTimer],
    ['process-guard.service', guardService],
    ['process-guard.timer', guardTimer],
    ['qq-agent-health.service', healthService],
    ['qq-agent-health.timer', healthTimer],
    ['qq-agent-audit-prune.service', auditPruneService],
    ['qq-agent-audit-prune.timer', auditPruneTimer]
  ];
}

function cmdInstallTimers(args) {
  if (wantsHelp(args)) { say(HELP['install-timers']); return 0; }
  if (isContainerRuntime()) { badWarn(containerUpdateHint()); return 1; }
  const cfg = config({});
  const unitDir = envStr('QQ_AGENT_SYSTEMD_DIR', path.join(os.homedir(), '.config', 'systemd', 'user'));
  const units = unitFiles(cfg);
  if (hasFlag(args, '--print')) {
    say('以下单元将安装到 ' + unitDir + '（未写盘）：');
    for (const [name, content] of units) {
      say();
      say(`──────── ${name} ────────`);
      say(content.replace(/\n$/, ''));
    }
    return 0;
  }
  if (!hasFlag(args, '--confirm')) {
    ngLine(`安装定时器会写入 ${unitDir} 并执行 systemctl --user enable --now：请加 --confirm（或 --print 预演）`);
    return 1;
  }
  try {
    fs.mkdirSync(unitDir, { recursive: true });
    for (const [name, content] of units) {
      const file = path.join(unitDir, name);
      fs.writeFileSync(file, content, 'utf8');
      okLine(`已写入 ${file}`);
    }
  } catch (error) {
    ngLine(`写入单元文件失败: ${error && error.message ? error.message : error}`);
    return 1;
  }
  const reload = systemctlUser(['daemon-reload']);
  if (reload.missing) {
    skipLine('缺少 systemctl：请手动执行 systemctl --user daemon-reload && systemctl --user enable --now qq-agent-backup.timer qq-agent-backup-drill.timer process-guard.timer qq-agent-health.timer qq-agent-audit-prune.timer');
    return 0;
  }
  if (!reload.ok) ngLine(`daemon-reload 失败: ${text(reload)}`);
  const reloadOk = reload.ok;
  const enable = systemctlUser(['enable', '--now', 'qq-agent-backup.timer', 'qq-agent-backup-drill.timer', 'process-guard.timer', 'qq-agent-health.timer', 'qq-agent-audit-prune.timer'], { timeout: 60000 });
  if (enable.ok) okLine('定时器已启用：qq-agent-backup.timer（每周日 04:10）、qq-agent-backup-drill.timer（每月恢复演练）、process-guard.timer（每 10 分钟）、qq-agent-health.timer（每 5 分钟巡检）、qq-agent-audit-prune.timer（每月 1 日 04:20 清理审计日志）');
  else ngLine(`启用定时器失败: ${text(enable)}`);
  // 挂在部署链上时退出 0 等于告诉 systemd"成功"，而四个定时器其实一个都没起来（2026-10-03 全量审查）
  return reloadOk && enable.ok ? 0 : 1;
}

// ───────────────────────────────── audit-prune ─────────────────────────────────

function cmdAuditPrune(args) {
  if (wantsHelp(args)) { say(HELP['audit-prune']); return 0; }
  // --data 必须解析：help 与 docs/OPS.md 都写了 `--data=目录`，同类子命令也都透传
  // （backup/deploy/install-timers）；漏掉会让 `--data=/other` 静默去删**默认**数据目录的
  // 审计文件（2026-09-30 审查 P2）。
  const cfg = config({ data: optValue(args, '--data', null) });
  const keepMonths = Math.max(1, intOpt(args, '--keep-months', 6));
  const dryRun = hasFlag(args, '--dry-run');
  const dir = path.join(cfg.dataDir, 'audit-log');
  if (!dryRun && !hasFlag(args, '--confirm')) {
    ngLine(`audit-prune 会删除 ${dir} 下超过保留月数的审计文件：请加 --confirm（或 --dry-run 预演）`);
    return 1;
  }
  const r = pruneAudit({ dir, keepMonths, dryRun });
  noteLine(`目录: ${r.dir}`);
  for (const name of r.kept) noteLine(`保留 ${name}`);
  for (const name of r.removed) noteLine(`${dryRun ? '将删除' : '已删除'} ${name}`);
  if (!r.kept.length && !r.removed.length) noteLine('没有审计文件，无需处理');
  okLine(dryRun
    ? `预演完成（未删任何文件）：将删除 ${r.removed.length} 个，保留 ${r.kept.length} 个`
    : `审计清理完成：删除 ${r.removed.length} 个，保留 ${r.kept.length} 个（保留 ${keepMonths} 个月）`);
  return 0;
}

export {
  cmdAuditPrune, cmdInstallTimers
};
