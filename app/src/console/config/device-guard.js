import { isDeepStrictEqual as equal } from 'node:util';
import { readConfigSnapshot } from '../../core/config.js';
import { browserRequest } from '../../core/provider-credentials.js';
import { isPlainObject } from '../../core/config-merge.js';
import { createRevisions } from './revisions.js';

const instances = new WeakMap();
// Each independently deployable route group opts in to its own capability.
const protectedAreas = new Map();
const validators = new Map();
function validate(body) {
  for (const [name, check] of validators) {
    if (protectedAreas.get(name)(body) && !check(body)) return false;
  }
  return true;
}


export function protectedDeviceChange(body) {
  for (const matches of protectedAreas.values()) if (matches(body)) return true;
  return false;
}

const sent = req => Object.hasOwn(req.headers || {}, 'x-config-revision');
const has = (obj, keys) => keys.some(k => Object.hasOwn(obj ?? {}, k));
const value = v => typeof v === 'string' && v.trim() && v.trim() !== '******';

protectedAreas.set('notes', body => has(body, ['memberNotes'])
  || has(body, ['memory']) && (!isPlainObject(body.memory)
    || has(body.memory, ['__replace__', 'provider', 'model', 'useChatModel'])));

protectedAreas.set('keys', body => has(body, ['onebot'])
  || has(body, ['webSearch']) && (!isPlainObject(body.webSearch)
    || has(body.webSearch, ['__replace__', 'deepseek', 'zhipu', 'bocha', 'baidu', 'metaso', 'doubao', 'tavily'])));

protectedAreas.set('preview', () => false);

export function sensitiveChange(body) {
  if (protectedDeviceChange(body)) return true;
  return ['api', 'magpie', 'identityPilot', 'incidentPilot', 'livingMemory'].some(k =>
    has(body, [k]) && !isPlainObject(body[k])) || has(body, ['__replace__', 'providers', 'providerKeys', 'dshProviderKeys', 'tts', 'asr', 'imageGen'])
    || has(body?.api, ['__replace__', 'apiKey', 'provider', 'model', 'baseUrl', 'baseURL', 'fallback'])
    || has(body?.magpie, ['__replace__', 'apiKey', 'baseUrl'])
    || ['identityPilot', 'incidentPilot', 'livingMemory'].some(k =>
      has(body?.[k], ['__replace__', 'graduated']));
}

protectedAreas.set('feeds', body => has(body, ['__replace__'])
  || (has(body, ['api']) && (body.api == null || has(body.api, ['__replace__', 'priceRemoteUrl', 'channelPriceFeeds'])))
  || (has(body, ['security']) && (!isPlainObject(body.security) || has(body.security, ['__replace__', 'allowPrivatePriceHosts']))));
validators.set('feeds', body => {
  if (has(body, ['__replace__']) || (has(body, ['api']) && !isPlainObject(body.api))) return false;
  const fields = body.api?.__replace__ ?? body.api;
  if (has(fields, ['priceRemoteUrl']) && typeof fields.priceRemoteUrl !== 'string'
      && fields.priceRemoteUrl !== false && fields.priceRemoteUrl !== 0) return false;
  if (!has(fields, ['channelPriceFeeds'])) return true;
  const seen = new Set();
  return Array.isArray(fields.channelPriceFeeds) && fields.channelPriceFeeds.every(row => {
    if (!isPlainObject(row) || typeof row.vendor !== 'string' || typeof row.url !== 'string') return false;
    const name = row.vendor.trim();
    if (!name || seen.has(name) || ['__proto__', 'prototype', 'constructor'].includes(name)) return false;
    seen.add(name);
    try {
      const url = new URL(row.url);
      return !url.username && !url.password && ['http:', 'https:'].includes(url.protocol);
    } catch { return false; }
  });
});

protectedAreas.set('search', body => has(body, ['webSearch']));

// Old direct-mode scripts can set a complete new address and its own key in
// one request. A missing Origin alone grants no access to any stored secret.
function explicitPair(req, body) {
  if (browserRequest(req.headers) || !isPlainObject(body)) return false;
  const keys = Object.keys(body);
  return keys.length > 0 && keys.every(k => {
    const v = body[k];
    return ['api', 'imageGen'].includes(k) && isPlainObject(v)
      && value(v.baseUrl) && value(v.apiKey)
      && Object.keys(v).every(f => ['baseUrl','apiKey','model'].includes(f));
  });
}

protectedAreas.set('blocklist', body => has(body, ['blocklist']));

protectedAreas.set('vision', body => has(body, ['modelVision']));

export function stale(json, res) {
  return json(res, 409, { ok: false, code: 'CONFIG_STALE', error: '配置已变化或已过期，请保留草稿并重新加载。' });
}

