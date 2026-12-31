// The request destination, selected provider and credential must refer to one
// owner. A known host (or even another path on that host) is not an owner.
import { deepMerge } from './config-merge.js';
import { MAGPIE_PROVIDER_ID, normalizeMagpieConfig, resolveMagpieApiKey } from './magpie-provider.js';

export function normalizeBaseUrl(raw) {
  return String(raw || '').trim().replace(/\/+$/, '');
}

export function catalogEntry(config, id) {
  if (typeof id !== 'string' || !id || id !== id.trim() || id === '__replace__'
    || Object.hasOwn(Object.prototype, id) || !Array.isArray(config?.providers)) return null;
  const entries = config.providers.filter(p => p?.id === id);
  return entries.length === 1 ? entries[0] : null;
}

export function matchesEndpoint(provider, url) {
  const primary = provider?.baseURL;
  const alternate = provider?.baseUrl;
  if (primary != null && alternate != null && normalizeBaseUrl(primary) !== normalizeBaseUrl(alternate)) return false;
  const base = normalizeBaseUrl(primary ?? alternate);
  return Boolean(base && base === normalizeBaseUrl(url));
}

function usable(value) {
  const key = typeof value === 'string' ? value.trim() : '';
  return key === '******' ? '' : key;
}

export function providerKeyValue(provider, cfg) {
  // The key directory supersedes legacy inline values. Masks are not keys.
  if (!provider || typeof provider !== 'object') return '';
  return usable(cfg?.providerKeys?.[provider.id]) || usable(provider.apiKey);
}

function targetError() {
  throw Object.assign(new Error('服务或密钥归属已变化，请刷新页面并重新填写。'), { httpStatus: 409 });
}

export function browserRequest(headers) {
  return Boolean(headers?.origin || headers?.['sec-fetch-mode'] || headers?.referer);
}

function browserCredential(body, headers, base) {
  if (body.apiKey != null && typeof body.apiKey !== 'string') targetError();
  const key = usable(body.apiKey);
  // This is a stale-client interlock, never an authorization check. Explicit
  // keys from older cached forms have no indication of their original target.
  if (key && (browserRequest(headers) || body.keyTarget != null)) {
    if (!base || typeof body.keyTarget !== 'string' || normalizeBaseUrl(body.keyTarget) !== base) targetError();
  }
  return key;
}

// The legacy key-only command has no address in older scripts. Browser
// submissions (including clears) and any supplied target must match the
// catalog at the instant of writing. The caller has already resolved the ID.
export function keyCommandAllowed(provider, body, headers) {
  if (body.apiKey != null && typeof body.apiKey !== 'string') return false;
  if (browserRequest(headers) || Object.hasOwn(body, 'baseUrl') || Object.hasOwn(body, 'keyTarget')) {
    if (typeof body.baseUrl !== 'string' || !matchesEndpoint(provider, body.baseUrl)) return false;
    if (browserRequest(headers) || Object.hasOwn(body, 'keyTarget')) {
      return typeof body.keyTarget === 'string' && matchesEndpoint(provider, body.keyTarget);
    }
  }
  return true;
}

