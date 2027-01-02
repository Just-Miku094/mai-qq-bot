import { prepareNoteChanges, verifyNoteChanges } from '../config/note-scope.js';
import { checkSearchProviders } from '../config/search-scope.js';
import { modelSwitchAllowed } from '../../core/provider-credentials.js';
import { deviceGuard, sensitiveChange, protectedDeviceChange, stale } from '../config/device-guard.js';
import { checkCredentialScope } from '../config/credential-scope.js';
import { planConfigUpdate, reloadConfig, getConfigGeneration } from '../../core/config.js';
import { configureModelReplacement, REPLACEMENT_CHANNELS } from '../../core/model-replacement-config.js';
import { replacementTargetPatch } from '../../core/model-replacement-targets.js';
import { isRemoteBinding, prepareConfigPatch } from '../config/prepare-patch.js';
import { createCheckedSettings } from '../config/checked-settings.js';
import { createConfigRuntime } from '../config/runtime.js';

export function registerConfigRoutes(router, deps = {}) {
  const {
    json, readBody, getConfig, updateConfig, auditWrite, emit, safeConfigWithAsrStatus,
    getConfigConflict, getBoundServerHost, dataDir, stableJson
  } = deps;
  if (!router || !json || !readBody || !getConfig || !updateConfig || !auditWrite || !emit
    || !safeConfigWithAsrStatus || !getConfigConflict || !getBoundServerHost || !dataDir || !stableJson) {
    throw new Error('registerConfigRoutes 依赖不完整');
  }
  const applyRuntime = createConfigRuntime(deps);

  /** 顶层键差异清单（config.update 的审计摘要用）；只比 JSON 形态，键名排序稳定。 */
  const changedTopKeys = (a, b) => {
    const keys = new Set([...Object.keys(a || {}), ...Object.keys(b || {})]);
    return [...keys].filter((k) => JSON.stringify(a?.[k]) !== JSON.stringify(b?.[k])).sort();
  };

  const guard = deviceGuard(router, deps);
  const checked = createCheckedSettings(deps, { applyRuntime, guard });
  router.add('GET', '/api/config', async (req, res) => {
    if (req.headers?.['x-config-revision'] != null) {
      const blocked = guard.check(req, res);
      if (blocked) return blocked.response;
    }
    const cfgNow = getConfig();
    // 不把任何真实 Key 暴露给前端：递归清空所有密钥类字段，用 hasKey 表示"有密钥"。
    // 注意：不要用手工逐字段列举——之前漏了 5 个搜索 Key 和 2 个 SnowLuma 令牌，
    // 加新 provider 时还会继续漏。这里按字段名模式统一处理。
    const safe = safeConfigWithAsrStatus(cfgNow);
    checked.revisionHeader(res, cfgNow);
    return json(res, 200, safe);
  });
  router.add('POST', '/api/config/preview', checked.preview);
  router.add('POST', '/api/config/commit', checked.commit);
  // Only the named queue is writable here; never apply other form settings or
  // accept a client-supplied cursor. Share the config write lock with save/reload.
  router.add('POST', '/api/model-replacement', guard.uploaded(readBody, async (req, res, body) => {
    if (req.aborted || res.destroyed || deps.isStopping?.()) return guard.unavailable(res);
    const rulesOnly = body && Object.hasOwn(body, 'triggers');
    const allowed = rulesOnly ? ['channel', 'triggers', 'revision'] : ['channel', 'enabled', 'entries', 'revision'];
    if (!body || typeof body !== 'object' || Array.isArray(body)
      || !REPLACEMENT_CHANNELS.includes(body.channel)
      || Object.keys(body).some((key) => !allowed.includes(key))
      || (!rulesOnly && typeof body.enabled !== 'boolean') || !Number.isSafeInteger(body.revision) || body.revision < 0) {
      return json(res, 400, { error: '请提交单条链的 channel、revision，以及开关和列表，或单独的 triggers。' });
    }
    const current = getConfig();
    let prepared;
    try {
      prepared = configureModelReplacement(current.modelReplacement, { [body.channel]: body });
      const chain = prepared[body.channel];
      if (!rulesOnly && chain.enabled) for (const entry of chain.entries) {
        if (entry) replacementTargetPatch(current, body.channel, entry);
      }
    } catch (error) {
      return json(res, error.httpStatus || 400, { error: error.message, code: error.code || '' });
    }
    const before = structuredClone(current);
    let next;
    try {
      next = updateConfig({ modelReplacement: prepared });
    } catch (error) {
      auditWrite('config.update', 'config', { req, before, ok: false, error: String(error?.message ?? error) });
      if (error?.code === 'CONFIG_CONFLICT') return json(res, 409, {
        ok: false, code: error.code, error: error.message,
        configConflict: error.configConflict || getConfigConflict()
      });
      throw error;
    }
    auditWrite('config.update', 'config', { req, before, after: next, changed: changedTopKeys(before, next) });
    emit('status', { configUpdated: true });
    return json(res, 200, { ok: true, channel: body.channel, chain: next.modelReplacement[body.channel] });
  }));
  router.add('POST', '/api/config', guard.uploaded(readBody, async (req, res, body) => {
    // 读取大请求期间其他接口可能已写入配置。用读完后的同一份快照处理表单、审计与运行时差异。
    if (!guard.accepts(req, body)) return stale(json, res);
    const device = protectedDeviceChange(body);
    const sensitive = sensitiveChange(body);
    // The previous UI may attach a valid revision taken from a background read.
    // A browser must also know how to bind the edit to its mounted form.
    if (device && (req.headers?.origin || req.headers?.referer || req.headers?.['sec-fetch-site'])
        && req.headers?.['x-config-device-client'] !== 'mounted-v1') return stale(json, res);
    const guarded = sensitive || guard.sent(req);
    const blocked = guard.check(req, res, sensitive && !guard.explicitPair(req, body));
    if (blocked) return blocked.response;
    if (!guard.validate(body)) return json(res, 400, { ok: false, code: 'CONFIG_INVALID', error: '请核对提交的配置字段' });
    const raw = sensitive ? structuredClone(body) : null;
    const auditBefore = structuredClone(getConfig());
    const { patch, error } = prepareConfigPatch(body, auditBefore, { stableJson, getBoundServerHost });
    if (error) return json(res, 409, { ok: false, error });
    if (!modelSwitchAllowed(auditBefore, patch, req.headers)) {
      return json(res, 409, { ok: false, error: '模型服务与密钥归属不一致，请刷新目录后重新选择。' });
    }
    let retainMemorySelection;
    if (sensitive) {
      try {
        prepareNoteChanges(auditBefore, patch);
        const planned = planConfigUpdate(auditBefore, patch);
        retainMemorySelection = verifyNoteChanges(getConfig(), patch, planned);
        checkCredentialScope(auditBefore, planned, raw);
        if (Object.hasOwn(raw, 'webSearch')) checkSearchProviders(auditBefore, planned, raw);
      } catch (problem) {
        if (['NOTE_INVALID', 'MEMORY_INVALID'].includes(problem?.code)) {
          return json(res, 400, { ok: false, code: problem.code, error: problem.message });
        }
        return json(res, 400, { ok: false, code: 'CONFIG_INVALID', error: '请核对服务设置与密钥归属' });
      }
    }
    let next;
    const force = new URL(req.url, 'http://127.0.0.1').searchParams.get('force') === '1';
    try {
      next = updateConfig(patch, guarded ? { protectedWrite: true } : { force });
    } catch (error) {
      if (guarded) {
        if (error?.httpStatus === 409) return stale(json, res);
        if (error?.httpStatus === 503) return guard.unavailable(res);
        return json(res, error?.httpStatus === 400 ? 400 : 500, { ok: false, code: 'CONFIG_WRITE_FAILED', error: '配置未写入，请检查设置' });
      }
      auditWrite('config.update', 'config', { req, before: auditBefore, ok: false, error: String(error?.message ?? error) });
      if (error?.code === 'CONFIG_CONFLICT') {
        return json(res, 409, {
          ok: false,
          code: 'CONFIG_CONFLICT',
          error: String(error.message || '配置文件已被外部修改'),
          configConflict: error.configConflict || getConfigConflict()
        });
      }
      // updateConfig 的校验错误自带 httpStatus=400（见 config-legacy 的 invalidConfig）；
      // 文件系统/内部错误没有这个标记，按 500 处理并进异常面板。
      throw error;
    }
    retainMemorySelection?.(next);
    const installed = device ? getConfigGeneration() : null;
    let result;
    try {
      const changed = changedTopKeys(auditBefore, next);
      if (sensitive) {
        const fields = ['api', 'tts', 'asr', 'imageGen', 'magpie', 'providers', 'providerKeys',
          'livingMemory', 'incidentPilot', 'identityPilot', 'webSearch', 'onebot', 'blocklist'];
        auditWrite('config.update', 'config', { req, changed: changed.filter(k => fields.includes(k)),
          after: { api: { hasApiKey: !!next.api?.apiKey } } });
      } else auditWrite('config.update', 'config', { req, before: auditBefore, after: next, changed });
      result = await applyRuntime(auditBefore, next, { reload: false, mcpRequested: Boolean(patch.mcp), protectedWrite: guarded });
      if (device && installed !== getConfigGeneration() && !result.error && !result.warnings?.length) {
        return json(res, 409, { ok: false, committed: true, code: 'CONFIG_SUPERSEDED', error: '配置已保存，随后又有更新，请刷新核对。' });
      }
      if (guarded && (result.error || result.warnings?.length)) throw new Error('runtime');
      if (!result.error) emit('status', { configUpdated: true });
    } catch (error) {
      if (!guarded) throw error;
      return json(res, 500, { ok: false, committed: true, code: 'CONFIG_RUNTIME', error: '配置已保存，请刷新核实运行状态' });
    }
    if (result.error) return json(res, 500, {
      ok: false, error: result.error, config: safeConfigWithAsrStatus(result.config)
    });
    checked.revisionHeader(res, result.config);
    return json(res, 200, {
      ok: true, config: safeConfigWithAsrStatus(result.config), configConflict: getConfigConflict()
    });
  }));

  // 配置冲突时用户选择“重新加载磁盘配置”：丢内存快照、重新读盘，并按与保存路径相同的
  // 口径重排所有缓存配置的子系统；单个子系统起不来只记警告，不把整次重载判失败。
  router.add('POST', '/api/config/reload', guard.serialize(async (req, res) => {
    // A hot reload is not a resume or an exclusive activation. Compare
    // installed values (not a temporary recovery stop) before committing.
    const previous = structuredClone(getConfig());
    let loaded;
    let reason = '磁盘配置无效或已变化，未重载。请检查文件后再试。';
    try {
      loaded = reloadConfig((candidate, current) => {
        if (isRemoteBinding(getBoundServerHost()) && !String(candidate.server?.token || '').trim()) {
          reason = '磁盘配置没有控制台令牌，远程操作可能失联，请先恢复 server.token 再重载。';
          throw new Error('token');
        }
        const { mode, paused } = candidate.runtime || {};
        if (!['active', 'observe'].includes(mode) || typeof paused !== 'boolean'
          || mode !== current?.runtime?.mode || paused !== current?.runtime?.paused) {
          reason = '磁盘中的运行模式或暂停状态与当前配置不符。请还原这两项，并通过控制页切换。';
          throw new Error('runtime');
        }
      });
    } catch {
      return json(res, 409, { ok: false, code: 'CONFIG_RELOAD_REJECTED', error: reason });
    }
    const { config: next, warnings } = await applyRuntime(previous, loaded, { reload: true });
    auditWrite('config.reload', 'config', { req, changed: changedTopKeys(previous, next) });
    emit('status', { configUpdated: true });
    checked.revisionHeader(res, next);
    return json(res, 200, {
      ok: true,
      config: safeConfigWithAsrStatus(next),
      configConflict: getConfigConflict(),
      ...(warnings.length ? { warnings } : {})
    });
  }));

}
