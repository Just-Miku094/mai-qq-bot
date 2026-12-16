// 仅允许本机已配置的 agy 查询用量。登录续期由 CLI 管理，服务不交换或保存刷新令牌。
import { execFile } from 'node:child_process';
import path from 'node:path';
import { acpRestriction, defaultAcpAccess } from './acp-access.js';
function run(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, options, (error, stdout, stderr) => {
      if (error) {
        error.stderr = stderr;
        reject(error);
      } else resolve({ stdout });
    });
    child.stdin?.end();
  });
}
const SAFE_ENV = /^(HOME|USERPROFILE|SYSTEMROOT|PATH|TMPDIR|TMP|TEMP|LANG|XDG_CONFIG_HOME|XDG_DATA_HOME|XDG_CACHE_HOME|HTTPS?_PROXY|NO_PROXY|SSL_CERT_FILE|SSL_CERT_DIR)$/i;

export function parseAgyUsage(payload) {
  // agy usage --json 使用 snake_case。仅提取固定的额度字段，不转发命令原文或账户信息。
  const groups = payload?.command?.data?.groups;
  const buckets = [];
  for (const group of Array.isArray(groups) ? groups : []) {
    for (const item of Array.isArray(group?.buckets) ? group.buckets : []) {
      const bucketId = item?.id;
      if (typeof bucketId !== 'string' || !/^(gemini|1p|3p)-(5h|weekly)$/.test(bucketId)) continue;
      const raw = item.remaining_fraction;
      const reset = item.reset_time;
      const resetTime = typeof reset === 'string' && Number.isFinite(Date.parse(reset))
        ? new Date(reset).toISOString() : null;
      // 个别版本对耗尽的额度省略 0。没有数值和重置时间时不能推测它已耗尽。
      if (raw == null && !resetTime) continue;
      const remainingFraction = raw ?? 0;
      if (!Number.isFinite(remainingFraction) || remainingFraction < 0 || remainingFraction > 1) continue;
      buckets.push({ bucketId, remainingFraction, resetTime });
    }
  }
  return { buckets };
}

export async function readAgyUsage(command, homeDir, execute = run) {
  defaultAcpAccess.assertOpen();
  if (typeof command !== 'string' || !path.isAbsolute(command) || !/^agy(?:\.exe)?$/i.test(path.basename(command))) {
    throw new Error('quota_cli_unavailable');
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => SAFE_ENV.test(key)));
  try {
    const { stdout } = await execute(command, ['usage', '--json'], {
      cwd: homeDir, env: { ...env, HOME: homeDir }, shell: false, windowsHide: true,
      encoding: 'utf8', timeout: 12_000, killSignal: 'SIGKILL', maxBuffer: 256 * 1024
    });
    const payload = JSON.parse(stdout);
    const failure = payload?.command?.error ?? payload?.error;
    if (failure) throw Object.assign(new Error('quota_error'), { stderr: JSON.stringify(failure) });
    return parseAgyUsage(payload);
  } catch (error) {
    // execFile 的异常可能携带 stdout/stderr。不能让这些信息进入状态或日志。
    if (error?.killed) throw new Error('quota_timeout');
    if (['ENOENT', 'EACCES'].includes(error?.code)) throw new Error('quota_cli_unavailable');
    const detail = String(error?.stderr || '').slice(0, 2048);
    const restriction = acpRestriction(detail);
    if (restriction === 'ACP_VERIFICATION_REQUIRED' || (restriction === 'ACP_ACCESS_DENIED' && !/\b401\b/.test(detail))) {
      throw defaultAcpAccess.capture(new Error(detail));
    }
    if (restriction === 'ACP_RATE_LIMITED') throw new Error('quota_rate_limited');
    if (/\b401\b|not logged in|sign in|agy login/i.test(detail)) throw new Error('quota_login_required');
    throw new Error('quota_unavailable');
  }
}
