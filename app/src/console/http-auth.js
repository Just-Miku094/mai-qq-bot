import crypto from 'node:crypto';
import { getConfig, peekInitializedConfig } from '../core/config.js';
import { idList } from '../core/list.js';

// ── 白名单判断（移植自原版 allowed()） ───────────────────────────────────
function allowed(kind, id, cfg) {
  const s = String(id);
  const denyList = idList(cfg.deny?.[kind] ?? cfg.deny?.[`${kind}s`]);
  if (denyList.includes(s)) return false;
  const allowList = idList(cfg.allow?.[kind] ?? cfg.allow?.[`${kind}s`]);
  if (allowList.length > 0) return allowList.includes(s);
  return cfg.allowAllWhenEmpty === true;
}

function sameSecret(a, b) {
  const left = Buffer.from(String(a ?? ''));
  const right = Buffer.from(String(b ?? ''));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

// /api/login 的按源失败退避：控制台 token 是唯一凭据（绑定 0.0.0.0 时尤其是），
// 原来对猜测试毫无成本、比较还是普通 !==。连续失败 5 次后指数退避（30s 起、封顶 15 分钟），
// 成功即清零。map 超过 4096 个源时整体清空（极端情况下最坏回到无退避，但内存有界）。
const LOGIN_MAX_FAILURES = 5;
const LOGIN_BACKOFF_BASE_MS = 30_000;
const LOGIN_BACKOFF_MAX_MS = 15 * 60_000;
// 失败计数要随时间衰减：否则管理员输错几次后，隔几天再错一次仍按旧的 2^n 退避，
// 反向代理/共享出口下还可能把整个出口长期锁死（2026-11-03 第五轮复审 A1）。
const LOGIN_FAILURE_DECAY_MS = 30 * 60_000;
// 全局失败软上限：per-IP 退避挡不住大子网/分布式轮换源（IPv6 下换 IP 近乎零成本），
// 与 IP 无关地记一个总量，异常量级（>1000 次/小时）打告警日志供运维侧发现（2026-10-06 复审 P3）。
const LOGIN_GLOBAL_FAIL_ALERT = 1000;
let loginGlobalFails = 0;
let loginGlobalWindowAt = 0;
let loginGlobalAlerted = false;
// 查询串令牌只留给这些路径（EventSource 发不了自定义头）；登录走 /api/login 的 body。
// 用集合而不是 `pathname === '…'` 字面量判定：console-routes-migrated 的防回退断言
// 禁止 if 链形态的路由判定，路径判定一律收口到这里（2026-10-06 复审 P3）。
const QUERY_TOKEN_PATHS = new Set(['/api/events']);

// ── 反代地址与客户端 IP（登录限流 / Cookie Secure）────────────────────────
// 只有 TCP 对端命中 server.trustedProxies 时才采信转发头。**绝不**用转发头做鉴权或
// loopback 判定（isLoopbackRemote 仍只看 socket），避免伪造 XFF 绕过本机限制。
function normalizeIp(raw) {
  let value = String(raw || '').trim();
  if (value.startsWith('::ffff:')) value = value.slice(7);
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1);
  const zone = value.indexOf('%');
  if (zone > 0) value = value.slice(0, zone);
  return value.toLowerCase();
}

function ipv4ToInt(value) {
  const parts = String(value).split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const part of parts) {
    const num = Number(part);
    if (!Number.isInteger(num) || num < 0 || num > 255) return null;
    n = (n * 256) + num;
  }
  return n;
}

