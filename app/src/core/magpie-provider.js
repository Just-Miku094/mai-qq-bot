// Magpie 本地网关动态供应商接入：按需从网关 /v1/models 读取已配置模型列表并映射至控制台。

export const MAGPIE_PROVIDER_ID = 'magpie';
export const MAGPIE_DEFAULT_BASE_URL = 'http://127.0.0.1:3425/v1';
export const MAGPIE_DEFAULTS = Object.freeze({
  enabled: false,
  baseUrl: MAGPIE_DEFAULT_BASE_URL,
  apiKey: '',
  quotaAlertEnabled: true
});

const CACHE_TTL_MS = 3000;
const liveCache = new Map();

export function clearMagpieCache() {
  liveCache.clear();
}

export function normalizeMagpieBaseUrl(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return MAGPIE_DEFAULT_BASE_URL;
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return MAGPIE_DEFAULT_BASE_URL;
  }
  let clean = parsed.toString().replace(/\/+$/, '');
  clean = clean.replace(/\/(?:chat\/completions|messages|models)$/i, '');
  if (!/\/v1$/i.test(clean)) clean = `${clean}/v1`;
  return clean;
}

export function normalizeMagpieConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const rawKey = String(src.apiKey ?? '').trim();
  return {
    enabled: src.enabled === true,
    baseUrl: normalizeMagpieBaseUrl(src.baseUrl),
    apiKey: rawKey === '******' ? '' : rawKey,
    quotaAlertEnabled: src.quotaAlertEnabled !== false
  };
}

export function resolveMagpieApiKey(cfg = {}) {
  const direct = String(cfg?.magpie?.apiKey ?? '').trim();
  if (direct && direct !== '******') return direct;
  const fromCatalog = String(cfg?.providerKeys?.[MAGPIE_PROVIDER_ID] ?? '').trim();
  if (fromCatalog && fromCatalog !== '******') return fromCatalog;
  return 'magpie-local';
}

function fallbackModelsFromCfg(cfg) {
  if (cfg?.api?.provider === MAGPIE_PROVIDER_ID && String(cfg?.api?.model || '').trim()) {
    return [String(cfg.api.model).trim()];
  }
  return [];
}

function buildProviderShape(baseUrl, models, modelNames, modelReasoning, apiKey) {
  return {
    id: MAGPIE_PROVIDER_ID,
    displayName: 'Magpie 网关',
    baseURL: baseUrl,
    apiKey: '',
    apiKeyFrom: apiKey ? 'magpie' : '',
    needsBaseUrl: false,
    hasKey: true,
    anthropicOrigin: false,
    managedByMagpie: true,
    models,
    modelNames,
    modelReasoning,
    preset: 'magpie',
    thinkingProbe: { checkedAt: 0, ok: true, canDisable: true, note: '由 Magpie 网关按模型动态提供。' }
  };
}

export async function fetchLiveMagpieProvider(cfg = {}, { force = false, timeoutMs = 2000, fetchImpl = globalThis.fetch } = {}) {
  const mcfg = normalizeMagpieConfig(cfg?.magpie);
  if (!mcfg.enabled) {
    return {
      enabled: false,
      provider: null,
      status: { enabled: false, baseUrl: mcfg.baseUrl, ok: false, count: 0, error: '' }
    };
  }

  const now = Date.now();
  const cached = liveCache.get(mcfg.baseUrl);
  if (!force && cached && now - cached.at < CACHE_TTL_MS) {
    return cached.value;
  }

  const apiKey = resolveMagpieApiKey(cfg);
  const headers = apiKey ? { authorization: `Bearer ${apiKey}` } : {};
  try {
    const res = await fetchImpl(`${mcfg.baseUrl}/models`, {
      redirect: 'error',
      headers,
      signal: AbortSignal.timeout(Math.max(200, Number(timeoutMs) || 2000))
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const payload = await res.json();
    const list = Array.isArray(payload?.data) ? payload.data : [];
    const reflected = value => apiKey && (value === apiKey || (apiKey.length >= 8 && value.includes(apiKey)));
    const models = [];
    const modelNames = {};
    const modelReasoning = {};
    for (const item of list) {
      const id = String(item?.id ?? '').trim();
      if (!id || reflected(id) || models.includes(id)) continue;
      models.push(id);
      const label = String(item?.magpie_label || item?.display_name || id).trim();
      modelNames[id] = !label || reflected(label) ? id : label;
      modelReasoning[id] = Array.isArray(item?.reasoning_levels)
        ? item.reasoning_levels.filter(level => typeof level === 'string' && !reflected(level)) : [];
    }
    const result = {
      enabled: true,
      provider: buildProviderShape(mcfg.baseUrl, models, modelNames, modelReasoning, apiKey),
      status: { enabled: true, baseUrl: mcfg.baseUrl, ok: true, count: models.length, error: '' }
    };
    liveCache.set(mcfg.baseUrl, { at: now, value: result });
    return result;
  } catch (error) {
    const fbModels = fallbackModelsFromCfg(cfg);
    const code = error?.code ?? error?.message;
    const errMsg = ['ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND'].includes(code)
      ? code : '模型目录暂时不可用';
    return {
      enabled: true,
      provider: buildProviderShape(mcfg.baseUrl, fbModels, {}, {}, apiKey),
      status: { enabled: true, baseUrl: mcfg.baseUrl, ok: false, count: fbModels.length, error: errMsg }
    };
  }
}
