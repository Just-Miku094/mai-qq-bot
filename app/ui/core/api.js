// 控制台未登录时不要发送占位凭据，避免把启动期探测记成登录失败。
import { $ } from './dom.js';

// 地址栏带 ?token=（快捷方式/脚本免输令牌）时，在模块求值期就把它记下来。
// app.js 的自动登录是"POST /api/login 拿到 Cookie 再继续启动"，但启动期的第一批 API
// 请求可能比这次往返更早发出——远程/隧道链路上登录慢，那些请求先吃一个 401，登录框
// 就被弹了出来，而登录成功后旧实现也不会把它关掉。这里捕获后直接带上令牌，
// 第一批请求从一开始就是已认证的。它只活在模块闭包里（不写 localStorage、不暴露到
// window），刷新即失效；登录成功后地址栏里的明文仍会被 app.js 抹掉。
const BOOT_TOKEN = (() => {
  try { return new URL(location.href).searchParams.get('token') || ''; } catch { return ''; }
})();

// Keep the form revision with its own GET result. A background refresh can never
// silently rebase a draft that belongs to another snapshot.
const configRevisions = new WeakMap();
function configRevision(config) {
  return configRevisions.get(config) || '';
}

configRevision.protection = 'scoped-v1';
api.protection = configRevision.protection;
api.configRevision = configRevision;
const deviceCapabilities = new WeakMap();
api.deviceReady = (snapshot, capability) => Boolean(configRevision(snapshot)
  && deviceCapabilities.get(snapshot)?.includes(capability));
const deviceChecks = new Map();
const priceBindings = new WeakMap();
const editReceipts = new WeakMap();
function scopedMismatch() {
  return Object.assign(new Error('回执版本无法核对，请保留草稿并刷新，未自动重试。'), { code: 'CONFIG_RECEIPT' });
}

// A write receipt owns its own short-lived revision. Never promote a fresh GET
// after a missing or malformed receipt to a successful write.
api.readReceipt = async (data, capability, signal) => {
  const signed = api.deviceReady(data, capability);
  const cfg = await api('/api/config', {
    cache: 'no-store', signal, ...(signed ? { configSnapshot: data } : {})
  });
  if (!signed || data.ok !== true || !api.deviceReady(cfg, capability) || !cfg?.api
      || (Object.hasOwn(data, 'config') && JSON.stringify(data.config) !== JSON.stringify(cfg))) throw scopedMismatch();
  const edit = editReceipts.get(data);
  if (edit) editReceipts.set(cfg, edit);
  return cfg;
};

// Keep unrelated inputs attached to the mounted settings object. A conditional
// read may only advance its own edit and must not silently rebase other fields.
api.adoptPriceEdit = (snapshot, next, prices, keys) => {
  const owner = editReceipts.get(next);
  if (!owner || owner.snapshot !== snapshot || owner.revision !== configRevision(snapshot)
      || !api.pricesMatch(next, prices) || !Array.isArray(keys) || !keys.length) return false;
  const allowed = owner.action === 'feeds' ? ['channelPriceFeeds'] :
    ['modelPrices', 'costMode', 'costMultiplier', 'costMonthlyFee', 'costGuideDismissed'];
  if (!keys.every(key => allowed.includes(key) && Object.hasOwn(next.api, key))) return false;
  const changed = new Set([...Object.keys(snapshot.api), ...Object.keys(next.api)]);
  for (const key of changed) {
    if (!keys.includes(key) && JSON.stringify(snapshot.api[key]) !== JSON.stringify(next.api[key])) return false;
  }
  editReceipts.delete(next);
  for (const key of keys) snapshot.api[key] = next.api[key];
  const revision = configRevision(next);
  configRevisions.set(snapshot, revision);
  priceBindings.set(prices, { snapshot, revision });
  return true;
};

api.saveScoped = async (snapshot, capability, patch) => {
  let receipt;
  try {
    receipt = await api('/api/config', { method: 'POST', configSnapshot: snapshot,
      deviceAction: capability, body: JSON.stringify(patch) });
  } catch (error) {
    if (!error?.status || error.status >= 500 || error.data?.committed) {
      await api('/api/config', { cache: 'no-store' }).catch(() => null);
    }
    throw error;
  }
  const cfg = await api.readReceipt(receipt, capability);
  if (!api.deviceReady(receipt.config, capability)) throw scopedMismatch();
  return cfg;
};

