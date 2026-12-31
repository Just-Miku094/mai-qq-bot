import { credentialTarget, sameCredentialTarget } from '../core/credential-target.js';
// OpenAI 兼容 Chat Completions 客户端（非流式）。
// 支持工具调用、usage 统计和可选模型。
import { applyDailyWriter } from '../core/daily-writer.js';
import { getConfig } from '../core/config.js';
import { withModelReplacement } from '../core/model-replacement.js';
import { modelHttpError, isModelReplacementError } from './model-http-error.js';
import {
  accumulateUsage,
  buildCallUsageEntry,
  cachedTokensFromUsage,
  effectiveRunBudgetTokens,
  estimateNextBudgetIncrement,
  isSharedGenerationDrainUsage
} from './usage-accounting.js';
import { stripLoneSurrogates } from '../core/util.js';
import { normalizeThinkingIntent, resolveThinkingPatch, activeProvider, isAnthropicApi, modelServiceOfBaseUrl, effectiveThinkingRaw, hostOf } from '../core/provider-presets.js';
import { MAGPIE_PROVIDER_ID, normalizeMagpieConfig, resolveMagpieApiKey } from '../core/magpie-provider.js';
import { isAcpApi, acpChatCompletion } from '../maibot/acp-client.js';
import { isAcpAccessStop } from '../maibot/acp-access.js';
import { resolveModelPrice, priceAt } from '../pricing/model-prices.js';
import { requestBudget, retryAfterMs, accessDenied, cancelled, exhaustedQuota, limited } from './llm-resilience.js';
export { llmRequestStats } from './llm-resilience.js';
import { assertTimeAllowed, watchTimeWindow } from '../core/time-gate.js';
import { readJsonBounded, readTextBounded } from '../core/http-body.js';
import { createLogger } from '../core/logger.js';

const log = createLogger('llm');

// 聊天响应可能是长文，给宽松但有限的上限：8 MiB 已远超正常回答，
// 又能拦住畸形上游一口气吐几百 MB 把常驻进程读爆。
const CHAT_RESPONSE_MAX_BYTES = 8 * 1024 * 1024;
// /models 只是一串模型 id，2 MiB 绰绰有余。
const MODELS_JSON_MAX_BYTES = 2 * 1024 * 1024;

/**
 * 进程内 LLM 计数（低基数，不按会话/用户打标签）。
 * requests = 外层对话请求；attempts = 真正打出去的 HTTP 次数（含重试/兜底）；
 * retries = 主动重试次数；failures = 最终失败（重试与兜底都耗尽）；fallbackUses = 切兜底次数。
 * 控制台 /api/metrics 直接读这份计数，不额外落库。
 */
export const llmRuntimeStats = {
  requests: 0,
  attempts: 0,
  retries: 0,
  failures: 0,
  primaryErrors: 0,
  fallbackUses: 0
};

function joinUrl(base, path) {
  return `${String(base).replace(/\/+$/, '')}${path}`;
}

function authHeaders(apiKey, baseUrl = '', model = '') {
  const h = apiKey ? { authorization: `Bearer ${apiKey}` } : {};
  // OpenCode Go 强制要求会话头做路由（缺了直接 400）。注意不能只认域名：
  // 走中转站转发时 baseUrl 不是 opencode.ai，只能靠模型 id 的 opencode-go/ 前缀识别。
  if (/opencode\.ai/i.test(String(baseUrl)) || /^opencode-go\//i.test(String(model || ''))) {
    h['x-opencode-session'] = getOpencodeSessionId();
    h['user-agent'] = 'qq-agent/0.3';   // 官方文档要求客户端自报身份，别用通用库名
  }
  return h;
}

// OpenCode Go 会话 ID：进程级生成一次，全程复用（路由粘性 + 缓存命中）
let opencodeSessionId = '';
function getOpencodeSessionId() {
  if (!opencodeSessionId) {
    opencodeSessionId = `qqagent-${crypto.randomUUID()}`;
  }
  return opencodeSessionId;
}

/**
 * 解析当前 api 配置里真正该用的 API Key。
 *
 * 优先级：**当前选中的目录提供商的 Key > 顶层 api.apiKey**。
 *
 * 注意顺序很重要：api.apiKey 是手动模式遗留字段，一旦用户在 UI 里选了某个
 * 目录提供商，就只能用它对应的 Key。否则会出现「选了 openrouter，却拿着 a6api 的
 * Key 去请求 openrouter.ai」的情况 —— 不只会全部会话 401，还会把上一家的 Key
 * 明文发给新厂商。没有该提供商的 Key 时宁可报"未配置"，也绝不回退顶层 Key。
 *
 * 兼容历史数据：providers[].apiKey 也可能存有明文（老配置），也认。
 */
export function resolveApiKey(cfg) {
  const pid = String(cfg?.api?.provider ?? '').trim();
  const destination = cfg?.api?.baseUrl;
  if (pid === MAGPIE_PROVIDER_ID) {
    if (destination && !sameCredentialTarget(destination, normalizeMagpieConfig(cfg.magpie).baseUrl)) return '';
    return resolveMagpieApiKey(cfg);
  }
  if (pid) {
    const rows = Array.isArray(cfg.providers) ? cfg.providers.filter(x => x?.id === pid) : [];
    const p = rows[0];
    // A key-only legacy lookup has no request target. Once an endpoint
    // exists, require one matching directory row, including its tenant path.
    if (destination && (rows.length !== 1 || !sameCredentialTarget(destination, p.baseURL ?? p.baseUrl)
      || (p.baseUrl != null && !sameCredentialTarget(destination, p.baseUrl)))) return '';
    const fromCatalog = Object.hasOwn(cfg.providerKeys || {}, pid) ? String(cfg.providerKeys[pid] ?? '').trim() : '';
    if (fromCatalog && fromCatalog !== '******') return fromCatalog;
    const legacy = String(p?.apiKey ?? '').trim();
    if (legacy && legacy !== '******') return legacy;
    return '';
  }
  const direct = String(cfg?.api?.apiKey ?? '').trim();
  return direct === '******' ? '' : direct;
}

/** 返回一个 key 已解析好的 api 配置（不影响配置本体）。 */
function effectiveApi() {
  const cfg = getConfig();
  return { ...cfg.api, apiKey: resolveApiKey(cfg) };
}