function checkEndpoint(base) {
  let url;
  try { url = new URL(base); } catch { throw new Error('请填写有效的 Base URL'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || /[\s\\]/.test(base)) {
    throw new Error('请填写有效的 Base URL');
  }
}

export function providerSubmission(cfg, body, headers) {
  if (typeof body.baseUrl !== 'string') targetError();
  const baseUrl = normalizeBaseUrl(body.baseUrl);
  checkEndpoint(baseUrl);
  const apiKey = browserCredential(body, headers, baseUrl);
  const entries = (cfg.providers || []).filter(p => matchesEndpoint(p, baseUrl));
  if (entries.length > 1 || (entries.length && (catalogEntry(cfg, entries[0].id) !== entries[0]
    || entries[0].id === MAGPIE_PROVIDER_ID))) targetError();
  return { baseUrl, apiKey };
}

export function providerTarget(cfg, body, headers, { defaultCurrent = false } = {}) {
  if (body.baseUrl != null && typeof body.baseUrl !== 'string') targetError();
  const pid = body.providerId ?? '';
  const magpie = pid === MAGPIE_PROVIDER_ID;
  const gateway = normalizeMagpieConfig(cfg.magpie).baseUrl;
  const byId = pid && !magpie ? catalogEntry(cfg, pid) : null;
  if (pid !== '' && !magpie && !byId) targetError();
  const baseUrl = normalizeBaseUrl(body.baseUrl || (magpie ? gateway : byId?.baseURL)
    || (defaultCurrent && !pid ? cfg.api?.baseUrl : ''));
  checkEndpoint(baseUrl);
  if ((byId && !matchesEndpoint(byId, baseUrl)) || (magpie && baseUrl !== gateway)) targetError();
  const key = browserCredential(body, headers, normalizeBaseUrl(body.baseUrl));
  const current = normalizeBaseUrl(cfg.api?.baseUrl) === baseUrl;
  const selected = cfg.api?.provider || '';
  const entries = (cfg.providers || []).filter(p => matchesEndpoint(p, baseUrl));
  const entry = byId || (entries.length === 1 ? entries[0] : null);
  const result = (providerId, stored) => ({ providerId, baseUrl, apiKey: key || stored });
  if (magpie || (!pid && selected === MAGPIE_PROVIDER_ID && baseUrl === gateway && current && !entries.length)) {
    return result(MAGPIE_PROVIDER_ID, resolveMagpieApiKey(cfg));
  }
  if (!pid && current && !selected) {
    const direct = usable(cfg.api.apiKey);
    if (!entries.length || (direct && entry && catalogEntry(cfg, entry.id) === entry && providerKeyValue(entry, cfg) === direct)) {
      return result('', direct);
    }
    if (direct) return result('', '');
  }
  if (entry && entry.id !== MAGPIE_PROVIDER_ID && catalogEntry(cfg, entry.id) === entry
      && (byId || !current || !selected || selected === entry.id)) {
    return result(entry.id, providerKeyValue(entry, cfg));
  }
  // The console also supports unauthenticated tests of unsaved destinations.
  return result('', '');
}

// The legacy model picker still posts to /api/config. Reject a stale picker
// before the runtime can pair an old endpoint with the key of a new catalog.
export function modelSwitchAllowed(before, patch, headers) {
  // Only baseUrl controls the runtime destination. A second spelling must
  // never shadow that field in a comparison or in an old form submission.
  if (Object.hasOwn(patch.api ?? {}, 'baseURL') || Object.hasOwn(patch.api?.__replace__ ?? {}, 'baseURL')) return false;
  const touched = (node, names) => names.some(k => Object.hasOwn(node || {}, k));
  if (!touched(patch, ['providers', 'providerKeys']) && !touched(patch.api, ['provider', 'baseUrl', 'apiKey', '__replace__'])
    && !touched(patch.magpie, ['baseUrl', 'apiKey', '__replace__'])) return true;
  const pick = c => ({ api: c.api, providers: c.providers, providerKeys: c.providerKeys, magpie: c.magpie });
  const next = deepMerge(pick(before), Object.fromEntries(
    Object.entries(pick(patch)).filter(([, value]) => value !== undefined)));
  if (!next.api || !Array.isArray(next.providers)) return false;
  // A provider with a stored key cannot be moved in a catalog refresh. Changing
  // credentials requires a new provider id or a separate explicit key rotation.
  for (const p of next.providers) {
    if (!p?.id || !catalogEntry(next, p.id)) return false;
    const prev = catalogEntry(before, p.id);
    const key = providerKeyValue(p, next);
    const oldKey = providerKeyValue(prev, before) || usable(before.providerKeys?.[p.id]);
    if (key && oldKey === key && !matchesEndpoint(prev, p.baseURL)) return false;
  }
  const gateway = normalizeMagpieConfig(next.magpie);
  const oldGateway = normalizeMagpieConfig(before.magpie);
  if (gateway.baseUrl !== oldGateway.baseUrl && (oldGateway.apiKey || usable(before.providerKeys?.magpie))
    && resolveMagpieApiKey(next) === resolveMagpieApiKey(before)) return false;
  const api = next.api;
  const pid = api.provider || '';
  const same = Boolean(normalizeBaseUrl(api.baseUrl)) && normalizeBaseUrl(before.api?.baseUrl) === normalizeBaseUrl(api.baseUrl);
  if (api.baseUrl != null && typeof api.baseUrl !== 'string') return false;
  if (!pid) {
    const direct = usable(api.apiKey);
    if (same && !before.api?.provider) return true;
    if (String(api.apiKey || '').trim() === '******') return false;
    if (!direct) return true;
    // A legacy direct-mode client can explicitly supply BOTH the new endpoint
    // and a key (e.g. a shared gateway). Never infer this from the merged key.
    const input = patch.api?.__replace__ ?? patch.api;
    return Boolean(input?.baseUrl && usable(input.apiKey) === direct
      && (!browserRequest(headers) || direct !== usable(before.api?.apiKey)));
  }
  if (typeof pid !== 'string' || typeof api.baseUrl !== 'string') return false;
  if (pid === MAGPIE_PROVIDER_ID) return matchesEndpoint(gateway, api.baseUrl);
  return matchesEndpoint(catalogEntry(next, pid), api.baseUrl);
}