// The router is per console. Standalone route composition must share the same
// signer and the same queue regardless of registration order.
export function deviceGuard(router, deps) {
  if (!instances.has(router)) instances.set(router, createGuard(deps.json));
  const guard = instances.get(router);
  if (deps.isStopping) guard.stopping = deps.isStopping;
  return guard;
}

function createGuard(json) {
  const revisions = createRevisions();
  let tail = Promise.resolve();
  const stopped = (req, res) => guard.stopping() || req.aborted || req.socket?.destroyed || res.destroyed;
  const unavailable = res => json(res, 503, { ok: false, code: 'CONFIG_UNAVAILABLE', error: '配置暂不可用' });
  function current(req, res) {
    try {
      return !stopped(req, res) && revisions.matches(req.headers?.['x-config-revision'], readConfigSnapshot());
    } catch { return false; }
  }
  function check(req, res, required = true) {
    if (stopped(req, res)) return { response: unavailable(res) };
    if (!required && !sent(req)) return 0;
    try {
      if (revisions.matches(req.headers?.['x-config-revision'], readConfigSnapshot())) return 0;
    } catch (err) {
      if (err?.httpStatus !== 409) return { response: unavailable(res) };
    }
    return { response: stale(json, res) };
  }
  function serialize(handler) {
    return (...args) => {
      const result = tail.then(() => handler(...args));
      tail = result.then(() => {}, () => {});
      return result;
    };
  }
  function uploaded(readBody, handler) {
    const commit = serialize(handler);
    return async (req, res) => {
      if (stopped(req, res)) return unavailable(res);
      const body = await readBody(req);
      if (stopped(req, res)) return unavailable(res);
      return commit(req, res, body);
    };
  }
  function header(res, current) {
    if (!res.setHeader || guard.stopping()) return;
    res.setHeader('X-Config-Protection', 'scoped-v1');
    res.setHeader('X-Config-Device', [...protectedAreas.keys()].join(' '));
    try {
      const snap = readConfigSnapshot();
      if (equal(snap.config, current)) res.setHeader('X-Config-Revision', revisions.issue(snap));
    } catch { /* Keep reads available during a disk conflict. */ }
  }
  // A recent token alone is insufficient: an older widget can borrow it from
  // a background refresh. Each independent editor must prove it owns the edit.
  function accepts(req, body) {
    if (!browserRequest(req.headers) && !req.headers?.['sec-fetch-site']) return true;
    const allowed = new Set(String(req.headers?.['x-config-operation'] || '').split(' '));
    return ['notes', 'prices', 'feeds'].every(name => !protectedAreas.get(name)?.(body) || allowed.has(name));
  }
  const guard = { accepts, validate, stopping: () => false, revisions, header, serialize, uploaded,
    sent, current, check, unavailable, explicitPair };
  return guard;
}

const tariffFields = ['modelPrices', 'costMode', 'costMultiplier', 'costMonthlyFee', 'costGuideDismissed',
  'priceInputPerM', 'priceOutputPerM', 'priceCachedPerM', 'useOfficialPrice', 'fallbackToCurrentModel'];
protectedAreas.set('prices', body => has(body, ['__replace__']) || (has(body, ['api'])
  && (body.api == null || has(body.api, ['__replace__', ...tariffFields]))));
validators.set('prices', body => {
  if (!isPlainObject(body.api) || has(body, ['__replace__'])) return false;
  const patch = body.api.__replace__ ?? body.api;
  if (!isPlainObject(patch)) return false;
  for (const key of tariffFields) {
    if (!Object.hasOwn(patch, key)) continue;
    const value = patch[key];
    if (key === 'modelPrices') {
      if (!validTariffMap(value)) return false;
    } else if (key === 'costMode') {
      if (!['official', 'subscription', 'multiplier'].includes(value)) return false;
    } else if (['costGuideDismissed', 'useOfficialPrice', 'fallbackToCurrentModel'].includes(key)) {
      if (typeof value !== 'boolean') return false;
    } else if (!Number.isFinite(value) || value < 0) return false;
  }
  return true;
});

function validTariffMap(value) {
  if (!isPlainObject(value)) return false;
  const whole = Object.hasOwn(value, '__replace__');
  const map = whole ? value.__replace__ : value;
  if (!isPlainObject(map) || (whole && Object.keys(value).length !== 1)) return false;
  return Object.entries(map).every(([key, row]) => {
    if (!key.trim() || ['__proto__', 'constructor', 'prototype', '__replace__'].includes(key)
      || !isPlainObject(row)) return false;
    const replace = Object.hasOwn(row, '__replace__');
    if (replace && (whole || Object.keys(row).length !== 1)) return false;
    const fields = replace ? row.__replace__ : row;
    return isPlainObject(fields) && !has(fields, ['__replace__', '__proto__', 'constructor', 'prototype'])
      && ['amount', 'in', 'out', 'cached'].every(k => !Object.hasOwn(fields, k)
        || (Number.isFinite(fields[k]) && fields[k] >= 0));
  });
}
