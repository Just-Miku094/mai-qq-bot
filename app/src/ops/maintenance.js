import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { containerUpdateHint, isContainerRuntime } from '../core/runtime.js';
import { openDatabase } from '../core/sqlite.js';
import { configToken, fetchJson, loadConfigJson, onebotToken } from './audit.js';
import { HELP } from './help.js';
import {
  IS_LINUX, auditCounts, badWarn, config, currentUser, envStr, exists, hasFlag, intEnv, intOpt, ngLine, noteLine,
  numOpt, okLine, openReadOnlyDb, optValue, readFileSafe, run, say, skipLine, sleep, wantsHelp
} from './shared.js';

function configuredRetentionDays(dataDir) {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'));
    return Math.max(0, Math.floor(Number(cfg?.store?.retentionDays) || 0));
  } catch {
    return 0;
  }
}

/** 按天清理已确认（acked）的历史消息；未处理/held 永不删除。 */
function cmdPrune(args) {
  if (wantsHelp(args)) { say(HELP.prune); return 0; }
  const cfg = config({ data: optValue(args, '--data', null) });
  const days = Math.max(0, intOpt(args, '--days', configuredRetentionDays(cfg.dataDir)));
  if (!days) {
    ngLine('没有指定 --days，config.json 的 store.retentionDays 也是 0（不删除任何消息）');
    return 1;
  }
  const file = path.join(cfg.dataDir, 'messages.sqlite');
  if (!exists(file)) { ngLine(`找不到消息库: ${file}`); return 1; }
  const cutoff = Date.now() - days * 86400000;
  const db = openDatabase(file);
  try {
    const total = Number(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE state='acked' AND ts < ?").get(cutoff)?.n) || 0;
    noteLine(`候选: ${total} 条（state=acked 且 ts < ${new Date(cutoff).toISOString()}，保留最近 ${days} 天）`);
    if (hasFlag(args, '--dry-run')) return 0;
    if (!hasFlag(args, '--confirm')) {
      ngLine('这会删除历史消息：请加 --confirm 执行（或 --dry-run 预览）');
      return 1;
    }
    let removed = 0;
    while (true) {
      // 按 rowid 删除：messages 的主键是 (chat_key, id)，id 只是**会话内**自增。
      // 只按 id 匹配会跨会话误删同号行（pending/held 也一起没），2026-10-31 全量审查 P1。
      const result = db.prepare(`DELETE FROM messages WHERE rowid IN (
        SELECT rowid FROM messages WHERE state='acked' AND ts < ? ORDER BY ts LIMIT 1000
      )`).run(cutoff);
      const changes = Number(result?.changes) || 0;
      removed += changes;
      if (!changes) break;
    }
    // message_count 是 chats 上的缓存（getChatMeta/分页 total 读它），删除后必须重算，
    // 否则列表里的"共 N 条"会长期虚高。
    try {
      db.exec(`UPDATE chats SET message_count=(
        SELECT COUNT(*) FROM messages WHERE messages.chat_key=chats.chat_key
      )`);
    } catch { /* 老库/空库没有 chats 表时不阻断清理 */ }
    okLine(`已删除 ${removed} 条（保留最近 ${days} 天；未处理/held 未动）`);
    return 0;
  } finally {
    try { db.close(); } catch { /* 忽略 */ }
  }
}

// ─────────────────────────── watch-send 子命令（原 watch-send.py） ───────────────────────────

function outboxSnapshot(dataDir) {
  const db = openReadOnlyDb(path.join(dataDir, 'messages.sqlite'));
  const result = { error: '', maxRowid: 0, rows: [], lastHuman: null, pending: 0, definedIncidents: [], incidentError: '' };
  if (!db) {
    result.error = 'messages.sqlite 不存在或无法以只读方式打开';
    return result;
  }
  try {
    result.maxRowid = Number(db.prepare('SELECT COALESCE(MAX(rowid), 0) AS value FROM outbox').get()?.value ?? 0);
    const rows = db.prepare('SELECT rowid AS rid, run_id AS run, chat_key AS chat, state, payload, error FROM outbox ORDER BY rowid DESC LIMIT 6').all();
    result.rows = rows.map((row) => {
      let text = '';
      try {
        const parsed = row.payload ? JSON.parse(row.payload) : null;
        text = parsed && typeof parsed === 'object' ? String(parsed.text ?? '') : String(row.payload ?? '');
      } catch {
        text = String(row.payload ?? '').slice(0, 60);
      }
      return { rid: Number(row.rid), run: row.run, chat: row.chat, state: row.state, text: text.slice(0, 80), error: row.error };
    });
    const human = db.prepare('SELECT ts, text FROM messages WHERE self=0 ORDER BY ts DESC LIMIT 1').get();
    if (human) result.lastHuman = { ts: human.ts, text: String(human.text ?? '').slice(0, 80) };
    result.pending = Number(db.prepare("SELECT COUNT(*) AS count FROM messages WHERE state='pending'").get()?.count ?? 0);
  } catch (error) {
    result.error = error && error.message ? error.message : String(error);
  } finally {
    try { db.close(); } catch { /* 忽略 */ }
  }
  const idb = openReadOnlyDb(path.join(dataDir, 'incident-pilot.sqlite'));
  if (idb) {
    try {
      const columns = idb.prepare('PRAGMA table_info(incidents)').all().map((row) => row.name);
      const column = ['message', 'msg'].find((name) => columns.includes(name)) || columns[0];
      if (column) {
        const rows = idb.prepare(`SELECT ${column} AS msg, last_at FROM incidents WHERE ${column} LIKE ? ORDER BY last_at DESC LIMIT 2`).all('%is not defined%');
        result.definedIncidents = rows.map((row) => ({ msg: String(row.msg ?? '').slice(0, 90), at: Number(row.last_at ?? 0) }));
      }
    } catch (error) {
      result.incidentError = error && error.message ? error.message : String(error);
    } finally {
      try { idb.close(); } catch { /* 忽略 */ }
    }
  } else {
    result.incidentError = 'incident-pilot.sqlite 不存在或无法只读打开';
  }
  return result;
}

function clockStamp(ms) {
  const date = new Date(ms);
  const pad = (value) => String(value).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

async function cmdWatchSend(args) {
  if (wantsHelp(args)) { say(HELP['watch-send']); return 0; }
  const cfg = config({ data: optValue(args, '--data', null) });
  const minutes = numOpt(args, '--minutes', 240);
  const intervalSec = Math.max(1, numOpt(args, '--interval', 30));
  if (!(minutes > 0)) {
    ngLine('--minutes 需要大于 0 的分钟数');
    return 1;
  }
  let base = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    base = outboxSnapshot(cfg.dataDir);
    if (!base.error) break;
    say(`  （基线第 ${attempt} 次查询失败：${base.error}，10 秒后重试）`);
    await sleep(10000);
  }
  if (!base || base.error) {
    say('基线查询连续 3 次失败，脚本退出');
    return 1;
  }
  const baseRowid = base.maxRowid;
  const baseIncidentAt = Math.max(0, ...base.definedIncidents.map((item) => item.at));
  say(`基线：outbox 最新 rowid=${baseRowid}，待处理消息 ${base.pending} 条`);
  say(`      最近一条人类消息：${base.lastHuman?.text ?? '-'}`);
  if (base.incidentError) noteLine(`（告警库读取提示：${base.incidentError}）`);

  const deadline = Date.now() + minutes * 60 * 1000;
  while (Date.now() < deadline) {
    await sleep(intervalSec * 1000);
    const info = outboxSnapshot(cfg.dataDir);
    if (info.error) {
      say(`  （本轮查询失败，跳过：${info.error}）`);
      continue;
    }
    for (const incident of info.definedIncidents) {
      if (incident.at > baseIncidentAt) {
        say(`SEND_FAIL：又出现未定义函数事故 → ${incident.msg}（${clockStamp(incident.at)}）`);
        return 1;
      }
    }
    const fresh = info.rows.filter((row) => row.rid > baseRowid);
    for (const row of fresh.reverse()) {
      if (row.state === 'failed') {
        say(`SEND_FAIL：工具层发送失败 ｜ ${row.chat} ｜ ${row.run} ｜ ${row.text} ｜ ${row.error}`);
        return 1;
      }
      if (String(row.run) === 'mix-test' || String(row.run) === 'manual-face-test') continue; // 手工测试行，不算
      say(`SEND_OK：机器人通过工具层成功回话 ｜ ${row.chat} ｜ run=${row.run} ｜ state=${row.state} ｜ ${row.text}`);
      say(`      人类上一条：${info.lastHuman?.text ?? '-'}`);
      return 0;
    }
  }
  say(`TIMEOUT：${minutes} 分钟内没有通过工具层发过消息（没人跟它说话也属正常）`);
  return 2;
}

// ─────────────────────────── watch-login 子命令（原 watch-login.py） ───────────────────────────

async function cmdWatchLogin(args) {
  if (wantsHelp(args)) { say(HELP['watch-login']); return 0; }
  const cfg = config({});
  const cfgJson = loadConfigJson(cfg.dataDir);
  const token = onebotToken(cfgJson);
  const minutes = numOpt(args, '--timeout', 25);
  const intervalSec = Math.max(1, numOpt(args, '--interval', 15));
  if (!token) {
    ngLine('未设置 QQ_AGENT_ONEBOT_TOKEN（或 config.json 里没有 OneBot 令牌），无法轮询登录状态');
    return 1;
  }
  const consoleInfo = configToken(cfgJson);
  const statusUrl = `http://127.0.0.1:${cfg.onebotPort}/get_status`;
  const deadline = Date.now() + Math.max(0, minutes) * 60 * 1000;
  let tries = 0;
  while (Date.now() <= deadline) {
    tries += 1;
    const status = await fetchJson(statusUrl, { Authorization: `Bearer ${token}` }, 4000);
    if (status.body && status.body.includes('online')) {
      say(`LOGIN_OK（第 ${tries} 次探测，约 ${Math.round(tries * intervalSec)} 秒）`);
      say(`get_status: ${status.body.trim().slice(0, 200)}`);
      const loginInfo = await fetchJson(`http://127.0.0.1:${cfg.onebotPort}/get_login_info`, { Authorization: `Bearer ${token}` }, 5000);
      say(`get_login_info: ${loginInfo.body.trim().slice(0, 300) || '（无响应）'}`);
      if (consoleInfo.token) {
        const consoleStatus = await fetchJson(`http://127.0.0.1:${cfg.consolePort}/api/status`, { 'x-console-token': consoleInfo.token }, 5000);
        say(`console: ${consoleStatus.body.trim().slice(0, 400) || '（无响应）'}`);
      }
      say('--- journal ---');
      const journal = run('journalctl', ['--user', '-u', cfg.service, '-n', '12', '--no-pager']);
      if (journal.missing) skipLine('缺少 journalctl 命令');
      else say(journal.stdout.trim());
      return 0;
    }
    await sleep(intervalSec * 1000);
  }
  say(`LOGIN_TIMEOUT（${minutes} 分钟内没等到登录，二维码可能已过期）`);
  return 1;
}

// ─────────────────────────── guard 子命令（原 guard-process-explosion.sh） ───────────────────────────

function readProc(pid, name) {
  return readFileSafe(`/proc/${pid}/${name}`);
}

function linuxProcesses() {
  const procs = [];
  if (!exists('/proc')) return procs;
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    const status = readProc(entry, 'status');
    const uidLine = status.split('\n').find((line) => line.startsWith('Uid:'));
    const uid = uidLine ? uidLine.trim().split(/\s+/)[1] : '';
    const comm = readProc(entry, 'comm').trim();
    const cmdline = readProc(entry, 'cmdline').replace(/\0/g, ' ').trim();
    procs.push({ pid: entry, uid, comm, cmdline });
  }
  return procs;
}