// Local transport capacity failures may go to an already configured temporary fallback.
function isCapacityDead(error) {
  const msg = String(error?.message ?? error ?? '');
  return /auth_unavailable|no capacity available|MODEL_CAPACITY_EXHAUSTED|RESOURCE_EXHAUSTED/i.test(msg)
    || /模型请求超时|ACP .* timed out/i.test(msg)
    || /节点连接抖动|并发限流/i.test(msg);
}

export function isRetryableError(error) {
  if (isAcpAccessStop(error) || error?.noReplay || cancelled(error) || accessDenied(error) || exhaustedQuota(error)) return false;
  if (Number.isInteger(error?.status)) return error.status === 429 || error.status === 408 || (error.status >= 500 && error.status <= 599);
  const msg = String(error?.message ?? error ?? '');

  // 主动中止（用户/系统取消）：重试没有意义
  if (/aborted|中止|已取消|cancel/i.test(msg)) return false;

  // 明确的客户端错误：重试也不会变好，只会白烧额度
  if (/HTTP\s*(401|400|403|404|405|409|413|422)/i.test(msg)) return false;
  if (/unauthorized|forbidden|invalid api.?key|incorrect api.?key/i.test(msg)) return false;
  if (/Unsupported ACP protocolVersion|ACP session\/new returned no sessionId|ACP spawn failed/i.test(msg)) return false;

  // 明确的暂时性故障
  if (/HTTP\s*5\d\d/i.test(msg)) return true;                        // 5xx
  if (/429|rate.?limit|限流|too many requests|quota/i.test(msg)) return true;
  if (/超时|timeout|timed out/i.test(msg)) return true;

  // 网络层：错误码太多列不全（bad port、EHOSTUNREACH、证书、DNS…），
  // 凡是带 "模型请求失败" 前缀的都是 fetch 抛的，统一视为可重试
  if (/模型请求失败/.test(msg)) return true;
  if (/ETIMEDOUT|ECONNRESET|ECONNREFUSED|ECONNABORTED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|EPIPE|socket hang up|fetch failed|network/i.test(msg)) return true;

  // 响应解析失败（偶发空响应/截断）
  if (/无法解析的 JSON|Unexpected end|unexpected token|JSON/i.test(msg)) return true;

  // 兜底：模型 API 类错误默认不重试（避免未知错误疯狂重试）
  return false;
}

/**
 * 按用途决定要不要"思考"，并翻译成当前渠道认识的参数形状（见 src/core/provider-presets.js）。
 * 配置：api.thinking 支持 'on'/'off'（全局）、'low'/'medium'/'high'/'max'（档位）、
 * 或按用途对象 { chat: 'off', default: 'on' }。表外渠道沿用历史行为：只有明确 off
 * 时才带 thinking 字段 —— 不认这个字段的网关因此不会 400；档位对表外渠道一律不发。
 */
// 思考模式下降级强制 tool_choice 的提示只打一次（每种工具一次），避免每次判断刷屏。
const thinkingToolChoiceWarned = new Set();
// 表外渠道 / 未验证档位的提示同样只打一次，避免刷屏。
const thinkingUnsupportedWarned = new Set();
// 模型级差异兜底：个别模型/网关不认思考参数会 400 —— 去掉参数重试一次（每个模型只提示一次）。
const thinkingParamRejectedWarned = new Set();
// extraBody 里写 stream:true 会被强制回 false（本端固定非流式解析），只提示一次。
let extraBodyStreamWarned = false;

function thinkingFor(purpose, overrides = null, snapshot = null, writer = null) {
  let raw = null;
  let customParams = null;
  let serviceId = '';
  try {
    const cfg = snapshot || getConfig();
    customParams = cfg?.api?.thinkingParams;
    if (overrides?.baseUrl) {
      // 专用模型/兜底这类 overrides 调用按 overrides 自己的地址取每供应商设置与渠道形状，
      // 不串用主渠道的（审查 2026-09-28：主渠道 Command Code、专用 DeepSeek 时，
      // 旧逻辑会把 reasoning_effort 发给 DeepSeek——"换家不串味"正是这套预设的设计目标）。
      raw = effectiveThinkingRaw(cfg?.api, hostOf(overrides.baseUrl));
      const svc = modelServiceOfBaseUrl(overrides.baseUrl);
      serviceId = svc ? svc.id : '';
    } else {
      // 先取"当前供应商自己的条"，没有才退回全局设置（每供应商独立）。
      const provider = activeProvider(cfg);
      raw = writer?.thinking ?? effectiveThinkingRaw(cfg?.api, provider.host);
      serviceId = provider.serviceId;
    }
  } catch { /* 取不到就走默认 */ }
  if (writer && isAcpApi((snapshot || getConfig()).api)) {
    return { mode: writer.thinking, patch: null, approx: false, effectiveOff: false, serviceId };
  }
  const intent = normalizeThinkingIntent(raw, purpose);
  if (intent === 'on') return { mode: 'on', patch: null, approx: false, effectiveOff: false, serviceId };
  // 自定义/表外渠道优先用用户的档位映射（api.thinkingParams）。
  const resolved = resolveThinkingPatch(serviceId, intent, customParams);
  if (!resolved) {
    // 表内没核过这个档位 / 表外渠道：不发参数，别赌网关认不认。
    const key = `${serviceId || 'unknown'}:${intent}`;
    if (intent !== 'off' && !thinkingUnsupportedWarned.has(key)) {
      thinkingUnsupportedWarned.add(key);
      log.warn(`[llm] 当前渠道（${serviceId || '未识别'}）未验证思考档位「${intent}」，已跳过该参数；可用「额外请求参数」自定义。`);
    }
    return { mode: intent, patch: null, approx: false, effectiveOff: false, serviceId };
  }
  // 只有"真正关掉"才丢 reasoning_content：近似关闭（如网关最低档）思考仍在发生，历史里保留它更连贯。
  const effectiveOff = intent === 'off' && !resolved.approx && !resolved.suppressed;
  return { mode: intent, patch: resolved.patch, approx: resolved.approx, effectiveOff, serviceId, suppressed: resolved.suppressed };
}

// 服务商的内容审核会偶尔把整次请求判为 high risk 直接拒绝（2026-09-18 实测：群里吵架上下文触发，
// 模型一句话都没机会说，表现为"已读不回"）。识别到这种拒绝时，用精简上下文重试一次。
const MODERATION_REFUSAL_RE = /considered high risk|high risk request/i;

