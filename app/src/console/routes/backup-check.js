import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT } from '../../core/paths.js';

const messages = {
  archive: '归档内容损坏或包含不安全条目', limit: '归档超过允许的大小或数量',
  space: '可用空间不足', timeout: '校验超时', cancelled: '已取消校验',
  changed: '文件已变化，请刷新列表后重试', key: '密钥不可用或认证失败',
  config: '备份配置无效', database: '数据库文件检查失败', schema: '业务表或约束不完整',
  legacy: '历史消息格式或归属无效', root: '数据目录不唯一或不完整',
  busy: '已有维护任务运行中', target: '目标目录不可用', restore: '校验未通过',
  queue: '任务排队失败，请检查本机任务管理器',
  keyFile: '排队仅支持受保护的密钥文件。请在 SSH 中执行或迁移密钥后重试',
  name: '备份文件名不合法', missing: '备份文件不存在', confirm: '请先确认操作'
};

export function backupFailure(reason) {
  const code = typeof reason === 'string' && Object.hasOwn(messages, reason) ? reason : 'restore';
  return { ok: false, code, error: messages[code] };
}

function projectReply(status, text) {
  try {
    const result = JSON.parse(text);
    if (status === 0 && result.ok === true && [result.count, result.entries].every(
      n => Number.isSafeInteger(n) && n > 0 && n <= 100000
    ) && result.count <= result.entries) {
      return { ok: true, count: result.count, entries: result.entries };
    }
    if (status !== 0 && result.ok === false && [
      'archive', 'limit', 'space', 'timeout', 'cancelled', 'changed', 'key', 'config',
      'database', 'schema', 'legacy', 'root', 'busy', 'target', 'restore'
    ].includes(result.code)) return backupFailure(result.code);
  } catch { /* Malformed/truncated output must never become a successful check. */ }
  return backupFailure('restore');
}

// Only the preflight child needs credentials. No inherited runtime hooks,
// proxy settings, tokens for other providers, or raw child diagnostics.
export async function checkBackupSource(args, { signal, timeoutMs = 5 * 60 * 1000,
  start = spawn, killGroup = process.kill, graceMs = 2000 } = {}) {
  if (signal?.aborted) return backupFailure('cancelled');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-backup-check-'));
  const owner = fs.lstatSync(dir, { bigint: true });
  try {
    const env = { TMPDIR: dir, TEMP: dir, TMP: dir, HOME: dir, QQ_AGENT_DATA_DIR: dir };
    if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot;
    if (process.env.QQ_AGENT_BACKUP_KEY?.trim()) env.QQ_AGENT_BACKUP_KEY = process.env.QQ_AGENT_BACKUP_KEY;
    return await new Promise(resolve => {
      const grouped = process.platform !== 'win32';
      const child = start(process.execPath, [path.join(ROOT, 'src', 'ops.js'), 'restore', ...args, '--dry-run', '--json'], {
        cwd: ROOT, env, stdio: ['ignore', 'pipe', 'ignore'], detached: grouped, windowsHide: true
      });
      let reason = '', stdout = '', escalation;
      function send(sig) {
        if (grouped && Number.isSafeInteger(child.pid) && child.pid > 1) {
          try { killGroup(-child.pid, sig); return; } catch { /* Already exited or group unavailable. */ }
        }
        try { child.kill(sig); } catch { /* Await close even on cancellation. */ }
      }
      function stop(code) {
        if (reason) return;
        reason = code;
        send('SIGTERM');
        escalation = setTimeout(() => send('SIGKILL'), graceMs);
      }
      const abort = () => stop('cancelled');
      const timer = setTimeout(() => stop('timeout'), timeoutMs);
      child.on('error', () => {
        if (child.pid) stop('restore');
        else reason ||= 'restore';
      });
      child.stdout?.on('error', () => stop('restore'));
      child.stdout?.on('data', chunk => {
        if (reason) return;
        if (stdout.length + chunk.length > 1024) stop('restore');
        else stdout += chunk.toString();
      });
      child.once('close', status => {
        clearTimeout(timer);
        clearTimeout(escalation);
        signal?.removeEventListener('abort', abort);
        // A forcibly exited leader can leave a grandchild in its process group.
        if (reason && grouped && child.pid > 1) {
          try { killGroup(-child.pid, 'SIGKILL'); } catch { /* Group empty. */ }
        }
        resolve(reason ? backupFailure(reason) : projectReply(status, stdout));
      });
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
    });
  } catch {
    return backupFailure('restore');
  } finally {
    const stat = fs.lstatSync(dir, { bigint: true });
    if (!stat.isDirectory() || owner.dev !== stat.dev || owner.ino !== stat.ino) throw new Error('changed');
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}
