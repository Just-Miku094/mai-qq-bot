import { probeChannelPrices, capPrices } from '../../pricing/price-probe.js';
import { refreshChannelFeed, removeChannelFeed, invalidateChannelPrices } from '../../pricing/channel-prices.js';
import { refreshPriceFeed } from '../../pricing/price-feed.js';
import { vendorOfConfig } from '../../pricing/model-prices.js';
import { readConfigSnapshot } from '../../core/config.js';
import { browserRequest } from '../../core/provider-credentials.js';
import { isPlainObject } from '../../core/config-merge.js';
import { deviceGuard, stale } from '../config/device-guard.js';

const trim = v => typeof v === 'string' ? v.trim() : '';
const registered = cfg => Array.isArray(cfg.api?.channelPriceFeeds) ? cfg.api.channelPriceFeeds : [];
function validUrl(url) {
  try {
    const target = new URL(url);
    return ['http:', 'https:'].includes(target.protocol) && !target.username && !target.password;
  } catch { return false; }
}

export function registerPriceRoutes(router, deps = {}) {
  const { json, readBody, getConfig, updateConfig, auditWrite, modelPricesPayload, stopSignal } = deps;
  if (!router || !json || !readBody || !getConfig || !updateConfig || !auditWrite || !modelPricesPayload) {
    throw new Error('registerPriceRoutes 需要 router/json/readBody/getConfig/updateConfig/auditWrite/modelPricesPayload');
  }
  const guard = deviceGuard(router, deps);
  const driver = { probeChannelPrices, refreshChannelFeed, removeChannelFeed,
    invalidateChannelPrices, refreshPriceFeed, ...deps.priceDriver };
  const invalid = res => json(res, 400, { ok: false, code: 'PRICE_INPUT', error: '请检查渠道与价目表地址' });
  const failed = (res, committed) => json(res, 500, { ok: false, committed,
    code: 'PRICE_FAILED', error: committed ? '配置已保存，请刷新核对价格状态' : '操作未完成，请刷新核对' });

  // Only local, synchronous operations run in the configuration queue. Keep the
  // signed snapshot *after* our own write, before yielding to another request.
  const prepare = guard.serialize((req, res, kind, body, job) => {
    const blocked = guard.check(req, res);
    const refuse = response => ({ response });
    if (blocked) return refuse(blocked.response);
    if (job.signal.aborted) return refuse(guard.unavailable(res));
    const web = browserRequest(req.headers) || req.headers?.['sec-fetch-site'];
    if (web && (req.headers?.['x-config-operation'] !== 'feeds'
      || req.headers?.['x-config-device-client'] !== 'mounted-v1')) return refuse(stale(json, res));
    if (!isPlainObject(body)) return refuse(invalid(res));
    const cfg = getConfig();
    const vendor = trim(body.vendor);
    let url = trim(body.url);
    const options = { allowPrivate: cfg.security?.allowPrivatePriceHosts === true };
    let removed;
    if (kind === 'probe') {
      if (Object.hasOwn(body, 'url') && typeof body.url !== 'string') return refuse(invalid(res));
      url ||= trim(cfg.api?.baseUrl);
      if (!validUrl(url)) return refuse(invalid(res));
    } else if (kind !== 'global') {
      if (!vendor || vendor.length > 256 || ['__proto__', 'prototype', 'constructor'].includes(vendor)) {
        return refuse(invalid(res));
      }
      const feeds = registered(cfg);
      const matches = feeds.filter(f => trim(f?.vendor) === vendor);
      if (kind !== 'add') {
        if (matches.length !== 1 || ((web || Object.hasOwn(body, 'url')) && trim(matches[0].url) !== url)) {
          return refuse(stale(json, res));
        }
        url = trim(matches[0].url);
      }
      if (kind !== 'remove' && !validUrl(url)) return refuse(invalid(res));
      if (kind !== 'refresh') {
        const next = feeds.filter(f => trim(f?.vendor) !== vendor);
        if (kind === 'add') next.push({ vendor, url });
        updateConfig({ api: { channelPriceFeeds: next } }, { protectedWrite: true });
        job.committed = true;
        if (kind === 'remove') removed = driver.removeChannelFeed(vendor, { receipt: true });
        else driver.invalidateChannelPrices(next, options);
        auditWrite(kind === 'add' ? 'channel-prices.save' : 'channel-prices.remove',
          'channel-prices', { req, changed: ['api'] });
      }
    }
    const revision = job.committed ? guard.revisions.issue(readConfigSnapshot()) : req.headers['x-config-revision'];
    const current = () => {
      if (job.signal.aborted || guard.stopping() || req.aborted || res.destroyed || req.socket?.destroyed) return false;
      try { return guard.revisions.matches(revision, readConfigSnapshot()); } catch { return false; }
    };
    return { cfg, url, vendor, removed, options: { ...options, current, signal: job.signal, receipt: true } };
  });

  async function dispatch(plan, kind, body) {
    const { options, vendor, url, cfg } = plan;
    if (kind === 'remove') return plan.removed;
    if (kind === 'global') return driver.refreshPriceFeed(cfg.api?.priceRemoteUrl ?? '', options);
    if (kind !== 'probe') return driver.refreshChannelFeed(vendor, url, options);
    return driver.probeChannelPrices({ ...options, preserveModelCase: true, url, usdRate: body.usdRate,
      timeoutMs: Math.min(30000, Math.max(3000, Number(body.timeoutMs) || 12000)) });
  }

  const handler = kind => async (req, res) => {
    if (guard.stopping() || stopSignal?.aborted) return guard.unavailable(res);
    const disconnect = new AbortController();
    const cancel = () => disconnect.abort();
    const job = { committed: false, signal: AbortSignal.any([disconnect.signal, stopSignal].filter(Boolean)) };
    req.once?.('aborted', cancel);
    res.once?.('close', cancel);
    try {
      const body = await readBody(req);
      const plan = await prepare(req, res, kind, body, job);
      if ('response' in plan) return plan.response;
      const result = plan.options.current() ? await dispatch(plan, kind, body) : null;
      if (guard.stopping() || job.signal.aborted) return guard.unavailable(res);
      if (!plan.options.current() || !result || result.superseded) {
        return json(res, 409, { ok: false, code: 'CONFIG_STALE', committed: job.committed, superseded: true,
          error: job.committed ? '配置已保存，拉取已被取代，请刷新核对' : '操作已被取代，请刷新核对' });
      }
      guard.header(res, getConfig());
      if (kind === 'probe') {
        const { ok, kind: format, sourceUrl, usdRate, group, groupRatio, modelCount, skipped, tried, error } = result;
        return json(res, 200, { ok, kind: format, sourceUrl, usdRate, group, groupRatio, modelCount, skipped,
          tried, error, vendor: vendorOfConfig(plan.cfg) || '', prices: capPrices(result.prices || {}) });
      }
      const outcome = { committed: job.committed, refreshed: kind === 'remove' ? null : result.ok === true,
        cacheWritten: result.cacheWritten ?? null, superseded: false };
      if (kind === 'global') return json(res, 200, { ...modelPricesPayload(), ok: result.ok, ...outcome });
      return json(res, 200, { ok: true, ...outcome, feeds: result.feeds, vendor: plan.vendor });
    } catch (error) {
      if (job.signal.aborted || guard.stopping() || error?.httpStatus === 503) return guard.unavailable(res);
      if (!job.committed && error?.httpStatus === 409) return stale(json, res);
      if (!job.committed && error?.httpStatus === 400) return invalid(res);
      return failed(res, job.committed);
    } finally {
      req.off?.('aborted', cancel);
      res.off?.('close', cancel);
    }
  };
  router.add('POST', '/api/model-prices/probe', handler('probe'));
  router.add('POST', '/api/channel-prices', handler('add'));
  router.add('POST', '/api/channel-prices/refresh', handler('refresh'));
  router.add('POST', '/api/channel-prices/remove', handler('remove'));
  router.add('POST', '/api/model-prices/refresh', handler('global'));
}
