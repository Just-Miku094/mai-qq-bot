// 只在 ACP 边界识别服务端错误。暂停全通道，既不重放旧请求，也不发探活请求。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_WAIT_MS = 5 * 60_000;
const messages = Object.freeze({
  ACP_VERIFICATION_REQUIRED: 'ACP 已暂停，请在官方客户端完成验证，再到控制台手动恢复。',
  ACP_ACCESS_DENIED: 'ACP 已暂停，请在官方客户端检查登录和权限，再到控制台手动恢复。',
  ACP_RATE_LIMITED: 'ACP 已限流，等待期间不发送请求，本次任务不重试。',
  ACP_STATE_UNREADABLE: '无法读取 ACP 暂停记录，已暂停，请检查本机数据文件。'
});

export function isAcpAccessStop(error) {
  return Object.hasOwn(messages, error?.code);
}

// 只分析错误或明确的系统提示，绝不把普通消息、群聊内容当作账号状态。
export function acpRestriction(error) {
  if (isAcpAccessStop(error)) return error.code;
  const text = [error?.code, error?.message ?? error].filter(Boolean).join(' ').trim();
  // 普通错误中的耗时、路径或会话号有时也恰好包含 403 / 429。
  const marked = text.match(/(?:^|\bHTTP(?:\/\d(?:\.\d)?)?\s*|\b(?:status(?:Code)?|code)["']?\s*[:=]\s*["']?|上游返回\s*)(401|403|429)\b/i);
  const status = Number(error?.status || error?.statusCode || error?.code) || Number(marked?.[1]);
  if (/(?:verification|validation)[ _-]+required|verify your (?:account|identity)|临时校验拦截/i.test(text)) {
    return 'ACP_VERIFICATION_REQUIRED';
  }
  if (status === 401 || status === 403 || /permission[ _-]denied|unauthenticated|invalid_grant|access denied|authentication required|\b(?:401|403)\s+(?:forbidden|unauthorized)/i.test(text)) {
    return 'ACP_ACCESS_DENIED';
  }
  if (status === 429 || /rate[ _-]?limit|too many requests|resource_exhausted|quota[ _-]?(?:exceeded|exhausted)|限流/i.test(text)) {
    return 'ACP_RATE_LIMITED';
  }
  return '';
}

function retryDeadline(error, now) {
  // Retry-After 可能为 HTTP 日期或秒数，Google RetryInfo 使用带 s 的时长。
  const hint = error?.retryAfter ?? error?.data?.retryAfter ?? error?.data?.headers?.['retry-after'] ?? error?.data?.headers?.['Retry-After']
    ?? (Array.isArray(error?.data?.details) ? error.data.details.find(item => typeof item?.retryDelay === 'string')?.retryDelay : null)
    ?? String(error?.message || '').match(/retry[-_ ]?(?:after|delay)["']?\s*(?:[:=]\s*)?["']?(\d+(?:\.\d+)?(?:ms|s)?)/i)?.[1];
  const value = String(hint ?? '').trim();
  const duration = /^(\d+(?:\.\d+)?)(ms|s)?$/i.exec(value);
  const until = duration ? now + Math.ceil(Number(duration[1]) * (duration[2]?.toLowerCase() === 'ms' ? 1 : 1000))
    : Date.parse(value);
  return Math.max(now + DEFAULT_WAIT_MS, Number.isFinite(new Date(until).getTime()) ? until : 0);
}

function pauseError(hold) {
  return Object.assign(new Error(messages[hold.code]), { code: hold.code, retryAt: hold.retryAt });
}

export class AcpAccessGuard {
  constructor({ filePath, now = Date.now } = {}) {
    this.filePath = filePath || path.join(process.env.QQ_AGENT_DATA_DIR || fileURLToPath(new URL('../../data/', import.meta.url)), 'acp-access.json');
    this.now = now;
    this.hold = undefined;
  }

  status() {
    if (this.hold === undefined) {
      try {
        const { code, pausedAt, retryAt } = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
        if (typeof code !== 'string' || !Object.hasOwn(messages, code) || !Number.isSafeInteger(pausedAt) || pausedAt <= 0
          || (code === 'ACP_RATE_LIMITED' ? !Number.isSafeInteger(retryAt) || retryAt <= pausedAt : retryAt !== 0)) {
          throw new Error('Invalid pause record');
        }
        this.hold = { code, pausedAt, retryAt };
      } catch (err) {
        this.hold = err.code === 'ENOENT' ? null : { code: 'ACP_STATE_UNREADABLE', pausedAt: this.now(), retryAt: 0 };
      }
    }
    if (this.hold?.retryAt && this.now() >= this.hold.retryAt) this.hold = null;
    return this.hold && { ...this.hold };
  }

  assertOpen() {
    const hold = this.status();
    if (hold) throw pauseError(hold);
  }

  // 只保留固定代码和时间。并发返回的限流不能覆盖人工验证，也不能缩短已有等待。
  capture(error) {
    const code = acpRestriction(error);
    const prior = this.status();
    if (!code) return prior ? pauseError(prior) : error;
    if (prior && (!prior.retryAt || (code === prior.code && isAcpAccessStop(error)))) return pauseError(prior);
    const pausedAt = this.now();
    const retryAt = code === 'ACP_RATE_LIMITED' ? retryDeadline(error, pausedAt) : 0;
    if (retryAt && prior?.retryAt >= retryAt) return pauseError(prior);
    this.hold = { code, pausedAt, retryAt };
    const temp = this.filePath + '.' + process.pid + '.tmp';
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(temp, JSON.stringify(this.hold), { mode: 0o600 });
      fs.renameSync(temp, this.filePath);
    } catch {
      this.hold.persisted = false;
      console.warn('[acp] 暂停记录写入失败，当前进程仍禁止调用，请在重启前检查数据目录。');
    }
    return pauseError(this.hold);
  }

  // 仅允许控制台确认当前这一条人工暂停。限流没有提前解锁入口。
  resume(pausedAt) {
    const hold = this.status();
    if (!hold || hold.retryAt || pausedAt !== hold.pausedAt) return false;
    fs.rmSync(this.filePath, { force: true });
    this.hold = null;
    return true;
  }
}

export const defaultAcpAccess = new AcpAccessGuard();