api.readPrices = async snapshot => {
  const scoped = ['prices', 'feeds'].some(k => api.deviceReady(snapshot, k));
  const revision = configRevision(snapshot);
  const data = await api('/api/model-prices', { cache: 'no-store', ...(scoped ? { configSnapshot: snapshot } : {}) });
  if (scoped) {
    if (!revision || revision !== configRevision(snapshot) || !configRevision(data)
        || !Array.isArray(data?.prices) || !Array.isArray(data.channelFeeds) || !data.currentDetail
        || !data.remote || !data.aliases) throw scopedMismatch();
    priceBindings.set(data, { snapshot, revision });
  }
  return data;
};
api.pricesMatch = (snapshot, data) => {
  const owner = priceBindings.get(data);
  return !!owner && owner.snapshot === snapshot && owner.revision === configRevision(snapshot);
};

deviceChecks.set('keys', (route, method, patch) => route === '/api/search-key' || route === '/api/onebot-key'
  || Object.hasOwn(patch ?? {}, 'onebot') || Object.hasOwn(patch ?? {}, 'webSearch')
    && (!patch.webSearch || typeof patch.webSearch !== 'object' || Array.isArray(patch.webSearch)
      || ['__replace__','deepseek','zhipu','bocha','baidu','metaso','doubao','tavily'].some(k => Object.hasOwn(patch.webSearch, k))));

api.commitCredential = async (post, verify) => {
  let data;
  try {
    data = await post('/api/config');
  } catch (error) {
    if (!error?.status || error.status >= 500 || error.data?.committed) {
      await api('/api/config', { cache: 'no-store' }).catch(() => null);
    }
    throw error;
  }
  // Equal masks cannot prove the same secret. Require the POST revision on readback.
  const options = { cache: 'no-store' };
  if (api.deviceReady?.(data?.config, 'keys')) options.configSnapshot = data.config;
  const readback = await api('/api/config', options).catch(() => null);
  verify(data);
  verify({ ok: true, config: readback });
  if (JSON.stringify(readback) !== JSON.stringify(data.config)) {
    throw new Error('配置已变化，请保留草稿并刷新核对。');
  }
  return data;
};

deviceChecks.set('preview', route => route === '/api/tts/test' || route === '/api/imagegen/test');

function requiresDeviceUpdate(route, request, snapshot, form) {
  if (!deviceChecks.size) return false;
  const method = String(request.method || 'GET').toUpperCase();
  let patch;
  if (route === '/api/config' && method === 'POST') {
    try { patch = JSON.parse(request.body); } catch { return true; }
  }
  for (const [capability, check] of deviceChecks) {
    if (!check(route, method, patch)) continue;
    if (!api.deviceReady(snapshot, capability)) return true;
    if (patch && capability === 'keys' && (form?.config !== snapshot || form?.revision !== configRevision(snapshot))) return true;
  }
  return false;
}


deviceChecks.set('search', (route, method, patch) => Object.hasOwn(patch ?? {}, 'webSearch')
  || (route === '/api/search-providers' && method !== 'GET')
  || route === '/api/search-providers/test' || route === '/api/web-search/test');

// Only a stored, current probe can advance the mounted draft's ownership.
// Hold both sides weakly. A late result cannot adopt a newer draft.
const probeRevisions = new WeakMap();
api.acceptProbe = (snapshot, response) => {
  const binding = probeRevisions.get(response);
  if (!binding || binding.snapshot !== snapshot || configRevision(snapshot) !== binding.before) return false;
  probeRevisions.delete(response);
  configRevisions.set(snapshot, binding.after);
  return true;
};

deviceChecks.set('blocklist', (route, method, patch) => Object.hasOwn(patch ?? {}, 'blocklist'));

api.visionTask = 1;
deviceChecks.set('vision', (route, method, patch) => route === '/api/vision/scan' || Object.hasOwn(patch ?? {}, 'modelVision'));

function requiresConfigSnapshot(route, request) {
  if (/^\/api\/(?:providers(?:\/.*)?|api-key|fallback-key|asr-key|tts\/key|imagegen\/key|(?:asr|tts)\/models)$/.test(route)) return true;
  if (route !== '/api/config' || request.method !== 'POST') return false;
  // An old cached caller must not silently submit an unversioned sensitive draft.
  let patch;
  try { patch = JSON.parse(request.body); } catch { return true; }
  const has = (obj, keys) => keys.some(k => Object.hasOwn(obj ?? {}, k));
  return ['api', 'magpie', 'identityPilot', 'incidentPilot', 'livingMemory'].some(k =>
    has(patch, [k]) && (!patch[k] || typeof patch[k] !== 'object' || Array.isArray(patch[k])))
    || has(patch, ['__replace__', 'providers', 'providerKeys', 'dshProviderKeys', 'tts', 'asr', 'imageGen'])
    || has(patch?.api, ['__replace__', 'apiKey', 'provider', 'model', 'baseUrl', 'baseURL', 'fallback'])
    || has(patch?.magpie, ['__replace__', 'apiKey', 'baseUrl'])
    || ['identityPilot', 'incidentPilot', 'livingMemory'].some(k => has(patch?.[k], ['__replace__', 'graduated']));
}

