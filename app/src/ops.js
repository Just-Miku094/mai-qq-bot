#!/usr/bin/env node
// QQ Agent 运维工具（唯一入口）。
//
// 原 ops/ 目录下的 shell / python 脚本已全部移植到这里，只用 Node 内置模块，
// 不引入任何新依赖。用法：node src/ops.js <子命令> [选项]；每个子命令支持 --help。
//
// 约定：
//   - 只读子命令（audit / audit-host / scan / watch-* / face-names --print / console --print）
//     不写业务数据；
//   - 破坏性操作（backup / deploy / guard 真实执行 / install-timers 写盘 / audit-prune 删文件）必须显式 --confirm，
//     预先查看可用 --dry-run / --print；
//   - 外部命令（systemctl / docker / journalctl / ss / tar ...）缺失时，对应段落自动降级为
//     「跳过」，不会中断整体体检；
//   - 所有路径与凭据只从环境变量读取，本文件不含任何真实地址、令牌、账号。
//   - 输出为中文，无 emoji。
//
// 环境变量清单与示例见 docs/OPS.md。
import { auditHost, auditServer, cmdScan } from './ops/audit.js';
import { cmdBackup, cmdRestore } from './ops/backup.js';
import { cmdConsole, cmdDeploy, cmdSnowlumaUpdate, cmdSnowlumaVersion } from './ops/deploy.js';
import { cmdDoctor, cmdEffects, cmdHealthCheck } from './ops/health.js';
import { HELP } from './ops/help.js';
import { cmdFaceNames, cmdGuard, cmdPrune, cmdWatchLogin, cmdWatchSend } from './ops/maintenance.js';
import { cmdPlugins } from './ops/plugins.js';
import { say, wantsHelp } from './ops/shared.js';
import { cmdAuditPrune, cmdInstallTimers } from './ops/timers.js';

function printMainHelp() {
  say('QQ Agent 运维工具（唯一入口，只用 Node 内置模块）');
  say();
  say('用法: node src/ops.js <子命令> [选项]');
  say('      node src/ops.js <子命令> --help');
  say();
  say('子命令:');
  say('  audit           服务 + 代码 + 数据体检（只读）');
  say('  audit-host      主机体检（只读）');
  say('  audit-prune     清理超期的审计日志（需 --confirm）');
  say('  backup          停/起服务 + 打包数据目录 + 只留最近 N 份（需 --confirm）');
  say('  scan            未定义调用扫描（只报告、不阻断）');
  say('  watch-send      盯 outbox 水位线，确认消息通过工具层发出');
  say('  watch-login     轮询协议端端口直到 QQ 登录成功');
  say('  guard           进程数超阈值时清理失控进程树（需 --confirm）');
  say('  face-names      合并三个来源导出表情名对照表');
  say('  deploy          非交互部署（需 --confirm）');
  say('  console         SSH 隧道 + 打开控制台（Windows/macOS/Linux）');
  say('  plugins         插件：本地文件安装 / 列已装的（node src/ops.js plugins install <文件>）');
  say('  install-timers  生成并安装 systemd user 定时器（需 --confirm）');
  say('  health-check    健康巡检（控制台/协议端/入站水位/磁盘/更新状态）；退出码 0=健康');
  say('  doctor          一键诊断包（巡检+脱敏配置+存储占用+日志），提 issue 时附上');
  say('  effects         出站副作用账本：列 unknown / 人工改判（需 --confirm）');
  say('  snowluma-version 看协议端（SnowLuma）镜像版本与是否落后于项目基线');
  say('  snowluma-update  更新协议端镜像（改 .env + compose pull/up -d，失败自动回滚）');
  say('  help            显示本帮助');
  say();
  say('环境变量与常用示例见 docs/OPS.md。');
  say('只读子命令不写业务数据；破坏性操作必须显式 --confirm，可用 --dry-run / --print 预演。');
}

// ───────────────────────────────── 入口 ─────────────────────────────────

const COMMANDS = {
  audit: { run: auditServer, help: HELP.audit },
  'audit-host': { run: auditHost, help: HELP['audit-host'] },
  'audit-prune': { run: cmdAuditPrune, help: HELP['audit-prune'] },
  backup: { run: cmdBackup, help: HELP.backup },
  restore: { run: cmdRestore, help: HELP.restore },
  prune: { run: cmdPrune, help: HELP.prune },
  scan: { run: cmdScan, help: HELP.scan },
  'watch-send': { run: cmdWatchSend, help: HELP['watch-send'] },
  'watch-login': { run: cmdWatchLogin, help: HELP['watch-login'] },
  plugins: { run: cmdPlugins, help: HELP.plugins },
  guard: { run: cmdGuard, help: HELP.guard },
  'face-names': { run: cmdFaceNames, help: HELP['face-names'] },
  deploy: { run: cmdDeploy, help: HELP.deploy },
  console: { run: cmdConsole, help: HELP.console },
  'install-timers': { run: cmdInstallTimers, help: HELP['install-timers'] },
  'health-check': { run: cmdHealthCheck, help: HELP['health-check'] },
  doctor: { run: cmdDoctor, help: HELP.doctor },
  effects: { run: cmdEffects, help: HELP.effects },
  'snowluma-version': { run: cmdSnowlumaVersion, help: HELP['snowluma-version'] },
  'snowluma-update': { run: cmdSnowlumaUpdate, help: HELP['snowluma-update'] }
};

async function main() {
  const argv = process.argv.slice(2);
  const command = argv[0] || 'help';
  const args = argv.slice(1);
  if (command === 'help' || command === '--help' || command === '-h') {
    printMainHelp();
    return 0;
  }
  const entry = COMMANDS[command];
  if (!entry) {
    say(`未知子命令: ${command}`);
    say();
    printMainHelp();
    return 2;
  }
  if (wantsHelp(args)) {
    say(entry.help);
    return 0;
  }
  const code = await entry.run(args);
  return typeof code === 'number' ? code : 0;
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((error) => {
    process.stderr.write(`ops 执行失败: ${error && error.stack ? error.stack : error}\n`);
    process.exitCode = 1;
  });