export function isModerationRefusal(response) {
  const msg = response?.message;
  if (!msg) return false;
  if (Array.isArray(msg.tool_calls) && msg.tool_calls.length) return false;
  return MODERATION_REFUSAL_RE.test(String(msg.content || ''));
}

export function trimForModerationRetry(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const systems = list.filter((m) => m?.role === 'system');
  const lastUser = [...list].reverse().find((m) => m?.role === 'user');
  // 只在"这一轮还没执行过工具"时精简：一旦 send_message 等工具跑过，丢掉 tool 结果
  // 会让模型以为没发过、重试时再发一遍 —— 群里出现两条一样的话，而 outbox 只记一条。
  const hasToolExchange = list.some((m) => m?.role === 'tool'
    || (Array.isArray(m?.tool_calls) && m.tool_calls.length));
  if (hasToolExchange) return list;
  return lastUser ? [...systems, lastUser] : systems;
}

// A fresh route does not refill dispatches or reset the monotonic deadline.
async function runCompletionWithRetries(args, retries, budget, kind = 'initial') {
  let moderationRetried = false;
  for (let attempt = 0; ; attempt++) {
    let response;
    try {
      response = await completeOnce(args, budget, kind);
    } catch (error) {
      budget.check();
      budget.record(error);
      // Never expose a 401/403/429 to the generic replacement engine. Only an
      // explicitly enabled 402 route without quota or access denial may advance.
      const queue = args.configSnapshot?.modelReplacement?.chat;
      const eligible = budget.canRepeat(error);
      if (error?.modelRequest && error.status === 402 && error.modelErrorCode === 'model_unavailable'
          && eligible && queue?.enabled && budget.canSwitch()
          && isModelReplacementError(error, queue.triggers)) {
        if (error.retryAfterMs > 0) await budget.wait(error);
        if (budget.canRepeat(error)) {
          args.beforeRequest?.();
          budget.check();
          throw error;
        }
      }
      if (error?.modelRequest) error.modelRequest = false;
      if (!eligible || isCapacityDead(error) || attempt >= retries || !isRetryableError(error)) throw error;
      await budget.wait(error);
      kind = 'retry';
      continue;
    }
    if (moderationRetried || !isModerationRefusal(response) || attempt >= retries || !budget.canRepeat()) return response;
    moderationRetried = true;
    args = { ...args, messages: trimForModerationRetry(args.messages) };
    await budget.wait(null, 600);
    kind = 'moderation';
  }
}

/** 从配置取兜底模型覆盖项；没配 / 已停用 / 调用方自带 overrides（专用模型场景）时不兜底。 */
function pickFallback(args) {
  if (args.overrides) return null;
  let fb = null;
  try { fb = getConfig().api?.fallback; } catch { return null; }
  if (!fb || fb.enabled === false || !String(fb.model || '').trim()) return null;
  const api = effectiveApi();
  const fbBase = String(fb.baseUrl || '').trim();
  const fbKey = String(fb.apiKey || '').trim();
  const fbHost = hostOf(fbBase || api.baseUrl);
  const keyHost = String(fb.apiKeyHost || '').trim().toLowerCase();
  // 备用地址换了主机、却没单独给 Key 时**绝不沿用主渠道那把** —— 那等于把 A 家的密钥发给 B 家
  // （这类事故本项目在 asr / 生图 / tts 上都修过，兜底模型是最后一个漏口）。
  // 文档里 api.fallback.apiKey 本就是"另一个服务商的 key"；留空就当"没配兜底"，退回主渠道的错。
  const target = credentialTarget(fbBase || api.baseUrl);
  if (!target || (fbKey && Object.hasOwn(fb, 'apiKeyTarget') && target !== fb.apiKeyTarget)) return null;
  if (fbBase && !sameCredentialTarget(fbBase, api.baseUrl) && !fbKey) {
    log.warn(`[llm] 兜底地址 ${fbHost} 与主渠道不同却没配 api.fallback.apiKey，本次不切兜底`);
    return null;
  }
  // Key 是给某一家存的（apiKeyHost）：地址换了主机就绝不把它发过去，哪怕字段里还留着旧值。
  // 控制台保存时已拒绝这种组合；这里是绕过控制台直接改配置时的最后一道闸。
  if (fbKey && keyHost && fbHost && keyHost !== fbHost) {
    log.warn(`[llm] 兜底 Key 绑定的是 ${keyHost}，当前地址是 ${fbHost}；本次不切兜底，请重填 Key`);
    return null;
  }
  // 主渠道是 ACP（agy 直连）时，兜底必须是另一个 HTTP 渠道：不能继承 acp / apiFormat，
  // 否则 isAcpApi 会把 HTTP 兜底又路由回 agy；没配 HTTP 地址就没有可切的兜底。
  const fromAcp = isAcpApi(api);
  if (fromAcp && !fbBase) return null;
  const { acp: _acp, ...apiNoAcp } = api;
  return {
    ...(fromAcp ? apiNoAcp : api),
    ...(fromAcp ? { apiFormat: String(fb.apiFormat || '') } : {}),
    baseUrl: fbBase || api.baseUrl,
    apiKey: fbKey || api.apiKey,
    model: fb.model,
    timeoutMs: Number(fb.timeoutMs) || api.timeoutMs
  };
}

// Keep direct single-shot callers single-shot, while also bounding the legacy
// parameter compatibility resend and any ACP session reseed.
function withBudget(args, run) {
  const initial = args.overrides || args.configSnapshot?.api || getConfig().api;
  const budget = requestBudget(args, initial?.timeoutMs);
  return budget.run(() => run({ ...args, signal: budget.signal }, budget));
}

export async function chatCompletion(args) {
  return withBudget(args, completeOnce);
}

export async function chatCompletionWithRetry(args, retries = 2) {
  llmRuntimeStats.requests += 1;
  try {
    return await withBudget(args, (input, budget) => completeWithFallback(input, retries, budget));
  } catch (error) {
    llmRuntimeStats.failures += 1;
    throw error;
  }
}

