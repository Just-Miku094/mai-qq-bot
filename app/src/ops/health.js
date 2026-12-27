import { scanMediaWorkspace } from '../core/media-workspace.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildDiagnoseEntries, effectSummary, incidentSummary, logTail, pluginSummary, redactedConfig, sessionStorage,
  storageBreakdown, writeDiagnoseArchive
} from '../core/diagnose.js';
import { reconcileEffectOutbox } from '../core/effect-outbox.js';
import { EffectLedger } from '../core/effects.js';
import { databaseCheckPassed, scanDatabaseHealth, writeDatabaseHealth } from '../core/database-health.js';
import { runHealthCheck } from '../core/health-check.js';
import { readOwnerUin, sendOwnerText } from '../core/notify-owner.js';
import { isContainerRuntime } from '../core/runtime.js';
import { openDatabase } from '../core/sqlite.js';
import { loadConfigJson } from './audit.js';
import { HELP } from './help.js';
import { REPO_DIR, config, exists, hasFlag, intEnv, intOpt, optValue, say, wantsHelp } from './shared.js';

// ─────────────────────────── health-check 子命令（改进方案 C8/#7） ───────────────────────────
/**
 * 巡检 / 诊断共用的现场解析：从 data/config.json + 环境变量拼出 runHealthCheck 参数。
 * 抽出来是因为 doctor 也要跑同一套巡检 —— 两处各抄一份迟早会漂移。
 */
function healthCheckContext(cfgBase, dataDir) {
  // 没有配置＝按默认端口探测
  const cfg = loadConfigJson(dataDir) || {};
  const onebotToken = String(cfg.onebot?.httpAccessToken || cfg.onebot?.accessToken || '');
  const onebotHttpPort = Number(intEnv('QQ_AGENT_ONEBOT_HTTP_PORT', Number(cfg.onebot?.httpPort) || Number(cfgBase.onebotPort) || 3390));
  // 容器/声明式部署里配置写的是完整 URL（snowluma:3000）；只传端口会去探 127.0.0.1。
  let onebotHttpUrl = String(cfg.onebot?.httpUrl || '').trim();
  if (!onebotHttpUrl) {
    try {
      const parsed = new URL(`http://127.0.0.1:${onebotHttpPort}`);
      onebotHttpUrl = parsed.href.replace(/\/+$/, '');
    } catch { onebotHttpUrl = ''; }
  }
  return {
    cfg,
    onebotToken,
    onebotHttpPort,
    onebotHttpUrl,
    ownerUin: readOwnerUin(cfg),
    options: {
      dataDir,
      mode: String(cfg.runtime?.mode || 'active'),
      consolePort: Number(cfg.server?.port) || Number(cfgBase.consolePort) || 3210,
      onebotHttpPort,
      onebotHttpUrl,
      onebotToken,
      containerRuntime: isContainerRuntime(),
      snowlumaDir: cfgBase.snowlumaDir,
      // NNP 探测用（2026-10-09 审查）：主进程被加固时 sudo 回退必失败，巡检不能拿它当"能用"
      service: cfgBase.service
    }
  };
}

async function cmdHealthCheck(args) {
  if (wantsHelp(args)) { say(HELP['health-check']); return 0; }
  // 路径口径必须与 backup / install-timers 一致（走 config()）：手写 os.homedir() 回退在
  // systemd 定时器里会落到 ~/qq-agent/data，读不到部署的 messages.sqlite —— 2026-09-30
  // 实机复现过（unit 首次运行即 FAILURE），已改回 config({})。
  const cfgBase = config({});
  const dataDir = cfgBase.dataDir;
  if (hasFlag(args, '--media-dry-run')) {
    const plan = await scanMediaWorkspace(dataDir, { dryRun: true });
    say(JSON.stringify(plan));
    return plan.errors ? 1 : 0;
  }
  if (hasFlag(args, '--databases-only')) {
    const summary = scanDatabaseHealth(dataDir);
    const saved = writeDatabaseHealth(dataDir, summary);
    say(JSON.stringify(summary));
    if (!saved) process.stderr.write('数据库摘要未保存\n');
    return saved && summary.items.every(databaseCheckPassed) ? 0 : 1;
  }
  const ctx = healthCheckContext(cfgBase, dataDir);
  const result = await runHealthCheck({
    ...ctx.options,
    // 破坏性操作显式确认的同一口径：--confirm 才允许真的发 QQ 通知，--print/无参只巡检
    notify: hasFlag(args, '--confirm') && ctx.ownerUin
      ? (text) => sendOwnerText({ httpPort: ctx.onebotHttpPort, httpUrl: ctx.onebotHttpUrl, token: ctx.onebotToken, ownerUin: ctx.ownerUin, text })
      : null
  });
  say(JSON.stringify({ healthy: result.healthy, notified: result.notified, checks: result.checks }, null, 2));
  return result.code;
}

