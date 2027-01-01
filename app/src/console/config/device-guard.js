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