async function completeWithFallback(args, retries, budget) {
  let response = null;
  let primaryError = null;
  // 替换链可能把请求切到另一个 host；vendor 必须按**本次实际端点**记，
  // 不能沿用会话开始时的主渠道（否则花费/预算按错价计算）。
  const snapshot = getConfig();
  const initialBase = String(snapshot?.api?.baseUrl || '');
  let first = true;
  try {
    // 独立写作失败不得推进聊天的永久替换队列。现有临时兜底仍按自己的通道执行。
    response = args.overrides || (args.purpose === 'write' && args.dailyWriter)
      ? await runCompletionWithRetries({ ...args, configSnapshot: args.configSnapshot || snapshot }, retries, budget)
      : await withModelReplacement('chat', snapshot, (cfg) => {
        const kind = first ? 'initial' : 'replacement';
        first = false;
        return runCompletionWithRetries({ ...args, configSnapshot: cfg }, retries, budget, kind);
      }, { signal: args.signal });
  } catch (error) {
    primaryError = error;
    llmRuntimeStats.primaryErrors += 1;
  }

  const shouldFallback = budget.canSwitch() && budget.canRepeat(primaryError)
    && (primaryError ? isRetryableError(primaryError) : isModerationRefusal(response));
  const fb = shouldFallback ? pickFallback(args) : null;
  if (!fb) {
    if (primaryError) throw primaryError;
    // 兜底不可用时把**本次结果**如实返回；null 只能来自内部异常路径（throw null 已被上面堵死），
    // 但调用方（orchestrator 等）会直接读 response.model / .message —— 这里显式兜一层，别让它崩在调用方。
    if (!response) throw new Error('模型请求没有返回结果');
    const changed = !args.overrides && Boolean(response.originBaseUrl)
      && hostOf(response.originBaseUrl) !== hostOf(initialBase);
    return changed ? { ...response, channelChanged: true } : response;
  }

  if (primaryError) await budget.wait(primaryError);
  const fbResponse = await runCompletionWithRetries({ ...args, overrides: fb }, 1, budget, 'fallback');
  // 2026-10-06 复审 P3：标记本次是否真的换了渠道（兜底端点与**本次请求最初**的主渠道 host 不同）。
  // 同渠道换模型不算换渠道 —— vendor 不变；跨渠道时调用方把成本记到实际渠道名下。
  // 比较基准必须是 initialBase：替换链可能已经把当前 api.baseUrl 改到目标渠道了。
  const channelChanged = Boolean(fbResponse.originBaseUrl)
    && hostOf(fbResponse.originBaseUrl) !== hostOf(initialBase);
  return { ...fbResponse, viaFallback: true, channelChanged };
}

/**
 * 单次对话请求。messages 为 OpenAI 格式；tools 为 OpenAI function 格式（可为空）。
 * 返回 { message, usage, raw }；usage 形如 { prompt_tokens, completion_tokens, total_tokens }。
 * overrides: { baseUrl, apiKey, model, timeoutMs } 可选，用于记忆整理专用模型等场景。
 */
/** 请求体里的内容清洗：字符串直接清，多模态数组逐段清 text（图片段原样保留）。 */
// ── Anthropic Messages 协议适配 ────────────────────────────────────────
// 只服务"只认 /v1/messages 的网关"（cmdc-pak 的 Gemini 线就是）。对外语义仍是
// OpenAI Chat Completions：调用方照旧传 OpenAI 形状的 messages/tools，拿 OpenAI 形状的
// choices/tool_calls/usage，所以上层（工具循环、成本统计、气泡切分）一行都不用改。
export { isAnthropicApi };

function anthropicBase(base) {
  return String(base || '').replace(/\/+$/, '').replace(/\/v1\/messages$/i, '');
}

function anthropicHeaders(apiKey) {
  const h = { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' };
  if (apiKey) {
    h['x-api-key'] = apiKey;
    // 有的网关只认 Bearer（cmdc-pak 两种都收），两个都带，省得来回试。
    h.authorization = `Bearer ${apiKey}`;
  }
  return h;
}

// OpenAI 的图片段（data URL / http URL）→ Anthropic image block
function toAnthropicImageBlock(url) {
  const raw = String(url || '');
  if (!raw) return null;
  const m = raw.match(/^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i);
  if (m) return { type: 'image', source: { type: 'base64', media_type: m[1].toLowerCase(), data: m[2] } };
  if (/^https?:\/\//i.test(raw)) return { type: 'image', source: { type: 'url', url: raw } };
  return null;
}

function toAnthropicContent(content) {
  if (typeof content === 'string') {
    return content.length ? [{ type: 'text', text: content }] : [];
  }
  if (!Array.isArray(content)) {
    const s = content === null || content === undefined ? '' : String(content);
    return s.length ? [{ type: 'text', text: s }] : [];
  }
  const out = [];
  for (const part of content) {
    if (part === null || part === undefined) continue;
    if (typeof part === 'string') {
      if (part.length) out.push({ type: 'text', text: part });
      continue;
    }
    if (part.type === 'text' && typeof part.text === 'string') {
      if (part.text.length) out.push({ type: 'text', text: part.text });
      continue;
    }
    if (part.type === 'image' && part.source) { out.push(part); continue; }
    if (part.type === 'image_url' || part.image_url) {
      const block = toAnthropicImageBlock(part.image_url?.url || part.image_url);
      if (block) out.push(block);
    }
  }
  return out;
}

// Anthropic 要求 tool_result 块排在同一条 user 消息的最前面
function sortToolResultsFirst(blocks) {
  const isResult = (b) => b && b.type === 'tool_result';
  return blocks.slice().sort((a, b) => (isResult(a) === isResult(b) ? 0 : (isResult(a) ? -1 : 1)));
}

function toAnthropicPayload(body) {
  const systems = [];
  const msgs = [];
  const list = Array.isArray(body?.messages) ? body.messages : [];
  for (const m of list) {
    const role = String(m?.role || 'user');
    if (role === 'system' || role === 'developer') {
      const txt = typeof m.content === 'string'
        ? m.content
        : (Array.isArray(m.content) ? m.content.map((p) => (typeof p === 'string' ? p : (p?.text || ''))).join('\n') : '');
      if (txt) systems.push(txt);
      continue;
    }
    if (role === 'tool' || role === 'function') {
      const txt = typeof m.content === 'string'
        ? m.content
        : (Array.isArray(m.content) ? m.content.map((p) => (typeof p === 'string' ? p : (p?.text || ''))).join('\n') : String(m.content ?? ''));
      msgs.push({
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: String(m.tool_call_id || m.name || 'unknown'),
          content: txt.length ? txt : '(no output)'
        }]
      });
      continue;
    }
    if (role === 'assistant') {
      const blocks = toAnthropicContent(m.content);
      for (const tc of (Array.isArray(m.tool_calls) ? m.tool_calls : [])) {
        const name = String(tc?.function?.name || tc?.name || '');
        if (!name) continue;
        let input = {};
        const argRaw = tc?.function?.arguments ?? tc?.arguments;
        if (argRaw && typeof argRaw === 'object') input = argRaw;
        else if (typeof argRaw === 'string' && argRaw.trim()) {
          try { input = JSON.parse(argRaw); } catch { input = { _raw: argRaw }; }
        }
        blocks.push({ type: 'tool_use', id: String(tc?.id || `toolu_${Math.random().toString(36).slice(2, 12)}`), name, input });
      }
      if (!blocks.length) blocks.push({ type: 'text', text: '(空)' });
      msgs.push({ role: 'assistant', content: blocks });
      continue;
    }
    const blocks = toAnthropicContent(m.content);
    msgs.push({ role: 'user', content: blocks.length ? blocks : [{ type: 'text', text: '(空)' }] });
  }

  // 合并相邻同角色（Anthropic 要求 user/assistant 交替），tool_result 提前
  const merged = [];
  for (const m of msgs) {
    const last = merged[merged.length - 1];
    if (last && last.role === m.role) last.content = sortToolResultsFirst(last.content.concat(m.content));
    else merged.push({ role: m.role, content: sortToolResultsFirst(m.content) });
  }
  // 首条必须是 user：Anthropic 不接受以 assistant 开头；纯 system 后台任务（如 living-memory 提炼）补首条 user
  /* anthropic-empty-messages-guard-v1 */
  if (!merged.length) {
    merged.push({ role: 'user', content: [{ type: 'text', text: '请严格按照系统指令处理并输出结果。' }] });
  } else if (merged[0].role !== 'user') {
    merged.unshift({ role: 'user', content: [{ type: 'text', text: '(继续)' }] });
  }

  const payload = {
    model: body?.model,
    // max_tokens 在 Anthropic 是必填项；没传就按 8192 兜底，别让请求直接 400
    max_tokens: Number.isFinite(Number(body?.max_tokens)) && Number(body.max_tokens) > 0
      ? Math.round(Number(body.max_tokens))
      : 8192,
    messages: merged
  };
  if (systems.length) payload.system = systems.join('\n\n');
  if (Number.isFinite(Number(body?.temperature))) payload.temperature = Number(body.temperature);

  if (Array.isArray(body?.tools) && body.tools.length) {
    payload.tools = body.tools
      .map((t) => {
        const f = t?.function || t || {};
        const name = String(f.name || '');
        if (!name) return null;
        return {
          name,
          description: String(f.description || ''),
          input_schema: f.parameters || f.input_schema || { type: 'object', properties: {} }
        };
      })
      .filter(Boolean);
    const tc = body?.tool_choice;
    if (payload.tools.length) {
      if (tc === 'auto') payload.tool_choice = { type: 'auto' };
      else if (tc === 'required' || tc === 'any') payload.tool_choice = { type: 'any' };
      else if (tc === 'none') payload.tool_choice = { type: 'none' };
      else if (tc && typeof tc === 'object') {
        const nm = tc?.function?.name || tc?.name;
        if (nm) payload.tool_choice = { type: 'tool', name: String(nm) };
      }
    }
  }
  payload.stream = false;
  return payload;
}