/**
 * 一键诊断包：巡检结果 + 脱敏配置 + 存储占用 + 插件清单 + 异常台账 + 最近日志。
 * 只读；不写业务数据、不重启服务。退出码沿用巡检结果（0=健康 / 1=有失败项）。
 */
async function cmdDoctor(args) {
  if (wantsHelp(args)) { say(HELP.doctor); return 0; }
  const cfgBase = config({});
  const dataDir = cfgBase.dataDir;
  const ctx = healthCheckContext(cfgBase, dataDir);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  // 容器里 /app 是只读的：默认写到数据目录（/data 可写），避免 doctor 在 Docker 部署上
  // 打印“生成失败”。显式 --out 仍优先。
  const defaultDir = (() => {
    try { fs.accessSync(process.cwd(), fs.constants.W_OK); return process.cwd(); }
    catch { return dataDir; }
  })();
  const outFile = String(optValue(args, '--out', '') || path.join(defaultDir, `qq-agent-diagnose-${stamp}.tar.gz`));

  let health = null;
  if (!hasFlag(args, '--no-health')) {
    // persist:false：doctor 是只读命令，不能顺手把 data/health.json 的"最近一次巡检"改掉
    health = await runHealthCheck({ ...ctx.options, notify: null, persist: false });
  }

  let version = '';
  try { version = JSON.parse(fs.readFileSync(path.join(REPO_DIR, 'package.json'), 'utf8')).version || ''; } catch { /* ignore */ }
  let revision = '';
  try { revision = fs.readFileSync(path.join(dataDir, 'deployed-revision'), 'utf8').trim(); } catch { /* ignore */ }

  const data = {
    manifest: {
      generatedAt: new Date().toISOString(),
      version,
      revision,
      node: process.version,
      platform: `${process.platform} ${os.release()} ${os.arch()}`,
      cpus: os.cpus().length,
      totalMemMb: Math.round(os.totalmem() / 1048576),
      uptimeSec: Math.round(os.uptime()),
      dataDir
    },
    config: redactedConfig(dataDir),
    health: health ? { healthy: health.healthy, checks: health.checks } : { skipped: true },
    storage: { breakdown: storageBreakdown(dataDir), sessions: sessionStorage(dataDir) },
    plugins: pluginSummary(dataDir),
    incidents: incidentSummary(dataDir),
    effects: effectSummary(dataDir),
    logs: logTail({ dataDir, service: ctx.options.service, lines: 300 })
  };
  const written = writeDiagnoseArchive(outFile, buildDiagnoseEntries(data));

  if (!written.ok) {
    say('诊断包生成失败：没有可写的输出位置。');
    say(`  原因  ${written.error || '未知'}`);
    say(`  兜底  ${written.path || '（无）'}`);
    return 1;
  }

  const mb = (bytes) => `${(Number(bytes) / 1048576).toFixed(1)}MB`;
  say('诊断包已生成（配置已脱敏、日志按现有规则过滤令牌）：');
  say(`  路径  ${written.path}${written.method === 'dir' ? '（目录形态：本机没有可用 tar）' : ''}`);
  say(`  版本  ${version || '未知'}${revision ? ` · ${String(revision).slice(0, 12)}` : ''} · Node ${process.version}`);
  if (health) {
    const failed = (health.checks || []).filter((item) => item?.ok === false);
    say(`  巡检  ${failed.length
      ? `${failed.length} 项失败：${failed.map((item) => item.name || item.id || '未命名').slice(0, 5).join('、')}`
      : '全部通过'}`);
  } else {
    say('  巡检  已跳过（--no-health）');
  }
  const sessions = data.storage.sessions;
  if (sessions) say(`  留档  ${sessions.files} 个 / ${mb(sessions.bytes)}（已压缩 ${sessions.compressed} 个）`);
  else say('  留档  （目录读不到，已跳过）');
  const installed = (data.plugins || []).filter((item) => !item.broken).length;
  const broken = (data.plugins || []).filter((item) => item.broken).length;
  const incidentText = !data.incidents
    ? '无'
    : (data.incidents.unavailable ? '读取失败（包内已记录原因）' : '已包含');
  say(`  插件  ${installed} 个${broken ? `（${broken} 个清单损坏）` : ''} · 异常台账 ${incidentText}`);
  const effects = data.effects;
  if (effects?.unavailable) {
    say(`  账本  读取失败：${effects.reason || '未知原因'}（包内 effects.json 有记录）`);
  } else if (effects) {
    say(`  账本  ${effects.total} 条（unknown ${effects.counts?.unknown || 0}，近 24h ${effects.unknownRecent}）`);
  } else {
    say('  账本  （旧数据目录没有 effects 表，跳过）');
  }
  say('');
  say('把这个文件附到 issue 里即可；里面不含配置里的 Key/Token（第三方插件自己打印的内容除外）。');
  return health ? (health.healthy ? 0 : 1) : 0;
}