function ipMatchesRule(ip, rule) {
  const target = normalizeIp(rule);
  if (!target) return false;
  if (!target.includes('/')) return ip === target;
  // 严格解析：空前缀（"10.0.0.0/"）不能被 Number('')=0 当成 /0（那会让所有 IPv4 变成可信代理）。
  const cidr = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(target);
  if (!cidr) return false;
  const bits = Number(cidr[5]);
  const ipInt = ipv4ToInt(ip);
  const baseInt = ipv4ToInt(cidr.slice(1, 5).join('.'));
  if (ipInt === null || baseInt === null || !Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  const mask = bits === 0 ? 0 : (0xFFFFFFFF << (32 - bits)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

function isTrustedProxy(req) {
  const list = (peekInitializedConfig() ?? getConfig())?.server?.trustedProxies;
  if (!Array.isArray(list) || !list.length) return false;
  const peer = normalizeIp(req.socket?.remoteAddress);
  return Boolean(peer) && list.some((rule) => ipMatchesRule(peer, rule));
}

function forwardedClientIp(req) {
  const chain = String(req.headers['x-forwarded-for'] || '')
    .split(',').map((item) => normalizeIp(item)).filter(Boolean);
  // 只认 X-Forwarded-For：X-Real-IP 常被代理原样透传，客户端可直接伪造。
  // 代理未设置 XFF 时限流退化为按代理地址计数（安全侧的可用性降级，不是绕过）。
  if (!chain.length) return '';
  // 从右往左跳过可信反代，取第一个**非可信**地址：
  // - 单级 nginx（$proxy_add_x_forwarded_for 追加）：最右就是真实客户端；
  // - 多级代理（CDN → nginx）：最右是中间代理，必须按 trustedProxies 继续往左剥，
  //   否则所有访客共用一个限流桶；
  // - 客户端自带的伪造段在最左边，不会被选中。
  const rules = (peekInitializedConfig() ?? getConfig())?.server?.trustedProxies;
  const trusted = Array.isArray(rules) ? rules : [];
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    if (!trusted.some((rule) => ipMatchesRule(chain[i], rule))) return chain[i];
  }
  // 所有跳都落在 trustedProxies 里（把客户端网段也配进来的典型错误）：
  // 退回最右（反代追加的那一段），至少不采用最左的客户端可伪造值。
  return chain[chain.length - 1];
}

function clientIpForThrottle(req) {
  const peer = normalizeIp(req.socket?.remoteAddress) || 'unknown';
  if (!isTrustedProxy(req)) return peer;
  return forwardedClientIp(req) || peer;
}

function requestIsSecure(req) {
  if (req.socket?.encrypted === true) return true;
  if (!isTrustedProxy(req)) return false;
  // 同样取最后一跳（可信反代追加的那一段）。
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',').map((v) => v.trim()).filter(Boolean);
  return String(proto[proto.length - 1] || '').toLowerCase() === 'https';
}

const loginThrottle = new Map();
function loginGate(req) {
  const key = clientIpForThrottle(req);
  // 原"超 4096 整体 clear()"会把还在生效期的锁定一起清掉（攻击者灌满 map 即解锁自己）。
  // 改为先逐出非锁定条目，仍超限再按最旧逐出 —— 最坏也只是个别旧锁提前释放，不会全军覆没。
  if (loginThrottle.size > 4096) {
    const now = Date.now();
    for (const [k, v] of loginThrottle) {
      if (v.blockedUntil <= now) loginThrottle.delete(k);
    }
    for (const k of loginThrottle.keys()) {
      if (loginThrottle.size <= 4096) break;
      loginThrottle.delete(k);
    }
  }
  const entry = loginThrottle.get(key);
  if (entry && entry.blockedUntil > Date.now()) {
    return { ok: false, retryAfterSec: Math.ceil((entry.blockedUntil - Date.now()) / 1000) };
  }
  return {
    ok: true,
    fail() {
      const now = Date.now();
      if (now - loginGlobalWindowAt > 3_600_000) {
        loginGlobalWindowAt = now;
        loginGlobalFails = 0;
        loginGlobalAlerted = false;
      }
      loginGlobalFails += 1;
      if (loginGlobalFails === LOGIN_GLOBAL_FAIL_ALERT && !loginGlobalAlerted) {
        loginGlobalAlerted = true;
        console.error(`[console] 登录失败已达 ${LOGIN_GLOBAL_FAIL_ALERT} 次/小时（与源 IP 无关的全局计数），疑似针对令牌的暴力猜测，请检查访问来源`);
      }
      const e = loginThrottle.get(key) || { failures: 0, blockedUntil: 0, lastFailureAt: 0 };
      if (e.lastFailureAt && now - e.lastFailureAt > LOGIN_FAILURE_DECAY_MS) {
        e.failures = 0;
        e.blockedUntil = 0;
      }
      e.failures += 1;
      e.lastFailureAt = now;
      if (e.failures >= LOGIN_MAX_FAILURES) {
        e.blockedUntil = Date.now() + Math.min(
          LOGIN_BACKOFF_BASE_MS * 2 ** (e.failures - LOGIN_MAX_FAILURES),
          LOGIN_BACKOFF_MAX_MS
        );
      }
      loginThrottle.set(key, e);
    },
    clear() { loginThrottle.delete(key); }
  };
}

export {
  QUERY_TOKEN_PATHS, allowed, loginGate, requestIsSecure, sameSecret
};