// Anthropic 响应 → OpenAI choices/usage 形状（上层完全无感）
function fromAnthropicResponse(data, fallbackModel) {
  const blocks = Array.isArray(data?.content) ? data.content : [];
  let text = '';
  const toolCalls = [];
  for (const b of blocks) {
    if (b?.type === 'text' && typeof b.text === 'string') text += b.text;
    else if (b?.type === 'tool_use') {
      toolCalls.push({
        id: String(b.id || `toolu_${toolCalls.length}`),
        type: 'function',
        function: { name: String(b.name || ''), arguments: JSON.stringify(b.input ?? {}) }
      });
    }
  }
  const stop = String(data?.stop_reason || '');
  const finish = stop === 'tool_use' ? 'tool_calls' : (stop === 'max_tokens' ? 'length' : 'stop');
  const u = data?.usage || {};
  const prompt = Number(u.input_tokens) || 0;
  const completion = Number(u.output_tokens) || 0;
  const cached = Number(u.cache_read_input_tokens) || 0;
  const message = { role: 'assistant', content: text };
  if (toolCalls.length) message.tool_calls = toolCalls;
  return {
    choices: [{ message, finish_reason: finish }],
    usage: {
      prompt_tokens: prompt,
      completion_tokens: completion,
      total_tokens: prompt + completion,
      prompt_tokens_details: { cached_tokens: cached }
    },
    model: data?.model || fallbackModel
  };
}

function cleanContentForRequest(content) {
  if (typeof content === 'string') return stripLoneSurrogates(content);
  if (Array.isArray(content)) {
    return content.map((part) => (part && typeof part.text === 'string'
      ? { ...part, text: stripLoneSurrogates(part.text) }
      : part));
  }
  return content;
}

