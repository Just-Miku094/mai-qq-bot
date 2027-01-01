import { isDeepStrictEqual as equal } from 'node:util';
import { catalogEntry, providerKeyValue } from './provider-credentials.js';
import { credentialTarget, sameCredentialTarget } from './credential-target.js';
import { MAGPIE_PROVIDER_ID, normalizeMagpieConfig, resolveMagpieApiKey } from './magpie-provider.js';

// A probe is scoped to an unambiguous static catalog entry. The dynamic
// Magpie catalog was never part of currentProviders() and needs no live fetch.
export function visionTarget(cfg, providerId, model) {
  const p = catalogEntry(cfg, providerId);
  if (!p || providerId === MAGPIE_PROVIDER_ID || providerId.includes('|||') || providerId.endsWith('|')
    || typeof model !== 'string' || !model || model !== model.trim() || model.includes('|||')
    || !Array.isArray(p.models) || p.models.filter(m => m === model).length !== 1) return null;
  const baseURL = credentialTarget(p.baseURL);
  const apiKey = providerKeyValue(p, cfg);
  if (!baseURL || !apiKey || (p.baseUrl != null && !sameCredentialTarget(baseURL, p.baseUrl))
    || (cfg.api?.provider === providerId && !sameCredentialTarget(baseURL, cfg.api.baseUrl))) return null;
  return { providerId, model, baseURL, apiKey };
}

export function ownsVisionTarget(cfg, task) {
  const target = visionTarget(cfg, task.providerId, task.model);
  return Boolean(target && target.apiKey === task.apiKey && sameCredentialTarget(target.baseURL, task.baseURL));
}

// Compare only effective ownership. Preserve a legacy row while its catalog
// entry is unavailable and unchanged. A missing -> usable transition must
// still invalidate it, including rows submitted with the new destination.
function owner(cfg, id, model) {
  if (id === MAGPIE_PROVIDER_ID) {
    return [normalizeMagpieConfig(cfg.magpie).baseUrl, resolveMagpieApiKey(cfg)];
  }
  if (!id) return [credentialTarget(cfg.api?.baseUrl), cfg.api?.apiKey];
  const p = catalogEntry(cfg, id);
  if (!p) return null;
  const base = credentialTarget(p.baseURL);
  return [
    base, credentialTarget(p.baseUrl ?? p.baseURL), providerKeyValue(p, cfg),
    Array.isArray(p.models) ? p.models.filter(m => m === model).length : 0,
    cfg.api?.provider !== id || sameCredentialTarget(base, cfg.api.baseUrl)
  ];
}

// Reload is read-only. Remember any rejected external rows on this installed
// instance so a second reload of that file cannot bring them back. The next
// ordinary save persists the cleaned map together with the rest of the config.
const rejected = new WeakMap();
export function invalidateMovedVision(before, next, { reload = false } = {}) {
  const rows = next?.modelVision;
  if (!before || !rows || typeof rows !== 'object' || Array.isArray(rows)) return next;
  // Scans and unrelated writes rarely touch an owner. Avoid walking the
  // whole catalog for every result in an unchanged directory.
  if (!reload && equal(before.providers, next.providers) && equal(before.providerKeys, next.providerKeys)
    && equal(before.magpie, next.magpie)
    && ['apiKey', 'baseUrl', 'provider'].every(k => before.api?.[k] === next.api?.[k])) return next;
  const previous = reload && rejected.get(before);
  const removed = new Map();
  const kept = { ...rows };
  for (const [key, row] of Object.entries(rows)) {
    const [id, model, extra] = key.split('|||');
    if (!model || extra != null) continue;
    if (!equal(owner(before, id, model), owner(next, id, model))
      || (previous && previous.has(key) && equal(previous.get(key), row))) {
      delete kept[key];
      if (reload) removed.set(key, row);
    }
  }
  if (removed.size) rejected.set(next, removed);
  next.modelVision = kept;
  return next;
}