function passwdUid(name) {
  for (const line of readFileSafe('/etc/passwd').split('\n')) {
    const fields = line.split(':');
    if (fields[0] === name && fields.length > 2) return fields[2];
  }
  return '';
}

function appendGuardLog(logFile, lines) {
  try {
    fs.appendFileSync(logFile, `${lines.join('\n')}\n`, 'utf8');
    return true;
  } catch (error) {
    ngLine(`写看门狗日志失败（${logFile}）：${error && error.message ? error.message : error}`);
    return false;
  }
}

function cmdGuard(args) {
  if (wantsHelp(args)) { say(HELP.guard); return 0; }
  if (isContainerRuntime()) { badWarn(containerUpdateHint()); return 1; }
  auditCounts.warn = 0;
  const cfg = config({});
  const limit = Math.max(1, intOpt(args, '--threshold', intEnv('QQ_AGENT_PROC_LIMIT', 800)));
  const dryRun = hasFlag(args, '--dry-run');
  const logFile = optValue(args, '--log', envStr('QQ_AGENT_GUARD_LOG', path.join(os.homedir(), 'process-explosion.log')));
  if (!IS_LINUX || !exists('/proc')) {
    skipLine(`进程看门狗只在 Linux 上生效（当前平台 ${process.platform}）`);
    return 0;
  }
  const target = cfg.guardUser;
  let targetUid = '';
  if (target === currentUser() && typeof process.getuid === 'function') targetUid = String(process.getuid());
  else targetUid = passwdUid(target);
  if (!targetUid) {
    skipLine(`无法解析用户 ${target} 的 uid（/etc/passwd 里没有？）`);
    return 0;
  }
  const procs = linuxProcesses().filter((proc) => proc.uid === targetUid);
  if (procs.length < limit) {
    okLine(`${target} 进程数 ${procs.length}，低于阈值 ${limit}，无需处理`);
    return 0;
  }
  const counts = new Map();
  for (const proc of procs) counts.set(proc.comm, (counts.get(proc.comm) || 0) + 1);
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([name, count]) => `${name}:${count}`).join(' ');
  say(`=== ${new Date().toLocaleString('zh-CN', { hour12: false })} 触发：${target} 进程数 ${procs.length} ===`);
  noteLine(`各程序计数: ${top}`);
  // 只按"同类进程数超阈值"判定失控（bash 200 个 = 真 fork 炸弹）。
  // 旧逻辑在进程总数超限时把目标用户的全部 bash/sh/grep/tr/sleep 一网打尽——
  // 包括管理员自己的 SSH 会话和正在跑的部署脚本（真实误杀形态，勿回退）。
  // 总数超限但没有同类失控组时，只告警不杀。
  const runaway = procs.filter((proc) => ['bash', 'grep', 'tr', 'sh', 'sleep'].includes(proc.comm)
    && (counts.get(proc.comm) || 0) > 200);
  if (procs.length > 3000 && runaway.length === 0) {
    say(`  进程总数 ${procs.length} 超过 3000，但没有单类进程超过 200：不做查杀（避免误杀正常会话与部署脚本）`);
  }
  if (dryRun) {
    say(`  （预演）将清理 ${runaway.length} 个失控进程，不写日志、不杀进程`);
    for (const proc of runaway.slice(0, 20)) noteLine(`  pid=${proc.pid} ${proc.comm} ${proc.cmdline.slice(0, 100)}`);
    if (runaway.length > 20) noteLine(`  ...（其余 ${runaway.length - 20} 个略）`);
    return 0;
  }
  if (!hasFlag(args, '--confirm')) {
    ngLine(`检测到 ${procs.length} 个进程（阈值 ${limit}）超过阈值：真实清理请加 --confirm（或 --dry-run 预演）`);
    return 1;
  }
  let killed = 0;
  for (const proc of runaway) {
    try {
      process.kill(Number(proc.pid), 'SIGKILL');
      killed += 1;
    } catch { /* 进程可能已退出 */ }
  }
  const logLines = [
    `=== ${new Date().toLocaleString('zh-CN', { hour12: false })} 触发：${target} 进程数 ${procs.length} ===`,
    `  各程序计数: ${top}`,
    `  已杀: ${killed}`
  ];
  appendGuardLog(logFile, logLines);
  say(`  已杀: ${killed}（记录在 ${logFile}）`);
  return 0;
}

