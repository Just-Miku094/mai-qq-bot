// MaiBot 融合功能的控制台路由：语感/黑话学习、心流状态、事实核验开关与 ACP 通道自检。
// 从 console/app.js 搬出（原 /api/style-distill* 与 /api/maibot/status 逻辑一字未改），
// 并新增 ACP 登录状态与一键连通性测试。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { acpChatCompletion, normalizeAcpConfig } from './acp-client.js';
import { getAcpSessionPoolStats } from './acp-session-pool.js';

const ACP_ALLOWED_BASENAMES = new Set(['agy', 'agy.exe', 'dsh', 'ssh']);
const UNTRUSTED = { error: '请求来源不被信任，已拒绝。' };

let acpTestRunning = false;

/** 读取 agy 登录邮箱：只取邮箱字段，绝不返回任何令牌内容。 */
export function readAgyAccount(home = os.homedir()) {
  const file = path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
  try {
    if (!fs.existsSync(file)) return { loggedIn: false, account: '' };
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const email = String(data?.id_token_email || data?.email || data?.token?.email || '').trim();
    return { loggedIn: true, account: email.slice(0, 120) };
  } catch {
    return { loggedIn: false, account: '' };
  }
}

export function acpStatusOf(cfg, home = os.homedir()) {
  const api = cfg?.api || {};
  const acp = normalizeAcpConfig(api);
  const acct = readAgyAccount(home);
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
    timeoutMs: acp.timeoutMs,
    loggedIn: acct.loggedIn,
    account: acct.account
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
    styleDistiller, heartFlow, testHome = os.homedir()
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

  router.add('GET', '/api/maibot/status', async (_req, res) => {
    const cfgNow = getConfig();
    return json(res, 200, {
      ok: true,
      apiFormat: cfgNow?.api?.apiFormat || 'openai',
      heartflow: heartFlow.status(),
      learners: styleDistiller.status(),
      factVerifier: { enabled: cfgNow?.maibot?.factVerifier?.enabled !== false },
      acp: acpStatusOf(cfgNow, testHome)
    });
  });

  router.add('POST', '/api/maibot/acp/test', async (req, res) => {
    if (!keyEndpointAllowed(req)) return json(res, 403, UNTRUSTED);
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