async function completeOnce({
  messages,
  tools = null,
  toolChoice = 'auto',
  temperature = null,
  signal = null,
  overrides = null,
  cacheKey = '',
  sessionKey = '',
  maxTokens = null,
  purpose = '',
  ambientGroup = false,
  configSnapshot = null,
  dailyWriter = null,
  beforeRequest = null
}, budget, kind = 'initial') {
  budget.reserve();
  assertTimeAllowed();
  const writer = !overrides && purpose === 'write' ? dailyWriter : null;
  const primary = overrides || (configSnapshot ? { ...configSnapshot.api, apiKey: resolveApiKey(configSnapshot) } : effectiveApi());
  const api = writer ? applyDailyWriter(primary, writer) : primary;
  // 聊天这类"随口回一句"的任务关掉思考：省一半输出 token、少 1~3 秒；
  // 判断/写作类（表情包要不要收、说说、空间互动、身份评估）不传 purpose，继续思考。
  const thinking = thinkingFor(purpose, overrides, configSnapshot, writer);
  const thinkingOff = thinking.effectiveOff;
  const body = {
    model: api.model,
    messages: messages.map(({ role, content, tool_calls, tool_call_id, name, reasoning_content }) => ({
      role,
      // 请求前兜底：字符串里若有孤立代理项（只可能来自把 emoji 切两半的错误截断），
      // 整次调用会被模型网关判成 400 Bad Request（2026-09-27 实测：记忆"新建印象"因此永远失败）。
      // 统一在这里清掉，别指望每个拼提示词的地方都记得用 safeSlice。
      content: cleanContentForRequest(content),
      ...(tool_calls ? { tool_calls } : {}),
      ...(tool_call_id ? { tool_call_id } : {}), ...(name ? { name } : {}),
      // 关思考时不能把上一轮的 reasoning_content 带回去（有的网关会 400）
      ...(!thinkingOff && reasoning_content ? { reasoning_content } : {})
    })),
    stream: false
  };
  // 纯 system/developer 后台任务（如 living-memory 提炼）补首条 user 触发消息：
  // Magpie/Anthropic 等网关会把 system 提成独立字段，若剩余 messages 为空将直接返回 HTTP 400。
  if (!body.messages.some((m) => m.role !== 'system' && m.role !== 'developer')) {
    body.messages.push({ role: 'user', content: '请严格按照系统指令处理并输出结果。' });
  }
  if (tools && tools.length > 0) {
    body.tools = tools;
    // 思考模式与强制 tool_choice 不兼容：部分网关（DeepSeek 系）会整次请求 400
    // "Thinking mode does not support this tool_choice"。此前贴纸判断就踩在这个组合上
    // （每张图重试 3 次全失败，最后整张图跳过）。降级成 auto 由提示词与工具描述驱动，
    // 调用方本身也有内联文本兜底解析，比硬失败强。
    const forced = toolChoice && typeof toolChoice === 'object';
    if (!thinkingOff && forced) {
      const name = String(toolChoice?.function?.name || '');
      if (!thinkingToolChoiceWarned.has(name)) {
        thinkingToolChoiceWarned.add(name);
        log.warn('[llm] 思考模式不接受强制 tool_choice，已降级为 auto（每种工具只提示一次）：', name || JSON.stringify(toolChoice));
      }
      body.tool_choice = 'auto';
    } else {
      body.tool_choice = toolChoice;
    }
  }
  const temp = temperature === null ? (api.temperature ?? 0.8) : temperature;
  if (temp !== null && temp !== undefined && Number.isFinite(Number(temp))) body.temperature = Number(temp);
  if (Number.isFinite(Number(maxTokens)) && Number(maxTokens) > 0) {
    body.max_tokens = Math.round(Number(maxTokens));
  }
  // OpenAI/Azure 可用显式 key 提高相同前缀的路由稳定性。兼容网关不盲传，
  // 避免它们因未知字段返回 400；DeepSeek 使用自动前缀缓存，无需该字段。
  if (cacheKey && /(^|\.)openai\.com$|\.openai\.azure\.com$|\.services\.ai\.azure\.com$/i.test((() => {
    try { return new URL(api.baseUrl).hostname; } catch { return ''; }
  })())) {
    body.prompt_cache_key = String(cacheKey).slice(0, 64);
  }
  // 思考参数档位的优先级排在温度/工具选择/输出上限之后（与"extraBody 最高优先级"同一条链：
  // 内置字段 < thinking.patch < extraBody），不再插在中间造成两段语义不一致（审查 2026-09-28）。
  if (thinking.patch) Object.assign(body, thinking.patch);
  // 额外请求参数（控制台「高级」）：用户按自己服务商的文档填，最高优先级合并，
  // 表外渠道/怪癖网关不必等适配（例：某些网关要 {"reasoning":{"enabled":false}}）。
  // overrides（专用模型/兜底）请求同样合并——文档承诺的是"每次请求"（审查 2026-09-28）。
  // 注意兜底路（pickFallback）spread 了 effectiveApi 自带 extraBody；记忆专用模型路的
  // overrides 没有这个字段，必须回落到配置里的 api.extraBody（复审 2026-09-28 抓过）。
  const extraRaw = overrides
    ? (overrides.extraBody !== undefined ? overrides.extraBody : getConfig()?.api?.extraBody)
    : api.extraBody;
  const extraBody = extraRaw && typeof extraRaw === 'object' && !Array.isArray(extraRaw)
    ? extraRaw : null;
  if (extraBody) Object.assign(body, extraBody);
  if (writer) body.model = writer.model;
  if (body.stream === true) {
    // 响应解析固定走非流式（res.json()），stream:true 只会得到解析失败、还被当成可重试错误
    // 连打三次（表现为"已读不回"）——强制回 false 并提示一次（审查 2026-09-28）。
    if (!extraBodyStreamWarned) {
      extraBodyStreamWarned = true;
      log.warn('[llm] 额外请求参数里的 stream:true 已忽略：本端固定按非流式解析响应。');
    }
    body.stream = false;
  }

  // Anthropic 协议不认 OpenAI 系思考参数（reasoning_effort / enable_thinking / thinking），
  // cmdc-pak 的档位由模型 id 自己决定（gemini-3.8-flash-low 等），带上只会被 400。
  if (isAnthropicApi(api)) {
    for (const k of ['reasoning_effort', 'reasoning', 'enable_thinking', 'thinking', 'reasoning_content']) delete body[k];
  }

  const controller = new AbortController();
  const timeoutMs = Math.max(5000, Number(api.timeoutMs) || 180000);
  const timer = setTimeout(() => controller.abort(new Error('请求超时')), timeoutMs);
  const abort = () => controller.abort(signal.reason ?? new Error('Run cancelled'));
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason ?? new Error('aborted'));
    else signal.addEventListener('abort', abort, { once: true });
  }
  const releaseTimeGuard = watchTimeWindow((error) => controller.abort(error));
  // A stalled non-cooperating transport must not keep our watchdog alive.
  const release = () => {
    clearTimeout(timer);
    releaseTimeGuard();
    signal?.removeEventListener('abort', abort);
  };
  controller.signal.addEventListener('abort', release, { once: true });
  let dispatched = false;
  function dispatch(repeatKind) {
    controller.signal.throwIfAborted();
    beforeRequest?.();
    controller.signal.throwIfAborted();
    if (dispatched) budget.reserve();
    const route = dispatched ? repeatKind : kind;
    budget.dispatch(route);
    dispatched = true;
    llmRuntimeStats.attempts++;
    if (route === 'fallback') llmRuntimeStats.fallbackUses++;
    else if (route !== 'initial' && route !== 'replacement') llmRuntimeStats.retries++;
  }

  try {
    controller.signal.throwIfAborted();
    assertTimeAllowed();
    // 协议分流：ACP v1 走 MaiBot 同款官方 ACP + 临时 MCP 桥接；Anthropic 走 /v1/messages；其余走 OpenAI
    if (isAcpApi(api)) {
      const acpData = await acpChatCompletion({
        api,
        messages: body.messages,
        tools: body.tools || null,
        thinking,
        purpose,
        ambientGroup,
        signal: controller.signal,
        beforeRequest: () => dispatch('resume'),
        beforeRetry: async error => {
          if (limited(error) || !budget.canRepeat(error)) throw error;
          budget.record(error);
          beforeRequest?.();
          await budget.wait(error);
        },
        requireSelection: Boolean(writer),
        sessionKey: sessionKey || cacheKey || ''
      });
      const acpChoice = acpData?.choices?.[0];
      if (!acpChoice) throw new Error('ACP 响应缺少 choices');
      return {
        message: acpChoice.message ?? {},
        finishReason: acpChoice.finish_reason ?? null,
        usage: acpData.usage ?? null,
        model: acpData.model ?? api.model,
        raw: acpData,
        originBaseUrl: String(api.baseUrl || 'acp://local')
      };
    }
    const useAnthropic = isAnthropicApi(api);
    const send = (payload) => {
      // Also covers parameter fallback inside one HTTP attempt.
      dispatch('parameter');
      return useAnthropic
      ? fetch(joinUrl(anthropicBase(api.baseUrl), '/v1/messages'), {
        method: 'POST', redirect: 'manual',
        headers: anthropicHeaders(api.apiKey),
        body: JSON.stringify(toAnthropicPayload(payload)),
        signal: controller.signal
      })
      : fetch(joinUrl(api.baseUrl, '/chat/completions'), {
        method: 'POST', redirect: 'manual',
        headers: { 'content-type': 'application/json', ...authHeaders(api.apiKey, api.baseUrl, api.model) },
        body: JSON.stringify(payload),
        signal: controller.signal
      });
    };
    // A truncated or oversized rejection does not turn a 401/429 into a
    // transport failure. Never follow a redirect with a second unmetered POST.
    const rejection = async response => {
      try { return await readTextBounded(response, CHAT_RESPONSE_MAX_BYTES); }
      catch {
        controller.signal.throwIfAborted();
        const error = modelHttpError('模型 API HTTP ' + response.status, response.status);
        error.retryAfterMs = retryAfterMs(response.headers?.get?.('retry-after'));
        error.noReplay = true;
        throw error;
      }
    };
    let res = await send(body);
    if (!res.ok) {
      let text = await rejection(res);
      // 模型级差异：个别模型/网关不认识思考参数会整次 400 —— 一个可选参数不该让消息发不出去。
      // 去掉"我们自己加的"思考参数重试一次（extraBody 是用户显式填的，不动）。
      const patchKeys = thinking.patch ? Object.keys(thinking.patch) : [];
      // 400 且错误文本提到我们发的思考参数词面（thinking/reasoning 覆盖 thinking.type、
      // reasoning_effort、enable_thinking 三个族，结构化错误的 error.param 值也在响应体里）。
      // 别用 invalid/unknown/unexpected 这类泛词：上下文超长等无关 400 的错误体几乎都带
      // "invalid_request_error"，会误判成参数被拒——白重试一次还打误导日志（审查 2026-09-28）。
      const paramRejected = res.status === 400 && patchKeys.length
        && /thinking|reasoning/i.test(text);
      if (paramRejected && budget.canRepeat() && !accessDenied(new Error(text)) && !exhaustedQuota(new Error(text))) {
        const wait = retryAfterMs(res.headers?.get?.('retry-after'));
        if (wait > 0) await budget.wait({ retryAfterMs: wait });
        const retryBody = { ...body };
        for (const k of patchKeys) delete retryBody[k];
        if (!thinkingParamRejectedWarned.has(api.model)) {
          thinkingParamRejectedWarned.add(api.model);
          log.warn('[llm] 模型拒绝思考参数，已去掉后重试（每个模型提示一次）。');
        }
        res = await send(retryBody);
        if (!res.ok) text = await rejection(res);
      }
      if (!res.ok) {
        const error = modelHttpError('模型 API HTTP ' + res.status, res.status, text);
        error.depleted = exhaustedQuota(new Error(text));
        error.denied = accessDenied(new Error(text));
        error.noReplay = error.denied || (res.status >= 300 && res.status < 400);
        error.retryAfterMs = retryAfterMs(res.headers?.get?.('retry-after'));
        throw error;
      }
    }
    const rawData = await readJsonBounded(res, CHAT_RESPONSE_MAX_BYTES);
    if (rawData?.error && !rawData.choices?.length) {
      // A proxy may return an error envelope under HTTP 200. Its contents
      // cannot be treated as a retryable parse error or exposed to callers.
      const detail = new Error(JSON.stringify(rawData.error));
      const denied = accessDenied(detail);
      const depleted = exhaustedQuota(detail);
      const status = denied ? 403 : depleted ? 402 : limited(detail) ? 429 : 400;
      throw Object.assign(new Error('模型 API 响应异常'), { status, denied, depleted, noReplay: true });
    }
    const data = useAnthropic ? fromAnthropicResponse(rawData, api.model) : rawData;
    const choice = data?.choices?.[0];
    if (!choice) throw new Error('模型 API 响应缺少 choices');
    return {
      message: choice.message ?? {}, finishReason: choice.finish_reason ?? null,
      usage: data.usage ?? null, model: data.model ?? api.model, raw: data,
      // 实际发往的端点（overrides/兜底接管后 ≠ 主渠道）—— 调用方据此把成本记到实际渠道名下
      originBaseUrl: String(api.baseUrl || '')
    };
  } catch (error) {
    if (Number.isInteger(error?.status) && !error?.modelRequest && !error?.noReplay && !error?.sideEffectsCommitted
        && !error?.hasSideEffects && !cancelled(error) && !isAcpAccessStop(error) && isAcpApi(api)) {
      // Preserve retry hints, never expose the raw RPC body to the wake ledger.
      const wait = error.data?.headers?.['retry-after'] ?? error.data?.headers?.['Retry-After'] ?? error.data?.retryAfter;
      throw Object.assign(new Error('ACP 请求失败'), {
        status: error.status, denied: accessDenied(error), depleted: exhaustedQuota(error),
        retryAfterMs: retryAfterMs(wait)
      });
    }
    if (Number.isInteger(error?.status) || accessDenied(error) || exhaustedQuota(error) || cancelled(error) || isAcpAccessStop(error) || error?.noReplay || error?.sideEffectsCommitted || error?.hasSideEffects) throw error;
    if (controller.signal.reason?.code === 'TIME_CONTROL_INACTIVE') throw controller.signal.reason;
    if (signal?.aborted) throw signal.reason ?? new Error('Run cancelled');
    if (controller.signal.aborted) throw new Error(`模型请求超时（${timeoutMs}ms）`);
    if (/模型 API HTTP/.test(String(error.message))) throw error;
    throw new Error(`模型请求失败：${error?.cause?.message ?? error?.message ?? error}`);
  } finally {
    controller.signal.removeEventListener('abort', release);
    release();
  }
}

