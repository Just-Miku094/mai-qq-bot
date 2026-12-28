import crypto from 'node:crypto';
import { dailyWriterView } from '../core/daily-writer.js';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import { appendAudit } from '../core/audit-log.js';
import {
  DATA_DIR, asrApiKey, asrAvailable, asrConfigured, asrKeyHost, asrKeySlots, asrKeySource, asrLocalBin,
  asrLocalModel, asrSecretId, asrSecretKey, findWhisperBinSync, getConfig, peekInitializedConfig, imageGenAvailable, imageGenKeyHosts
} from '../core/config.js';
import { redactText } from '../core/redact.js';
import { isContainerRuntime } from '../core/runtime.js';
import { sanitizeConfigSecrets } from '../core/secret-keys.js';
import { imageGenKeyStale } from '../llm/image-gen.js';
import { ttsKeyServices, ttsServiceOf } from '../llm/tts-presets.js';
import { QUERY_TOKEN_PATHS, loginGate, requestIsSecure, sameSecret } from './http-auth.js';
import { createMetrics } from './metrics.js';
import { createRouter } from './router.js';
import { UI_DIR, URL_TOKENIZED, assetToken, rewriteAssetUrls } from './static-assets.js';
import { registerStorageRoutes } from './storage.js';

/**
 * 写进 console-access.txt 的"可点击地址"：监听地址是通配地址时给 127.0.0.1，
 * IPv6 字面量要加方括号（http://::1:3210 不是合法 URL）。
 */
function consoleUrlHost(host) {
  const value = String(host || '').trim();
  if (!value || value === '0.0.0.0' || value === '::' || value === '::0') return '127.0.0.1';
  if (value.includes(':') && !value.startsWith('[')) return `[${value}]`;
  return value;
}

