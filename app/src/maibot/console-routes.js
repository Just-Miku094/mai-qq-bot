// MaiBot 融合功能的控制台路由：语感/黑话学习、心流状态、事实核验开关与 ACP 通道自检。
// 从 console/app.js 搬出（原 /api/style-distill* 与 /api/maibot/status 逻辑一字未改），
// 并新增 ACP 登录状态与一键连通性测试。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { acpChatCompletion, normalizeAcpConfig } from './acp-client.js';
import { defaultAcpAccess } from './acp-access.js';
import { defaultAcpSessionPool, getAcpSessionPoolStats } from './acp-session-pool.js';
import { closeWarmAcpPool, getWarmAcpPoolStats } from './acp-warm-pool.js';
import { getCognitiveRouterStats } from './cognitive-router.js';
import {
  defaultProQuotaRadar,
  inspectAgyDiskUsage,
  pruneStaleAgyArtifacts
} from './pro-quota-radar.js';

export function bindProTurboRuntime(heartFlow) {
  heartFlow?.vitality?.setUpstreamQuotaProvider?.(() => defaultProQuotaRadar.getUsable());
}

export function startProTurboRuntime(getConfigFn) {
  // 单独跑 node --test 时可能没有通过测试启动脚本重定向 HOME。
  const inTest = process.env.NODE_TEST_CONTEXT || process.execArgv.some((arg) => arg.startsWith('--test'));
  // 查询只信任已生效的本机配置，忽略刷新请求中的路径、参数或环境变量。
  defaultProQuotaRadar.getUsageCommand = inTest ? null : () => {
    const api = getConfigFn?.()?.api;
    if (api?.apiFormat !== 'acp' || api.acp?.remoteCwd) return '';
    return normalizeAcpConfig(api).command;
  };
  if (!inTest && process.env.QQ_AGENT_SKIP_ACP_AUTO_PRUNE !== '1') {
    defaultProQuotaRadar.startBackgroundLoop({
      getActiveSessionIds: () => defaultAcpSessionPool.activeSessionIds()
    });
  }
  // 不在服务启动时预热模型。真正的对话按需建立 ACP 连接。
}

export async function stopProTurboRuntime() {
  defaultProQuotaRadar.getUsageCommand = null;
  defaultProQuotaRadar.stopBackgroundLoop();
  await closeWarmAcpPool();
}

function voiceSummaryOf(cfg = {}) {
  const tts = cfg?.tts && typeof cfg.tts === 'object' ? cfg.tts : {};
  return {
    enabled: Boolean(tts.enabled && tts.baseUrl),
    provider: String(tts.provider || 'fish'),
    model: String(tts.model || 's3-pro-free'),
    maxPerHour: Number(tts.maxPerHour) || 80,
    maxPerHourPerChat: Number(tts.maxPerHourPerChat) || 24
  };
}

/** 0ms 同步投影：供 /api/status 高频轮询携带双周期配额、温驻池、路由与语音限额，不阻塞请求。 */
export function getFastProTurboSummary(cfg = {}) {
  const isAcp = String(cfg?.api?.apiFormat || '') === 'acp';
  const quota = defaultProQuotaRadar.getCached();
  return {
    isAcp,
    acpHold: defaultAcpAccess.status(),
    quota,
    router: getCognitiveRouterStats(),
    warmPool: getWarmAcpPoolStats(),
    voice: voiceSummaryOf(cfg)
  };
}

const ACP_ALLOWED_BASENAMES = new Set(['agy', 'agy.exe', 'dsh', 'ssh']);
const UNTRUSTED = { error: '请求来源不被信任，已拒绝。' };

let acpTestRunning = false;

/** 登录由官方 CLI 管理。状态页仅检查可执行程序，不读取用户凭据。 */
export function acpStatusOf(cfg) {
  const api = cfg?.api || {};
  const acp = normalizeAcpConfig(api);
  let commandExists = false;
  try { commandExists = fs.existsSync(acp.command); } catch { commandExists = false; }
  return {
    active: String(api.apiFormat || '') === 'acp',
    command: acp.command,
    commandExists,
    model: acp.model,
    freshSession: acp.freshSession,
    sessionIdleMinutes: acp.sessionIdleMinutes,
    sessionMaxTurns: acp.sessionMaxTurns,
    coldHeavyIdleMinutes: acp.coldHeavyIdleMinutes,
    coldHeavyTokens: acp.coldHeavyTokens,
    sessionPool: getAcpSessionPoolStats(),
    timeoutMs: acp.timeoutMs
  };
}

