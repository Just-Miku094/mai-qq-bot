import { isDeepStrictEqual as equal } from 'node:util';
import { isPlainObject } from '../../core/config-merge.js';
import { planConfigUpdate, readConfigSnapshot } from '../../core/config.js';
import { withProviderKeyIntent } from '../../core/providers.js';
import { prepareConfigPatch, isRemoteBinding } from './prepare-patch.js';
import { createRevisions } from './revisions.js';
import { checkCredentialScope } from './credential-scope.js';
import { configEffects } from './effects.js';

const groups = new Map([
  ['api', ['api', 'magpie']],
  ['asr', ['tts', 'asr', 'imageGen']],
  ['moments', ['dailyMoments', 'adminBriefing', 'groupDigest']]
]);
const errors = {
  INVALID: [400, '请检查当前分区的输入'],
  PROVIDER: [400, '密钥与当前提供商不匹配，请检查模型设置'],
  REMOTE: [409, '此项变更会影响远程访问，已阻止保存'],
  STALE: [409, '设置已变化或检查已过期，请重新加载并核对草稿'],
  TOO_LARGE: [413, '提交内容过大'],
  UNAVAILABLE: [503, '配置暂不可用，请稍后重试'],
  WRITE_FAILED: [500, '配置未写入，请检查存储状态'],
  RUNTIME: [500, '配置已保存，部分热更新未完成，请刷新检查']
};
function safeTree(value, depth = 0) {
  if (depth > 48 || (typeof value === 'number' && !Number.isFinite(value))) return false;
  if (!value || typeof value !== 'object') return true;
  return Object.keys(value).every(k => !['__proto__', 'prototype', 'constructor'].includes(k)
    && (k !== '__replace__' || isPlainObject(value[k])) && safeTree(value[k], depth + 1));
}

function parseDraft(body) {
  if (!isPlainObject(body) || !groups.has(body.section) || !isPlainObject(body.patch)
    || Object.keys(body).some(k => !['revision', 'section', 'patch', 'keyIntent'].includes(k))) return null;
  const { section, patch, keyIntent } = body;
  if (!Object.keys(patch).every(k => groups.get(section).includes(k) && isPlainObject(patch[k]))
    || !safeTree(patch)) return null;
  if (keyIntent !== undefined && !(section === 'api' && isPlainObject(keyIntent)
    && Object.keys(keyIntent).length === 2 && typeof keyIntent.providerId === 'string'
    && typeof keyIntent.key === 'string' && keyIntent.key.length <= 16384)) return null;
  return { section, patch, keyIntent };
}

export function createCheckedSettings(deps, { applyRuntime, serializeConfigWrite }) {
  const { readBody, json, emit, updateConfig, auditWrite, getBoundServerHost } = deps;
  const revisions = createRevisions();
  const stopped = () => deps.isStopping?.() === true;

  function revisionHeader(res, current) {
    if (!res.setHeader || stopped()) return;
    try {
      const snap = readConfigSnapshot();
      if (equal(snap.config, current)) res.setHeader('X-Config-Revision', revisions.issue(snap));
    } catch { /* Keep legacy reads available on disk conflict, without a writable revision. */ }
  }

  function reject(res, reason, control = 'form') {
    const [status, error] = errors[reason];
    return json(res, status, {
      ok: false, committed: reason === 'RUNTIME', code: 'CONFIG_' + reason, control, error
    });
  }

  // Called synchronously after the full upload and, for a write, after the
  // previous runtime reconciliation. No await from snapshot to atomic replace.
  async function processDraft(req, res, body, commit) {
    if (stopped() || req.aborted || res.destroyed) return reject(res, 'UNAVAILABLE');
    const draft = parseDraft(body);
    if (!draft) return reject(res, 'INVALID');
    let snap, patch, effects, next;
    let writing = false;
    let partial = false;
    try {
      snap = readConfigSnapshot();
      if (!revisions.matches(body.revision, snap, commit ? draft : null)) return reject(res, 'STALE');
      if (isRemoteBinding(getBoundServerHost()) && !String(snap.config.server?.token || '').trim()) {
        return reject(res, 'REMOTE');
      }
      const prepared = prepareConfigPatch(structuredClone(draft.patch), snap.config, deps);
      if (prepared.error) return reject(res, 'REMOTE');
      const intent = draft.keyIntent;
      patch = withProviderKeyIntent(snap.config, prepared.patch,
        intent && { providerId: intent.providerId, apiKey: intent.key });
      const planned = planConfigUpdate(snap.config, patch);
      checkCredentialScope(snap.config, planned, draft.patch);
      effects = configEffects(snap.config, planned);
      if (!commit) return json(res, 200, {
        ok: true, ...effects, revision: revisions.issue(snap, draft)
      });
      if (!effects.changed) return json(res, 200, {
        ok: true, committed: false, changed: false, warnings: [], restart: []
      });
      writing = true;
      next = updateConfig(patch, { protectedWrite: true, onTimeControlWarning: () => { partial = true; } });
    } catch (error) {
      if (error?.httpStatus === 409) return reject(res, 'STALE');
      if (error?.httpStatus === 503) return reject(res, 'UNAVAILABLE');
      if (error?.code === 'INVALID_PROVIDER_KEY') return reject(res, 'PROVIDER', 'provider');
      if (writing && error?.httpStatus !== 400) return reject(res, 'WRITE_FAILED');
      return reject(res, 'INVALID', draft.section);
    }

    // Audit enum names only. Never attach the config, credential intent or draft.
    try { auditWrite('config.update', 'config', { req, changed: effects.changedSections }); }
    catch { partial = true; }
    try {
      const result = await applyRuntime(snap.config, next, {
        reload: false, mcpRequested: false, protectedWrite: true
      });
      if (result.error || result.warnings.length) partial = true;
    } catch { partial = true; }
    try { emit('status', { configUpdated: true }); } catch { partial = true; }
    if (partial) return reject(res, 'RUNTIME');
    return json(res, 200, { ok: true, committed: true, changed: true, warnings: [], restart: effects.restart });
  }

  function handler(commit) {
    // Do not let an incomplete upload hold the write queue.
    const submit = commit
      ? serializeConfigWrite((req, res, body) => processDraft(req, res, body, true))
      : (req, res, body) => processDraft(req, res, body, false);
    return async (req, res) => {
      if (stopped()) return reject(res, 'UNAVAILABLE');
      if (new URL(req.url, 'http://localhost').search) return reject(res, 'INVALID');
      let body;
      try { body = await readBody(req); }
      catch (error) { return reject(res, error?.httpStatus === 413 ? 'TOO_LARGE' : 'INVALID'); }
      return submit(req, res, body);
    };
  }

  return { revisionHeader, preview: handler(false), commit: handler(true) };
}