async function api(path, options = {}) {
  const route = path.split('?')[0];
  const { configSnapshot, credentialForm, deviceAction, ...request } = options;
  const ownedRevision = configRevision(configSnapshot);
  if ((deviceAction && !api.deviceReady(configSnapshot, deviceAction))
    || requiresDeviceUpdate(route, request, configSnapshot, credentialForm)
    || (!ownedRevision && (Object.hasOwn(options, 'configSnapshot') || requiresConfigSnapshot(route, request)))) {
    throw Object.assign(new Error('页面或配置已更新，请保留草稿并刷新后再操作。'), { status: 409, code: 'CONFIG_STALE' });
  }
  const res = await fetch(path, {
    ...request,
    // headers 必须排在 `...options` **之后**：放前面的话调用方只要传一次 headers，
    // 整个对象就被顶掉，x-console-token 跟着丢（2026-10-01 审查，属埋雷）。
    headers: {
      'content-type': 'application/json',
      ...(BOOT_TOKEN ? { 'x-console-token': BOOT_TOKEN } : {}),
      ...(options.headers || {}),
      ...(deviceAction ? { 'x-config-operation': deviceAction } : {}),
      ...(ownedRevision ? { 'x-config-revision': ownedRevision } : {}),
      ...(deviceCapabilities.has(configSnapshot) ? { 'x-config-device-client': 'mounted-v1' } : {})
    }
  });
  if (res.status === 304 && options.headers?.['if-none-match']) return { unchanged: true };
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    const dialog = $('#console-login');
    if (dialog && !dialog.open) dialog.showModal();
    $('#loading-overlay')?.classList.add('hidden');
  }
  if (!res.ok) {
    const error = new Error(data.error || `HTTP ${res.status}`);
    error.status = res.status;
    error.code = data.code || '';
    error.data = data;
    throw error;
  }
  if ((deviceAction || route === '/api/model-prices' || route === '/api/config/commit')
      && res.status === 200 && data && typeof data === 'object' && !Array.isArray(data)) {
    const revision = res.headers?.get?.('X-Config-Revision');
    if (revision && res.headers?.get?.('X-Config-Protection') === configRevision.protection) {
      configRevisions.set(data, revision);
      if (deviceAction && ownedRevision) editReceipts.set(data, {
        snapshot: configSnapshot, revision: ownedRevision, action: deviceAction
      });
      deviceCapabilities.set(data, String(res.headers?.get?.('X-Config-Device') || '').split(' '));
    }
  }
  const searchReceipt = route === '/api/search-providers' && ['POST', 'DELETE'].includes(request.method);
  if (route === '/api/config' || route === '/api/config/reload' || route === '/api/config/commit' || searchReceipt) {
    const cfg = !searchReceipt && options.method === 'POST' ? data?.config : data;
    const revision = res.headers?.get?.('X-Config-Revision');
    if (cfg && typeof cfg === 'object' && !Array.isArray(cfg) && revision &&
        res.headers?.get?.('X-Config-Protection') === configRevision.protection) {
      configRevisions.set(cfg, revision);
      const capabilities = res.headers?.get?.('X-Config-Device');
      if (typeof capabilities === 'string') deviceCapabilities.set(cfg, capabilities.split(' '));
    }
  }
  const visionReceipt = route === '/api/vision/results' && res.status === 200 && data?.ok === true
    && data.status === 'done' && data.scanning === false && data.total === 1
    && data.taskId && path === '/api/vision/results?taskId=' + encodeURIComponent(data.taskId);
  if (route === '/api/vision/scan' && res.status !== 202) throw new Error('未收到扫描任务回执');
  if ((visionReceipt || (route === '/api/providers/probe-thinking' && data?.result?.persisted === true)) && ownedRevision) {
    const after = res.headers?.get?.('X-Config-Revision');
    if (after && res.headers?.get?.('X-Config-Protection') === configRevision.protection) {
      probeRevisions.set(data, { snapshot: configSnapshot, before: ownedRevision, after });
    }
  }
  return data;
}


export { api, configRevision };