/** 校验手测请求里的 acp 覆盖项；返回 { acp } 或 { error }。 */
export function sanitizeAcpTestOverride(body, baseApi = {}) {
  const raw = (body?.acp && typeof body.acp === 'object' && !Array.isArray(body.acp)) ? body.acp : {};
  const base = normalizeAcpConfig(baseApi);
  const command = String(raw.command ?? base.command).trim();
  if (!path.isAbsolute(command)) return { error: 'command 必须是绝对路径' };
  if (!ACP_ALLOWED_BASENAMES.has(path.basename(command))) {
    return { error: 'command 只允许 agy / dsh / ssh' };
  }
  if (!fs.existsSync(command)) return { error: `找不到可执行文件：${command}` };
  const timeoutMs = Math.min(60000, Math.max(5000, Number(raw.timeoutMs ?? base.timeoutMs) || 60000));
  const model = String(raw.model ?? base.model).trim().slice(0, 80);
  const args = Array.isArray(raw.args) ? raw.args.map((a) => String(a)).slice(0, 12) : base.args;
  return { acp: { command, args, cwd: base.cwd, model, freshSession: true, timeoutMs } };
}

export function registerMaibotRoutes(router, deps) {
  const {
    json, readBody, getConfig, keyEndpointAllowed, store, chatAllowed, resolvePersona,
    styleDistiller, heartFlow, testHome = os.homedir(), acpAccess = defaultAcpAccess
  } = deps;

  // 静默语感蒸馏（shadow / active 控制与预览）
  router.add('GET', '/api/style-distill', async (req, res) => {
    const cfgNow = getConfig();
    const personaNow = resolvePersona(cfgNow, '');
    const sampleChats = store.listChats().filter((ck) => chatAllowed(ck, cfgNow));
    const sampleChat = sampleChats.find((ck) => ck.startsWith('group:')) || sampleChats[0] || '';
    const previewPrompt = styleDistiller.formatForPrompt({
      chatKey: sampleChat,
      personaChangedAt: Number(personaNow?.changedAt) || 0,
      preview: true
    });
    return json(res, 200, {
      ok: true,
      sampleChat,
      status: styleDistiller.status(),
      previewPrompt
    });
  });
  router.add('POST', '/api/style-distill/run', async (req, res) => {
    if (!keyEndpointAllowed(req)) return json(res, 403, UNTRUSTED);
    const body = await readBody(req).catch(() => ({}));
    const result = await styleDistiller.runDistill({ force: body?.force === true, reason: 'manual-api' });
    return json(res, result?.ok === false && !result?.skipped ? 500 : 200, result);
  });
  router.add('POST', '/api/style-distill/config', async (req, res) => {
    if (!keyEndpointAllowed(req)) return json(res, 403, UNTRUSTED);
    const body = await readBody(req).catch(() => ({}));
    try {
      const status = styleDistiller.updateConfig(body);
      return json(res, 200, { ok: true, status });
    } catch (error) {
      return json(res, 400, { ok: false, error: error?.message ?? String(error) });
    }
  });
  router.add('POST', '/api/style-distill/reset', async (req, res) => {
    if (!keyEndpointAllowed(req)) return json(res, 403, UNTRUSTED);
    const body = await readBody(req).catch(() => ({}));
    if (body?.confirm !== true) {
      return json(res, 409, { ok: false, error: '清空语感蒸馏需要 confirm=true' });
    }
    const status = styleDistiller.reset('manual-api', Number(getConfig()?.persona?.changedAt) || 0);
    return json(res, 200, { ok: true, status });
  });

  const buildProTurboStatus = async ({ manual = false } = {}) => {
    const useLiveHome = testHome === os.homedir();
    const quota = !useLiveHome
      ? { available: false, reason: 'isolated_test_home', fetchedAt: 0, gemini: null, claude: null, pace: null }
      : manual && !acpAccess.status() ? await defaultProQuotaRadar.refreshManually() : defaultProQuotaRadar.getCached();
    return {
      isAcp: String(getConfig()?.api?.apiFormat || '') === 'acp',
      acpHold: acpAccess.status(),
      quota,
      router: getCognitiveRouterStats(),
      warmPool: getWarmAcpPoolStats(),
      voice: voiceSummaryOf(getConfig()),
      disk: inspectAgyDiskUsage({ homeDir: testHome }),
      lastHygiene: defaultProQuotaRadar.lastHygiene || null
    };
  };

  router.add('GET', '/api/maibot/status', async (_req, res) => {
    const cfgNow = getConfig();
    return json(res, 200, {
      ok: true,
      apiFormat: cfgNow?.api?.apiFormat || 'openai',
      heartflow: heartFlow.status(),
      learners: styleDistiller.status(),
      factVerifier: { enabled: cfgNow?.maibot?.factVerifier?.enabled !== false },
      acp: acpStatusOf(cfgNow),
      proTurbo: await buildProTurboStatus()
    });
  });

  router.add('POST', '/api/maibot/pro-turbo/refresh', async (req, res) => {
    if (!keyEndpointAllowed(req)) return json(res, 403, UNTRUSTED);
    const body = await readBody(req).catch(() => ({}));
    // 旧版页面可能在打开、恢复可见性或轮询时提交 ifNeeded，统一只读本地缓存。
    const manual = body?.manual === true && body?.ifNeeded !== true;
    const proTurbo = await buildProTurboStatus({ manual });
    const q = proTurbo.quota;
    const ok = Boolean(manual && !proTurbo.acpHold && q?.available && !q.stale && !q.throttled);
    return json(res, 200, { ok, proTurbo, ...(manual ? {} : { code: 'manual_required' }) });
  });

  router.add('POST', '/api/maibot/pro-turbo/prune', async (req, res) => {
    if (!keyEndpointAllowed(req)) return json(res, 403, UNTRUSTED);
    const body = await readBody(req).catch(() => ({}));
    const maxAgeHours = Math.min(720, Math.max(1, Math.round(Number(body?.maxAgeHours) || 24)));
    const result = pruneStaleAgyArtifacts({
      homeDir: testHome,
      activeSessionIds: defaultAcpSessionPool.activeSessionIds(),
      maxAgeHours
    });
    defaultProQuotaRadar.lastHygiene = { ...result, at: Date.now() };
    return json(res, 200, { ok: true, result, disk: inspectAgyDiskUsage({ homeDir: testHome }) });
  });

  router.add('POST', '/api/maibot/acp/resume', async (req, res) => {
    if (!keyEndpointAllowed(req)) return json(res, 403, UNTRUSTED);
    const body = await readBody(req).catch(() => ({}));
    try {
      if (body?.confirm !== true || !acpAccess.resume(body.pausedAt)) {
        return json(res, 409, { ok: false, error: '当前暂停状态已变化或仍在限流，请重新查看。' });
      }
    } catch {
      return json(res, 500, { ok: false, error: '无法清除暂停记录，请检查本机数据目录。' });
    }
    // 只解除本机状态，绝不顺手测试、查额度或重放积压消息。
    return json(res, 200, { ok: true });
  });

  router.add('POST', '/api/maibot/acp/test', async (req, res) => {
    if (!keyEndpointAllowed(req)) return json(res, 403, UNTRUSTED);
    if (acpAccess.status()) return json(res, 409, { ok: false, error: 'ACP 暂停中，未发送测试请求。' });
    const body = await readBody(req).catch(() => ({}));
    const checked = sanitizeAcpTestOverride(body, getConfig()?.api || {});
    if (checked.error) return json(res, 400, { ok: false, error: checked.error });
    if (acpTestRunning) return json(res, 409, { ok: false, error: '已有 ACP 测试正在进行' });
    acpTestRunning = true;
    const startedAt = Date.now();
    try {
      const r = await acpChatCompletion({
        api: { apiFormat: 'acp', model: checked.acp.model, acp: checked.acp },
        messages: [
          { role: 'system', content: '只回复 OK 两个字母。' },
          { role: 'user', content: 'ping' }
        ]
      });
      const reply = String(r?.choices?.[0]?.message?.content || '').slice(0, 60);
      return json(res, 200, { ok: true, reply, latencyMs: Date.now() - startedAt, usage: r?.usage || null });
    } catch (error) {
      return json(res, 200, {
        ok: false,
        latencyMs: Date.now() - startedAt,
        error: String(error?.message ?? error).slice(0, 300)
      });
    } finally {
      acpTestRunning = false;
    }
  });
}