/** 获取模型列表（GET /models）。返回 [{ id }]；失败抛错。 */
export async function listModels() {
  const cfg = effectiveApi();
  if (isAcpApi(cfg)) {
    const m = String(cfg?.acp?.model || cfg?.model || '').trim();
    return m ? [{ id: m }] : [];
  }
  const anthropicModels = isAnthropicApi(cfg);
  const res = await fetch(joinUrl(anthropicModels ? anthropicBase(cfg.baseUrl) : cfg.baseUrl, anthropicModels ? '/v1/models' : '/models'), {
    redirect: 'error',
    headers: anthropicModels ? anthropicHeaders(cfg.apiKey) : authHeaders(cfg.apiKey, cfg.baseUrl),
    signal: AbortSignal.timeout(15000)
  });
  if (!res.ok) throw new Error(`获取模型列表失败：HTTP ${res.status}`);
  const data = await readJsonBounded(res, MODELS_JSON_MAX_BYTES);
  const list = Array.isArray(data?.data) ? data.data : (Array.isArray(data) ? data : []);
  return list.map((m) => ({ id: String(m.id ?? m.model ?? m) })).filter((m) => m.id);
}

/**
 * 累加 usage。
 * 同时累计 cachedTokens（命中前缀缓存的 prompt 部分）—— 中转站会在
 * usage.prompt_tokens_details.cached_tokens 里返回它，成本看板与缓存命中率统计都依赖这个数。
 */
