// 自定义服务改动与普通设置保存共享同一个队列。运行时搜索按请求读配置，无需重载。
import { randomUUID } from 'node:crypto';
import { customSearch, webSearch } from '../../llm/web-search.js';
import { sanitizeUserText } from '../../core/util.js';
import { isPlainObject } from '../../core/config-merge.js';
import { deviceGuard, stale } from '../config/device-guard.js';
import { checkSearchProviders, listedSearchTarget, validSearchEndpoint } from '../config/search-scope.js';

function publicEntry({ id, name, type, baseUrl, model, count, timeoutMs, apiKey }) {
  return { id, name, type, baseUrl, model, count, timeoutMs, hasApiKey: Boolean(String(apiKey || '').trim()) };
}

function upsert(ws, body) {
  if (!isPlainObject(body) || !validSearchEndpoint(body)
    || (Object.hasOwn(body, 'select') && typeof body.select !== 'boolean')
    || ['name', 'type', 'model', 'apiKey'].some(k => Object.hasOwn(body, k) && typeof body[k] !== 'string')) return;
  const providers = [...(ws.providers || [])];
  const baseUrl = body.baseUrl.trim();
  const type = (body.type || 'openai').toLowerCase();
  const found = providers.filter(p => p.baseUrl === baseUrl && (p.type || 'openai').toLowerCase() === type);
  if (found.length > 1 || (Object.hasOwn(body, 'id') && (!found.length || found[0].id !== body.id))) return;
  const previous = found[0];
  const key = body.apiKey?.trim();
  const entry = {
    ...previous,
    id: previous ? previous.id : 'sp_' + randomUUID(),
    name: body.name?.trim() || previous?.name || baseUrl,
    type, baseUrl,
    apiKey: key && key !== '******' ? key : previous?.apiKey || '',
    model: (body.model ?? previous?.model ?? '').trim(),
    count: Math.min(20, Math.max(1, Number(body.count) || previous?.count || 6)),
    timeoutMs: Math.max(5000, Number(body.timeoutMs) || previous?.timeoutMs || 20000)
  };
  if (previous) providers[providers.indexOf(previous)] = entry;
  else providers.push(entry);
  const patch = { providers };
  if (body.select === true) patch.provider = 'custom:' + entry.id;
  return { patch, receipt: { provider: publicEntry(entry) } };
}

function remove(ws, body) {
  const id = body?.id;
  if (typeof id !== 'string' || !id.trim() || id.trim() !== id) return;
  const providers = (ws.providers || []).filter(p => p.id !== id);
  if (providers.length + 1 !== ws.providers?.length) return;
  const patch = { providers };
  if (ws.provider === 'custom:' + id) patch.provider = 'bing';
  return { patch, receipt: { deletedId: id } };
}

export function registerSearchRoutes(router, deps = {}) {
  const { json, readBody, getConfig, updateConfig } = deps;
  if (!router || !json || !readBody || !getConfig || !updateConfig) {
    throw new Error('registerSearchRoutes 需要 router/json/readBody/getConfig/updateConfig');
  }
  const guard = deviceGuard(router, deps);
  const invalid = res => json(res, 400, {
    ok: false, code: 'CONFIG_INVALID', error: '请核对搜索服务、接口地址和密钥归属'
  });
  router.add('GET', '/api/search-providers', async (req, res) => {
    const providers = (getConfig().webSearch?.providers || []).map(publicEntry);
    return json(res, 200, { providers });
  });

  function change(prepare) {
    return guard.uploaded(readBody, (req, res, body) => {
      const blocked = guard.check(req, res);
      if (blocked) return blocked.response;
      const current = getConfig();
      const ws = current.webSearch || {};
      let action;
      try {
        action = prepare(ws, body);
        if (!action) return invalid(res);
        checkSearchProviders(current, { webSearch: { ...ws, ...action.patch } }, { webSearch: action.patch });
      } catch { return invalid(res); }
      let next;
      try {
        next = updateConfig({ webSearch: action.patch }, { protectedWrite: true });
      } catch (error) {
        if (error?.httpStatus === 409) return stale(json, res);
        if (error?.httpStatus === 503) return guard.unavailable(res);
        if (error?.httpStatus === 400) return invalid(res);
        return json(res, 500, { ok: false, code: 'CONFIG_WRITE_FAILED', error: '搜索设置未写入，请检查存储状态' });
      }
      guard.header(res, next);
      return json(res, 200, { ok: true, ...action.receipt, selected: next.webSearch.provider || 'bing' });
    });
  }
  router.add('POST', '/api/search-providers', change(upsert));
  router.add('DELETE', '/api/search-providers', change(remove));

  // 在队首同步确定目标并开始请求，外部 I/O 不占用写队列。回包时再检查版本。
  function probe(start) {
    const begin = guard.uploaded(readBody, (req, res, body) => {
      const blocked = guard.check(req, res);
      if (blocked) return blocked;
      const ws = getConfig().webSearch || {};
      const flight = start(ws, body || {});
      return flight ? { flight } : { response: invalid(res) };
    });
    return async (req, res) => {
      const pending = await begin(req, res);
      if (!pending?.flight) return pending && Object.hasOwn(pending, 'response') ? pending.response : pending;
      const result = await pending.flight;
      const blocked = guard.check(req, res);
      return blocked ? blocked.response : json(res, 200, result);
    };
  }
  router.add('POST', '/api/search-providers/test', probe((ws, body) => {
    const provider = body.providerId;
    if (!listedSearchTarget(ws, provider)) return;
    const startedAt = Date.now();
    return customSearch('qq agent 测试', provider).then(r => ({
      ok: true,
      result: { ok: true, count: r.results.length, sample: r.results[0]?.title || '', latencyMs: Date.now() - startedAt }
    })).catch(() => ({
      ok: true, result: { ok: false, note: '搜索失败，请核对接口设置', latencyMs: Date.now() - startedAt }
    }));
  }));
  router.add('POST', '/api/web-search/test', probe((ws, body) => {
    const provider = ws.provider || 'bing';
    const query = String(body.query ?? '').trim().slice(0, 120);
    if (!query || typeof provider !== 'string' || (Object.hasOwn(body, 'providerId') && body.providerId !== provider)) return;
    if (provider.toLowerCase().startsWith('custom:')
      && (provider !== provider.toLowerCase() || !listedSearchTarget(ws, provider))) return;
    if (provider.toLowerCase() === 'custom' && !validSearchEndpoint(ws.custom)) return;
    const startedAt = Date.now();
    return webSearch(query, { meme: body.meme === true }).then(result => {
      const sources = Array.isArray(result.sources) && result.sources.length ? result.sources : [provider];
      return {
        ok: true, query, meme: body.meme === true, sources,
        supplemented: sources.some(source => source !== 'bing'),
        count: result.results.length, latencyMs: Date.now() - startedAt,
        results: result.results.slice(0, 8).map(item => {
          const url = String(item?.url ?? '');
          return {
            title: sanitizeUserText(String(item?.title ?? '')).slice(0, 200),
            url: /^https?:\/\//i.test(url) ? url.slice(0, 500) : '',
            snippet: sanitizeUserText(String(item?.snippet ?? '')).slice(0, 400)
          };
        })
      };
    }).catch(() => ({ ok: false, error: '搜索失败，请核对接口设置', latencyMs: Date.now() - startedAt }));
  }));
}