// ─────────────────────────── face-names 子命令（原 export-face-names.sh） ───────────────────────────

function cmdFaceNames(args) {
  if (wantsHelp(args)) { say(HELP['face-names']); return 0; }
  const cfg = config({ data: optValue(args, '--data', null) });
  const container = optValue(args, '--container', cfg.snowlumaContainer);
  const printOnly = hasFlag(args, '--print') || hasFlag(args, '--dry-run');
  const catalogOverride = optValue(args, '--catalog', null);
  const qqOverride = optValue(args, '--qq-config', null);
  const outFile = path.join(cfg.dataDir, 'face-names.json');

  let tmpDir = '';
  let catalogFile = catalogOverride;
  let qqFile = qqOverride;
  if (!catalogFile) {
    const dockerProbe = run('docker', ['--version']);
    if (dockerProbe.missing) {
      ngLine('本机缺少 docker 命令，无法从容器导出（可用 --catalog=文件 指定本地副本）');
      return 1;
    }
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-agent-face-names-'));
    catalogFile = path.join(tmpDir, 'sys-face.json');
    qqFile = qqFile || path.join(tmpDir, 'qq-face.json');
    const copied = run('docker', ['cp', `${container}:/app/data/data/sys-face-catalog.json`, catalogFile]);
    if (!copied.ok) {
      cleanupTmp(tmpDir);
      ngLine(`导出失败：容器 ${container} 未运行或文件不存在`);
      return 1;
    }
    run('docker', ['cp', `${container}:/app/.config/QQ/global/nt_data/Emoji/emoji-resource/face_config.json`, qqFile]);
  }
  try {
    const merged = new Map();
    const sources = new Map();
    try {
      const catalog = JSON.parse(readFileSafe(catalogFile));
      for (const pack of catalog.packs || []) {
        for (const emoji of pack.emojis || []) {
          const sid = String(emoji.qSid ?? '').trim();
          const name = String(emoji.qDes ?? '').trim().replace(/^\//, '');
          if (sid && name) { merged.set(sid, name); sources.set(sid, 'catalog'); }
        }
      }
    } catch (error) {
      noteLine(`目录读取失败: ${error && error.message ? error.message : error}`);
    }
    try {
      const qq = JSON.parse(readFileSafe(qqFile));
      let added = 0;
      for (const emoji of qq.sysface || []) {
        const sid = String(emoji.QSid ?? '').trim();
        const name = String(emoji.QDes ?? '').trim().replace(/^\//, '');
        if (sid && name && !merged.has(sid)) { merged.set(sid, name); sources.set(sid, 'qq'); added += 1; }
      }
      noteLine(`QQ 配置新增 ${added} 条`);
    } catch (error) {
      noteLine(`QQ 配置读取失败: ${error && error.message ? error.message : error}`);
    }
    const extraPath = path.join(cfg.dataDir, 'face-names-extra.json');
    if (exists(extraPath)) {
      try {
        const extra = JSON.parse(readFileSafe(extraPath));
        let applied = 0;
        for (const [key, value] of Object.entries(extra.bySid || {})) {
          const sid = String(key).trim();
          const name = String(value).trim();
          if (sid && name && merged.get(sid) !== name) { merged.set(sid, name); sources.set(sid, 'manual'); applied += 1; }
        }
        noteLine(`手工补充应用 ${applied} 条`);
      } catch (error) {
        noteLine(`手工补充表读取失败: ${error && error.message ? error.message : error}`);
      }
    } else {
      noteLine(`（暂无手工补充表 ${extraPath}）`);
    }
    const payload = { bySid: Object.fromEntries(merged), source: 'catalog+qq+manual', exportedAt: Date.now() / 1000 };
    const numbers = [...merged.keys()].filter((key) => /^\d+$/.test(key)).map(Number).sort((a, b) => a - b);
    if (printOnly) {
      say(JSON.stringify(payload, null, 2));
      noteLine(`（预演：未写入 ${outFile}；共 ${merged.size} 条，编号范围 ${numbers[0] ?? '-'} - ${numbers.at(-1) ?? '-'}）`);
      return 0;
    }
    fs.mkdirSync(cfg.dataDir, { recursive: true });
    fs.writeFileSync(outFile, JSON.stringify(payload, null, 0), 'utf8');
    okLine(`已导出 ${merged.size} 条 -> ${outFile}（编号范围 ${numbers[0] ?? '-'} - ${numbers.at(-1) ?? '-'}）`);
    noteLine('提示：onebot.js 的表情名补丁读取该文件，改完需重启服务。');
    return 0;
  } finally {
    if (tmpDir) cleanupTmp(tmpDir);
  }
}

function cleanupTmp(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
}

export {
  cmdFaceNames, cmdGuard, cmdPrune, cmdWatchLogin, cmdWatchSend
};