export function addUsage(target, usage) {
  return accumulateUsage(target, usage);
}

/** 兼容各供应商返回缓存命中 Token 的字段差异。 */
export function cachedTokensOfUsage(usage = {}) {
  return cachedTokensFromUsage(usage);
}

export {
  isSharedGenerationDrainUsage,
  effectiveRunBudgetTokens,
  estimateNextBudgetIncrement,
  buildCallUsageEntry
};

export function emptyUsage() {
  return { promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedTokens: 0, calls: 0 };
}

/** 缓存命中率（0~1）。没有 prompt 数据时返回 0。 */
export function cacheHitRate(usage) {
  const p = Number(usage?.promptTokens) || 0;
  if (!p) return 0;
  return Math.min(1, Math.max(0, (Number(usage?.cachedTokens) || 0) / p));
}

/**
 * 按配置单价折算成本（元）。
 *
 * 三种单价来源：
 *   1. useOfficialPrice=true 且模型 id 在内置价格表里 → 用官方价（缓存部分单独计价）
 *   2. 否则用用户手填的 priceInputPerM / priceOutputPerM / priceCachedPerM
 *   3. 都没有 → 0（不估算）
 *
 * 缓存命中部分优先走 cached 单价；官方价里 cached 为 null 时（该模型无缓存优惠）
 * 退回按普通输入价计算。
 *
 * 峰谷分时：opts.at 传调用时刻（毫秒时间戳）时，对支持分时的厂商（DeepSeek）
 * 按该时刻自动取高峰价或闲时价。不传 at 则按闲时计价（保守估值，会偏低）。
 * 历史统计请看 sumCostByTime() —— 它按每条记录的时刻分别计价后汇总，更准。
 */
export function estimateCost(usage, opts = {}) {
  const cfg = effectiveApi();
  // 成本只与"实际调用的模型"有关。opts.model 优先（统计时逐条传入各自的模型），
  // 不传才回退到当前选中的模型。
  const model = String(opts.model ?? cfg.model ?? '');

  const promptTokens = Number(usage?.promptTokens) || 0;
  const completionTokens = Number(usage?.completionTokens) || 0;
  const cachedTokens = Math.min(Number(usage?.cachedTokens) || 0, promptTokens);
  // 未命中缓存的输入 = 总输入 - 命中部分
  const freshTokens = Math.max(0, promptTokens - cachedTokens);

  // 统一走 resolveModelPrice：自定义 > 内置官方表 > 全局兜底
  // 注意：第二个参数要传完整配置对象（内部读 cfg.api.*），
  // 传 effectiveApi() 的返回值（它就是 api 本身）会导致取不到字段。
  // 第三、四个参数不能省：带时间区间的别名与渠道价都靠 options.at/vendor 判定，
  // 丢了就会拿"现在"的别名规则去算历史调用（2026-09-29 审查 P2）。
  const p = resolveModelPrice(model, getConfig(), null, {
    at: Number(opts.at) || 0,
    vendor: String(opts.vendor ?? '')
  });

  // 峰谷：传了 at（调用时刻）且该模型有 peak 档位就取对应档
  const tier = p.peak && opts.at ? priceAt(p, opts.at) : null;
  const inPrice = tier ? tier.in : p.in;
  const outPrice = tier ? tier.out : p.out;
  const cachedPrice = tier ? tier.cached : p.cached;

  const source = p.source;
  const matched = p.matched;
  const peak = Boolean(tier?.peak);
  const hasPeakTiers = Boolean(p.peak);

  const cost =
    (freshTokens / 1_000_000) * inPrice +
    (cachedTokens / 1_000_000) * cachedPrice +
    (completionTokens / 1_000_000) * outPrice;

  return {
    cost,
    source,
    breakdown: {
      fresh: (freshTokens / 1_000_000) * inPrice,
      cached: (cachedTokens / 1_000_000) * cachedPrice,
      output: (completionTokens / 1_000_000) * outPrice
    },
    prices: { in: inPrice, out: outPrice, cached: cachedPrice },
    matched,
    // 未定价 = 价格表里查不到（不是免费）。调用方要能区分这两种情况。
    unpriced: p.unpriced === true,
    confidence: p.confidence || '',
    via: p.via || '',
    // 峰谷信息：hasPeakTiers 表示这个模型是否分时段计价
    peak,
    hasPeakTiers
  };
}