/**
 * 出站副作用账本的人工核对入口（list / resolve）。
 * 只读写 messages.sqlite 的 effects 表；不补发、不撤回任何消息。
 */
function cmdEffects(args) {
  if (wantsHelp(args)) { say(HELP.effects); return 0; }
  const sub = String(args[0] || 'list');
  const cfg = config({ data: optValue(args, '--data', null) });
  const file = path.join(cfg.dataDir, 'messages.sqlite');
  if (!exists(file)) { say(`没有找到 ${file}`); return 1; }
  const db = openDatabase(file);
  try {
    // sweep:false：list 是只读操作，不能顺手把 planned 扫成 unknown
    const ledger = new EffectLedger(db, { sweep: false });
    if (sub === 'list') {
      const state = String(optValue(args, '--state', 'unknown') || 'unknown');
      const limit = Math.min(200, Math.max(1, intOpt(args, '--limit', 30)));
      const rows = ledger.list({ state, limit });
      say(`副作用账本（state=${state}，最多 ${limit} 条）：`);
      if (!rows.length) { say('（没有）'); return 0; }
      for (const row of rows) {
        const when = new Date(row.createdAt).toISOString().replace('T', ' ').slice(0, 19);
        const note = String(row.detail?.error || row.detail?.reason || row.detail?.staleReason || '').slice(0, 80);
        say(`  ${row.id}  ${row.kind}  ${row.chatKey || '-'}  ${when}  ${note}`);
      }
      say('');
      say('改判：node src/ops.js effects resolve <id> --sent|--failed --confirm');
      return 0;
    }
    if (sub === 'resolve') {
      const id = String(args[1] || '');
      const wantSent = hasFlag(args, '--sent');
      const wantFailed = hasFlag(args, '--failed');
      if (!id || wantSent === wantFailed) {
        say('用法: node src/ops.js effects resolve <id> --sent|--failed --confirm');
        return 2;
      }
      if (!hasFlag(args, '--confirm')) { say('改判需要显式 --confirm'); return 2; }
      const ok = ledger.resolve(id, wantSent ? 'sent' : 'failed', { reason: 'ops-resolve' });
      if (!ok) {
        say('没有改动（id 不存在，或不是 unknown 状态）');
        return 1;
      }
      const linked = reconcileEffectOutbox(db, id, wantSent ? 'sent' : 'failed');
      say(`已改判为 ${wantSent ? 'sent' : 'failed'}：${id}`
        + (linked ? `（已同步 ${linked} 条未知发送）` : ''));
      return 0;
    }
    say(`未知子命令: ${sub}`);
    say('用法: node src/ops.js effects list|resolve ...');
    return 2;
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

export {
  cmdDoctor, cmdEffects, cmdHealthCheck
};