function createConsoleHttp({
  isStopping, getIncidentPilot, log, managedAsrExists, sessions
}) {
  // ── HTTP API ──
  // 键序无关的深比较（序列化前把对象键排序）：判断"客户端提交的这份"与"服务端那份"
  // 是不是同一份东西 —— 掩码语义要用（脱敏视图原样回传 = 用户没动过）。
  const stableJson = (value) => {
    const seen = new WeakSet();
    const norm = (x) => {
      if (x === null || typeof x !== 'object') return x;
      if (seen.has(x)) return undefined;
      seen.add(x);
      if (Array.isArray(x)) return x.map(norm);
      const out = {};
      for (const k of Object.keys(x).sort()) out[k] = norm(x[k]);
      return out;
    };
    try { return JSON.stringify(norm(value)); } catch { return null; }
  };
  const httpTasks = new Set();
  const server = http.createServer((req, res) => {
    // 停服第一步就拒绝新请求：否则停服窗口内到达的配置/插件写请求可能在
    // pluginRegistry.stop() 之后又触发 reconfigure，把插件子进程重新拉起来。
    if (isStopping() || !peekInitializedConfig()) {
      try {
        res.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-store', connection: 'close' });
        res.end(JSON.stringify({ error: '服务正在停止' }));
      } catch { /* 连接已断 */ }
      return;
    }
    const task = handleHttp(req, res).catch((error) => {
      // 4xx 是用户输入/权限问题，不是服务端异常：不要写入异常面板，否则每次输错
      // 管理员 QQ/非法 JSON 都会变成一条 error incident。
      if (!(Number(error?.httpStatus) >= 400 && Number(error?.httpStatus) < 500)) {
        getIncidentPilot()?.capture(error, {
          source: 'http',
          category: 'http',
          severity: 'error',
          details: { method: req.method || '', pathname: String(req.url || '').split('?')[0] }
        });
      }
      log('[http] 处理出错:', error?.message ?? error);
      try {
        res.writeHead(error?.httpStatus || 500, { 'content-type': 'application/json' });
        // 错误原文可能带内部路径/compose 目录/上游响应：出控制台前过一道脱敏并截断（2026-10-10 审查）
        res.end(JSON.stringify({ error: redactText(String(error?.message ?? error), 400) }));
      } catch { /* ignore */ }
    });
    httpTasks.add(task);
    const done = () => httpTasks.delete(task);
    task.then(done, done);
  });

  function json(res, code, data) {
    const safeData = (code >= 400 && data && typeof data === 'object' && !Array.isArray(data) && typeof data.error === 'string')
      ? { ...data, error: redactText(data.error, 400) }
      : data;
    // gzip（2026-10-02）：sessions 全量约 1.4MB、经隧道裸传要 3.4 秒 —— 而控制台每次
    // 初始化都拉它，这是"每个页面加载好几秒"的主因。JSON 压缩率约 10 倍，超过 1KB 就压；
    // 压缩失败退化成明文（客户端照样能读）。客户端没带 Accept-Encoding: gzip 就不压。
    const body = Buffer.from(JSON.stringify(safeData));
    const headers = {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      vary: 'Accept-Encoding'
    };
    const accept = String(res.req?.headers?.['accept-encoding'] || '').toLowerCase();
    // gzip 协商：忽略大小写、显式 q=0 视为拒绝（RFC 9110 最小正确子集，
    // 覆盖浏览器与常见代理的实际写法）。
    const gzipWanted = /(^|[\s,])gzip([\s,;]|$)/.test(accept)
      && !/gzip\s*;\s*q=0(?:\.0*)?\s*(?:,|$)/.test(accept);
    if (body.length >= 1024 && gzipWanted) {
      zlib.gzip(body, (error, packed) => {
        // 防御：回调可能晚于连接生命周期（客户端断开属安全 no-op；headers 已被
        // 兜底处理器写过时再 writeHead 会抛 —— 回调里的异常没人接得住，故先检查）。
        if (res.headersSent || res.destroyed) return;
        if (error) {
          res.writeHead(code, { ...headers, 'content-length': body.length });
          res.end(body);
          return;
        }
        res.writeHead(code, { ...headers, 'content-encoding': 'gzip', 'content-length': packed.length });
        res.end(packed);
      });
      return;
    }
    res.writeHead(code, { ...headers, 'content-length': body.length });
    res.end(body);
  }

  async function readBody(req, maxBytes = 2 * 1024 * 1024) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > maxBytes) {
        throw Object.assign(new Error('请求体过大'), { httpStatus: 413 });
      }
      chunks.push(chunk);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    if (!text) return {};
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw Object.assign(new Error('请求体不是合法 JSON'), { httpStatus: 400 });
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw Object.assign(new Error('请求体必须是 JSON 对象'), { httpStatus: 400 });
    }
    return parsed;
  }

  // 「无令牌 = 仅本机」的本机判定必须看 TCP 对端（req.socket.remoteAddress），不能只看 Host 头：
  // Host 是客户端随便填的，0.0.0.0 暴露面下伪造 `Host: 127.0.0.1` 就能冒充本机
  //（2026-10-06 复审：server.__replace__ 清空令牌后，监听仍是 0.0.0.0，靠 Host 头判本机即免鉴权）。
  function isLoopbackRemote(req) {
    let remote = String(req.socket?.remoteAddress || '');
    if (!remote) return false;
    // 同机反向代理（如 BT 面板的 nginx 部署形态）对端也是 127.0.0.1，"仅本机"前提不成立。
    // 只要出现转发头就说明请求不是从本机直连来的，无令牌模式一律 fail-closed（要求令牌）。
    // SSH 隧道（console-tunnel / ops console）不注入这些头，免密体验不受影响（2026-10-07 复审）。
    if (req.headers?.['x-forwarded-for'] || req.headers?.['x-real-ip'] || req.headers?.forwarded) return false;
    if (remote.startsWith('::ffff:')) remote = remote.slice('::ffff:'.length);   // IPv4-mapped
    return remote === '::1' || remote.startsWith('127.');
  }

  // 套接字只在 start() 里绑定一次，不随配置重绑 —— 运行期的真实暴露面以这里记的为准，
  // updateConfig 的"非回环必须有令牌"校验不能只看配置里的 host（配置改成 127.0.0.1 校验就过了，
  // 监听却还开着 0.0.0.0）。'' 表示尚未绑定（测试直连路由的场景）。
  let boundServerHost = '';

  function authorize(req) {
    const token = String(peekInitializedConfig()?.server?.token ?? '');
    const origin = String(req.headers.origin || '');
    if (origin && origin !== `http://${req.headers.host}` && origin !== `https://${req.headers.host}`) return false;
    if (!token) {
      return isLoopbackRemote(req)
        && /^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(req.headers.host || '');
    }
    const gate = loginGate(req);
    if (!gate.ok) {
      req.authRetryAfterSec = gate.retryAfterSec;
      return false;
    }
    const url = new URL(req.url, 'http://127.0.0.1');
    const cookie = String(req.headers.cookie || '').split(';').map((v) => v.trim())
      .find((v) => v.startsWith('qq_agent_token='));
    const hdrTok = req.headers['x-console-token'];
    const qryTok = QUERY_TOKEN_PATHS.has(url.pathname) ? url.searchParams.get('token') : null;
    const ckTok = cookie?.slice('qq_agent_token='.length);
    const ok = sameSecret(hdrTok, token)
      || (QUERY_TOKEN_PATHS.has(url.pathname) && sameSecret(qryTok, token))
      || sameSecret(ckTok, encodeURIComponent(token));
    if (ok) {
      gate.clear();
      return true;
    }
    // 只有真正携带了错误凭据的请求才记入失败退避（页面初始无令牌探测不误伤锁定）。
    if (hdrTok || qryTok || ckTok) gate.fail();
    return false;
  }

  function setConsoleCookie(req, res, token) {
    res.setHeader('set-cookie',
      // 本地改动：加 Max-Age，避免关掉浏览器就要重新输令牌。
      // HTTPS（直连或可信反代 x-forwarded-proto: https）下加 Secure，避免明文链路发 Cookie。
      `qq_agent_token=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000`
      + (requestIsSecure(req) ? '; Secure' : ''));
  }

  function writeConsoleAccess(token) {
    const file = path.join(DATA_DIR, 'console-access.txt');
    const tmp = `${file}.${process.pid}.tmp`;
    const cfg = getConfig();
    fs.writeFileSync(tmp,
      `QQ Agent Linux\nURL: http://${consoleUrlHost(cfg.server.host)}:${cfg.server.port}\nToken: ${token}\nMode: ${cfg.runtime.mode}\n`,
      { mode: 0o600 });
    fs.renameSync(tmp, file);
    fs.chmodSync(file, 0o600);
  }

  // ── 配置脱敏 ─────────────────────────────────────────────────────────────
  // 判定与实现已迁出到 src/core/secret-keys.js（#5/#6 共同前置：控制台脱敏与审计脱敏
  // 共用同一份模式表）。保留原名做薄包装，调用点不动。
  const sanitizeConfig = sanitizeConfigSecrets;

  // ── ASR 的运行时结论 ─────────────────────────────────────────────────────
  /**
   * /api/config 里 asr 那节附带的"服务端结论"：是否配齐/可用、Key 的来源与归属、
   * 本机转写实际会用哪个二进制与模型。
   * GET 与 POST 必须走同一处：只挂给 GET 的话，保存接口回给界面的是"打开设置页那一刻"的
   * 陈旧副本 —— 刚存好合法配置却显示"没配好"，该报警时（换了服务/地址）又不报警（2026-09-26 审查）。
   */
  function asrStatusOf(cfgNow) {
    return {
      configured: asrConfigured(cfgNow),
      available: asrAvailable(cfgNow),
      keySource: asrKeySource(cfgNow),
      // 归属：界面据此判断"这把 Key/Secret 是不是当前这家的"，不匹配就不能显示成"已填"
      keyProvider: String(cfgNow?.asr?.apiKeyProvider || ''),
      keyHost: asrKeyHost(cfgNow),
      keyUsable: asrApiKey(cfgNow) !== '',
      secretIdProvider: String(cfgNow?.asr?.secretIdProvider || ''),
      secretIdUsable: asrSecretId(cfgNow) !== '',
      secretKeyProvider: String(cfgNow?.asr?.secretKeyProvider || ''),
      secretKeyUsable: asrSecretKey(cfgNow) !== '',
      // 「哪几家（槽位）存过凭据、存的是哪几项」的布尔口径（不下发明文）：
      // 界面切换服务预设时据此显示掩码/留空（存过 → 掩码、没存过 → 空白等填）
      keySlots: asrKeySlots(cfgNow?.asr),
      // 本机转写用哪个二进制/模型（配置>环境变量>自动找到）——让"装没装、会用哪个"看得见
      localBinResolved: asrLocalBin(cfgNow),
      localModelResolved: asrLocalModel(cfgNow),
      // 托管目录里还有东西吗？删除按钮只看这个 —— 避免"本机可用但没有任何托管文件"
      // （例如 whisper-cli 装在 PATH 里）时按钮点了什么也没删、还退不出去（审查意见）
      localManagedExists: managedAsrExists(),
      // "装好了没"要真去验：配置里写得再像也不等于文件在（审查意见）。
      // 界面拿这个决定按钮文案，跟 asrAvailable() 的口径保持一致。
      localInstalled: Boolean(findWhisperBinSync(cfgNow))
        && String(asrLocalModel(cfgNow)) !== ''
        && (() => { try { return fs.existsSync(asrLocalModel(cfgNow)); } catch { return false; } })()
    };
  }

  /** 脱敏后的配置 + asr 的运行时结论（GET 与 POST 共用，界面拿到的永远是最新结论）。 */
  function safeConfigWithAsrStatus(cfgNow) {
    const safe = sanitizeConfig(cfgNow);
    // 容器标记来自运行环境，不是用户配置，所以不落盘、每次响应现算。
    // 控制台据此禁用"立即更新"、协议端一键更新等只对 systemd 部署有意义的操作。
    safe.runtime = {
      ...(safe.runtime || {}),
      dailyWriter: dailyWriterView(cfgNow),
      container: isContainerRuntime(),
      updateManagedBy: isContainerRuntime() ? 'docker' : 'systemd'
    };
    safe.asr = { ...(safe.asr || {}), ...asrStatusOf(cfgNow) };
    // tts 的 Key 被 sanitize 删掉了，用派生标志告诉界面"哪几家已存"（按供应商显示掩码）
    safe.tts = {
      ...(safe.tts || {}),
      keyServices: ttsKeyServices(cfgNow.tts),
      hasApiKey: Boolean(cfgNow.tts?.apiKey || Object.keys(cfgNow.tts?.keys || {}).length),
      currentService: ttsServiceOf(cfgNow.tts)?.id || ''
    };
    // imageGen 的 Key 同样被 sanitize 删掉了：给界面一个"存过没有"的派生标志
    // （hasApiKey 由 walk 自动生成，这里的 available 是"能不能真的画"）
    // keyHost/keyStale 必须显式补：字段名含 apikey，会被 secret-keys 的模式当密钥删掉，
    // 而界面要靠它说明"存过的 Key 不是给这个地址的，换个地址要重填"。
    safe.imageGen = {
      ...(safe.imageGen || {}),
      available: imageGenAvailable(cfgNow),
      keyHost: String(cfgNow.imageGen?.apiKeyHost || ''),
      keyStale: imageGenKeyStale(cfgNow.imageGen, cfgNow.api),
      // 「哪几家（主机）存过 Key」的布尔口径（不下发明文）：界面切换预设时据此显示掩码/留空
      keyHosts: imageGenKeyHosts(cfgNow.imageGen)
    };
    // 兜底 Key 同样被 sanitize 删除；keyHost 是真身 apiKeyHost 的视图别名，
    // 界面据此提示"换地址后这把 Key 不属于这里、要重填"。
    safe.api = {
      ...(safe.api || {}),
      fallback: {
        ...(safe.api?.fallback || {}),
        keyHost: String(cfgNow.api?.fallback?.apiKeyHost || '')
      }
    };
    delete safe.api.fallback.hasApiKeyHost;
    return safe;
  }

  // ── 明文密钥端点守卫 ────────────────────────────────────────────────────
  /**
   * 这是本地单机程序，控制台就在本机浏览器打开，「显示密钥」是用户自己的操作，
   * 不该被禁用。真正的风险来自**外部网页**冒用浏览器读 127.0.0.1（CSRF /
   * DNS rebinding）—— 所以防线应当是「校验请求来源」，而不是砍掉本地功能。
   *
   * 放行条件（任一）：
   *   1. 配置了 server.token 且请求带上了它（远程/多用户场景）
   *   2. 请求来自本机控制台：Origin/Referer 指向本服务，或带 x-console-token 头
   */
  function keyEndpointAllowed(req) {
    const token = String(peekInitializedConfig()?.server?.token ?? '');
    if (token && authorize(req)) return true;
    if (token) {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (sameSecret(req.headers['x-console-token'], token)
        || (QUERY_TOKEN_PATHS.has(url.pathname) && sameSecret(url.searchParams.get('token'), token))) return true;
    }
    // 带自定义头 → 不可能是简单跨站请求（需 CORS 预检通过才能发出）；
    // 但还要求请求真来自本机（remoteAddress 回环 + Host 口径保留）：否则"控制台暴露到公网
    // 且没设令牌"时，伪造 `Host: 127.0.0.1` 就能带着任意 x-console-token 读明文密钥。
    const host = String(req.headers.host ?? '');
    if (req.headers['x-console-token'] && isLoopbackRemote(req)
      && /^(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(host)) return true;

    const origin = String(req.headers.origin ?? '');
    const referer = String(req.headers.referer ?? '');
    // 与上面 x-console-token 分支、authorize 同一口径（端口可选）：config 校验允许 host='::1'，
    // 漏了 [::1] 时 IPv6 回环部署在这里会一直 403；80 端口部署的 Host 也不带端口。
    const isLoopbackHost = /^(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(host);
    if (!isLoopbackHost || !isLoopbackRemote(req)) return false;
    if (origin) return origin === `http://${host}`;
    if (referer) return referer.startsWith(`http://${host}/`);
    return true;   // 地址栏直连等无来源请求，无法进一步区分
  }

  /**
   * 已保存的 Key 只允许发往配置里已知的地址。
   * 目的只是不让"随手填个地址点测试"把已保存的 Key 送出去，**它不构成安全边界**：
   * 控制台令牌本身就是完全管理凭据，持有令牌的人可以直接从 /api/api-key 等端点读到明文
   * Key（见 keyEndpointAllowed 的第一条分支：令牌通过即放行）；也可以先 POST /api/providers
   * 把自己的地址注册进来，再走这个回退。前端正常流程都显式传 Key，只有"测试当前配置的
   * provider"会用到回退，而那个地址本来就等于配置里的值。
   */
  function storedKeyAllowedFor(cfgNow, baseUrl) {
    const norm = (v) => String(v || '').trim().replace(/\/+$/, '').toLowerCase();
    const target = norm(baseUrl);
    if (!target) return true;   // 没给地址 = 用配置里的那个
    const known = [
      norm(cfgNow.api?.baseUrl),
      ...(cfgNow.providers || []).map((p) => norm(p?.baseURL))
    ].filter(Boolean);
    return known.includes(target);
  }

  /**
   * 提供商对象脱敏：去掉明文 apiKey，只留 hasKey。
   * upsertProvider / addModelsToProvider / removeModelFromProvider 的返回值都带
   * 明文 key（来自 withResolvedKey），不能直接 json 给前端。
   */
  function sanitizeProvider(p) {
    if (!p || typeof p !== 'object') return p;
    const { apiKey, ...rest } = p;
    return { ...rest, apiKey: '', hasKey: Boolean(String(apiKey ?? '').trim()) };
  }

  // ── 路由表（改进方案 #2；迁移方式：加壳并行，搬走即删原分支）──
  // 第一批：三个 auth:false 例外 + SSE（/healthz、/api/login、/api/events）。
  // ── 审计（#5）────────────────────────────────────────────────────────────
  // 写接口留痕（方案 #5，落盘见 core/audit-log.js）：全程旁路 —— 写失败只 warn，
  // 绝不影响响应。before/after 由调用方给，脱敏与截断在 core 里统一做。
  const tokenFpOf = (token) => (token
    ? crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 8)
    : '');

  function auditWrite(action, target, extra = {}) {
    const req = extra.req || null;
    appendAudit({
      action,
      target,
      ip: req?.socket?.remoteAddress || '',
      fwd: String(req?.headers?.['x-forwarded-for'] || ''),
      ua: String(req?.headers?.['user-agent'] || ''),
      tokenFp: String(req?.consoleTokenFp ?? ''),
      before: extra.before,
      after: extra.after,
      changed: extra.changed,
      ok: extra.ok !== false,
      error: extra.error ? String(extra.error) : ''
    });
  }

  const metrics = createMetrics();
  const router = createRouter({
    authorize,
    json,
    keyEndpointAllowed,
    metrics,
    // 审计（#5）：鉴权成功后由 router 记下本次凭据指纹（sha256 前 8 位），写接口埋点直接
    // 读 req.consoleTokenFp —— 与鉴权同一次取值，不在每个埋点里各自重算。
    tokenFp: () => tokenFpOf(peekInitializedConfig()?.server?.token)
  });
  // 存储占用接口（/api/storage、/api/storage/compress）。按领域拆在 console/storage.js，
  // 这里只注册，不再往本文件里加 handler。
  registerStorageRoutes(router, { json, sessions });

  async function handleHttp(req, res) {
    // 全部 API 路由都在路由表里；未命中的 /api/ 由表的 fallthrough 回 404（文案与旧一致）
    if (await router.handle(req, res)) return;
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;

    // 静态 UI
    if (req.method === 'GET') {
      // 路径穿越防护：
      // 旧实现 file.replace(/\.\./g,'') 只删字面 ".." —— "/....//" 删完仍还原出 ".."，
      // 且 startsWith 校验在 path.join 之后做（顺序颠倒），形同虚设。
      // 正确做法：先 URL 解码 → 规范化 → 拼接 → 用 path.relative 判断跳出界。
      let decoded;
      try {
        decoded = decodeURIComponent(pathname === '/' ? '/index.html' : pathname);
      } catch {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Bad Request');
        return;
      }
      // 去掉前导斜杠后按 / 与 \ 切段，逐段校验
      const segs = decoded.replace(/^([/\\])+/, '').split(/[/\\]+/);
      // 逐段过滤：拒绝空段、"."、".."、以及任何含控制字符的段
      let blocked = false;
      const clean = [];
      for (const seg of segs) {
        if (seg === '' || seg === '.') continue;      // 空段/当前目录，忽略
        if (seg === '..') { blocked = true; break; }  // 任何 .. 直接拒绝，不做消解
        if (/[\x00-\x1f]/.test(seg)) { blocked = true; break; }
        clean.push(seg);
      }
      if (blocked || clean.length === 0) {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }
      const fullPath = path.join(UI_DIR, ...clean);
      // 二次校验：解析后的路径必须仍在 UI_DIR 内
      const relCheck = path.relative(UI_DIR, fullPath);
      if (relCheck === '' || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }
      try {
        const stat = fs.statSync(fullPath);
        const ext = path.extname(fullPath);
        const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };
        let body = fs.readFileSync(fullPath);
        let etag;
        let cacheControl = 'no-cache';
        const askedToken = new URL(req.url, 'http://127.0.0.1').searchParams.get('v') || '';
        if (ext === '.html') {
          // 下发的 HTML 里把自家脚本/样式换成带**内容哈希**的 URL；ETag 取改写后的字节 ——
          // 这样"某个脚本变了、HTML 自己没变"也会换 ETag，浏览器不会攥着旧 HTML 里的旧令牌不放。
          body = Buffer.from(rewriteAssetUrls(body.toString('utf8')));
          etag = `W/"${crypto.createHash('sha256').update(body).digest('hex').slice(0, 16)}"`;
        } else {
          const token = assetToken(fullPath);
          if (URL_TOKENIZED.has(ext) && askedToken && askedToken === token) {
            // 令牌对得上 = 这个 URL 的内容是不可变的：长缓存，别再回源。
            cacheControl = 'public, max-age=31536000, immutable';
            etag = `"${token}"`;   // 强 ETag（内容哈希）
          } else {
            // 其余情况回源校验：内容哈希做强 ETag，cache-control 保持 no-cache；js 永远走这一支。
            etag = `"${token}"`;
          }
        }
        // 真 304：此前只发了 ETag/Last-Modified 却从不判 If-None-Match，于是 no-cache 强制回源
        // 而每次都是 200 + 全文 —— 实测每开一次控制台就把 30 个脚本整个重下一遍。
        // HTML 只认 If-None-Match（它的 ETag 是改写后内容的哈希）；其余文件两种校验都认。
        const inm = String(req.headers['if-none-match'] || '');
        const matched = inm
          ? inm.split(',').some((t) => t.trim() === etag || t.trim() === `W/${etag}` || `W/${t.trim()}` === etag)
          : (ext !== '.html' && String(req.headers['if-modified-since'] || '') !== ''
            && Date.parse(req.headers['if-modified-since']) >= Math.floor(stat.mtimeMs / 1000) * 1000);
        const securityHeaders = {
          // 控制台可被本机无令牌模式打开：禁止被第三方页面 iframe 嵌入，防点击劫持。
          'x-frame-options': 'DENY',
          'content-security-policy': "frame-ancestors 'none'",
          'referrer-policy': 'no-referrer'
        };
        if (matched) {
          // 304 也要带安全头：否则升级前缓存过 index.html 的浏览器会一直复用旧响应，防护不生效。
          res.writeHead(304, { ...securityHeaders, etag, 'cache-control': cacheControl });
          res.end();
          return;
        }
        res.writeHead(200, {
          'content-type': types[ext] ?? 'application/octet-stream',
          'cache-control': cacheControl,
          ...securityHeaders,
          etag,
          'last-modified': stat.mtime.toUTCString()
        });
        res.end(body);
        return;
      } catch {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
    }

    res.writeHead(404);
    res.end();
  }

  const getBoundServerHost = () => boundServerHost;
  function setBoundServerHost(host) { boundServerHost = host; }

  return {
    server, httpTasks, router, metrics, stableJson, json, readBody, setConsoleCookie, writeConsoleAccess,
    safeConfigWithAsrStatus, keyEndpointAllowed, storedKeyAllowedFor, sanitizeProvider, tokenFpOf,
    auditWrite, getBoundServerHost, setBoundServerHost
  };
}

export {
  createConsoleHttp
};
