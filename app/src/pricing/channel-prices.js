// 每渠道一份价目表：用户给某个渠道配一个 URL，我们拉它的价目，
// 拉到的价只在该渠道的调用上生效（用户手填的渠道价仍然优先）。
//
// 与 src/pricing/price-feed.js 的分工：
//   price-feed     一张全局表，按模型 id 覆盖内置表（项目/社区共享的公共参考价）
//   channel-prices 按渠道分表（用户自己那家渠道的实付价目）
// 存储：data/channel-prices.json —— 拉取结果与状态落盘，重启先用缓存；
// 配置：api.channelPriceFeeds = [{ vendor, url }]（用户意图留在 config 里）。
//
// 约束沿用 price-feed：全异步、错误都吞进状态、任何函数都不把异常抛给调用方。
import { readChannelCache, writeChannelCache, retireChannelCache } from '../core/channel-cache.js';
import { getConfig, updateConfig } from '../core/config.js';
import { setChannelPrices, vendorOfConfig } from './model-prices.js';
import { normalizePriceFeed } from './price-feed.js';
import { probeChannelPrices } from './price-probe.js';
import { fetchJsonSafe, isPriceTaskCurrent } from './safe-fetch-json.js';

const FETCH_TIMEOUT_MS = 15000;
const DAY = 24 * 3600 * 1000;

// 每次登记变更都换一个对象，每次拉取再换一个任务。地址和渠道名即使改回原值，
// 两个对象的身份也不会回到上一轮。同一渠道的旧任务不能影响别的渠道。
const registrations = new Map();
const tasks = new Map();
const feeds = Object.create(null);
const autoProbeAt = Object.create(null);
const removedAt = Object.create(null);
let runtime = {};
let loaded = false;

// 未登记的缓存既不注入也不据此断言用户删除。启动时配置可能只是解析失败
// 后的默认空表，原有缓存需保留到可信的登记恢复或明确撤销为止。
const dormant = Object.create(null);
function readCache() {
  if (loaded) return true;
  try {
    const data = readChannelCache();
    Object.assign(autoProbeAt, data.autoProbeAt);
    Object.assign(removedAt, data.removedAt);
    Object.assign(dormant, data.feeds);
    loaded = true;
    return true;
  } catch {
    return false;
  }
}

function writeFile() {
  if (!loaded) return false;
  try {
    writeChannelCache({ version: 1, feeds: { ...dormant, ...feeds }, autoProbeAt, removedAt });
    return true;
  } catch { return false; }
}

function persistRemoval(vendors) {
  try {
    retireChannelCache(vendors);
    return true;
  } catch { return false; }
}

const trim = value => String(value || '').trim();
// 手工登记即使地址填错了，也不能由自动探测再追加一条同名记录。
function alreadyListed(list, vendor) {
  return Array.isArray(list) && list.some(row => trim(row?.vendor) === vendor);
}

function configuredFeeds(list) {
  const map = new Map();
  for (const row of Array.isArray(list) ? list : []) {
    const vendor = trim(row?.vendor), url = trim(row?.url);
    if (vendor && url && !map.has(vendor)) map.set(vendor, { url, auto: row.auto === true });
  }
  return map;
}

function restore(vendor, target, row) {
  // 旧缓存只有成功且地址一致时才能确定来源。失败条目的 url 记的是最后一次尝试，
  // 无法由它确认表的来源。新格式在失败时仍会记录原登记地址和命中地址。
  if (!row || row.url !== target || Object.hasOwn(removedAt, vendor) || !row.prices) return;
  const sourceTarget = trim(row.sourceTarget) || (row.ok === true ? target : '');
  const sourceUrl = trim(row.sourceUrl) || (row.ok === true ? target : '');
  if (!sourceTarget || !sourceUrl) return;
  const norm = normalizePriceFeed({ prices: row.prices });
  if (!norm) return;
  feeds[vendor] = { ...row, sourceTarget, sourceUrl, prices: norm.prices, count: Object.keys(norm.prices).length };
  setChannelPrices(vendor, norm.prices);
}

function cancel(vendor) {
  const task = tasks.get(vendor);
  tasks.delete(vendor);
  task?.controller.abort();
}

function revoke(vendor) {
  cancel(vendor);
  registrations.delete(vendor);
  removedAt[vendor] = Date.now();
  delete dormant[vendor];
  delete feeds[vendor];
  setChannelPrices(vendor, null);
}

function register(vendor, entry) {
  const previous = registrations.get(vendor);
  if (previous?.url === entry.url && previous.auto === entry.auto) return;
  cancel(vendor);
  registrations.set(vendor, entry);
  delete removedAt[vendor];
  const feed = feeds[vendor];
  if (feed && feed.url !== entry.url) {
    Object.assign(feed, { url: entry.url, ok: false, error: '', fetchedAt: 0, auto: entry.auto });
  }
}

/** 和配置安装同步撤销旧任务。只读一次磁盘，避免热更新重新装入删除前或写盘失败前的缓存。 */
export function invalidateChannelPrices(feedsConfig = [], options = {}) {
  const next = { ...runtime, ...options };
  if (next.signal?.aborted) return;
  next.allowPrivate ??= getConfig().security?.allowPrivatePriceHosts === true;
  if (runtime.signal !== next.signal || runtime.allowPrivate !== next.allowPrivate) {
    for (const vendor of tasks.keys()) cancel(vendor);
  }
  runtime = next;
  if (!readCache()) return;
  const wanted = configuredFeeds(feedsConfig);
  const deleted = [];
  for (const vendor of new Set([...registrations.keys(), ...Object.keys(feeds)])) {
    if (!wanted.has(vendor)) {
      revoke(vendor);
      deleted.push(vendor);
    }
  }
  for (const [vendor, entry] of wanted) {
    if (Object.hasOwn(dormant, vendor)) {
      try { restore(vendor, entry.url, dormant[vendor]); } catch { /* 单条损坏只需重拉本渠道 */ }
    }
    delete dormant[vendor];
    register(vendor, entry);
  }
  if (deleted.length) persistRemoval(deleted);
}

/** 启动与重载不重复发起同一登记已有的刷新，也不把磁盘上的旧表盖回内存。 */
export function initChannelPrices(feedsConfig = [], options = {}) {
  invalidateChannelPrices(feedsConfig, options);
  if (runtime.signal?.aborted || options.signal?.aborted) return;
  for (const [vendor, entry] of registrations) {
    const feed = feeds[vendor];
    if (tasks.get(vendor)?.current()) continue;
    if (feed?.url === entry.url && feed.fetchedAt && Date.now() - feed.fetchedAt < DAY
        && ((feed.ok === true && feed.sourceTarget === entry.url) || entry.attempted)) continue;
    refreshChannelFeed(vendor, entry.url).catch(() => {});
  }
}

function start(vendor, options, valid) {
  cancel(vendor);
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, runtime.signal, options.signal].filter(Boolean));
  const task = {
    controller, signal,
    current: () => tasks.get(vendor) === task && !signal.aborted && isPriceTaskCurrent(options) && isPriceTaskCurrent({ current: valid }),
    fetchImpl: options.fetchImpl ?? runtime.fetchImpl,
    timeoutMs: Number(options.timeoutMs ?? runtime.timeoutMs) || FETCH_TIMEOUT_MS,
    allowPrivate: options.allowPrivate ?? runtime.allowPrivate ?? getConfig().security?.allowPrivatePriceHosts === true
  };
  tasks.set(vendor, task);
  return task;
}

function finish(vendor, task) {
  if (tasks.get(vendor) === task) tasks.delete(vendor);
}

function receipt(options, ok, cacheWritten = null, superseded = false) {
  const rows = channelPriceStatus();
  return options.receipt ? { feeds: rows, ok, cacheWritten, superseded } : rows;
}

async function fetchTable(url, task) {
  try {
    const payload = await fetchJsonSafe(url, task);
    const norm = normalizePriceFeed(payload);
    if (norm) return { ok: true, prices: norm.prices, sourceUrl: url, skipped: norm.dropped };
  } catch { /* 直接拉失败时尝试该渠道的公开价目和倍率表 */ }
  if (!task.current()) return { superseded: true };
  return probeChannelPrices({ url, ...task });
}

function install(vendor, url, result, auto) {
  delete dormant[vendor];
  const previous = feeds[vendor];
  const prices = result.ok ? result.prices : previous?.prices || {};
  feeds[vendor] = {
    url, auto,
    sourceUrl: result.ok ? result.sourceUrl : previous?.sourceUrl || '',
    sourceTarget: result.ok ? url : previous?.sourceTarget || '',
    ok: result.ok, error: result.error || '', fetchedAt: Date.now(),
    count: Object.keys(prices).length,
    dropped: result.ok ? result.skipped || 0 : previous?.dropped || 0,
    prices
  };
  setChannelPrices(vendor, prices);
  return writeFile();
}

/** 支持模块单独拉取从未登记的渠道；已有登记必须匹配，已删除的渠道须先重新登记。 */
export async function refreshChannelFeed(vendor, url, options = {}) {
  const v = trim(vendor), target = trim(url);
  const stale = () => receipt(options, false, null, true);
  if (!v || !target) return receipt(options, false);
  if (runtime.signal?.aborted || !isPriceTaskCurrent(options)) return stale();
  if (!readCache()) return receipt(options, false, false);
  const configured = () => configuredFeeds(getConfig().api?.channelPriceFeeds).get(v);
  const live = configured();
  if (live && live.url !== target) return stale();
  if (live) register(v, live);
  const entry = registrations.get(v);
  if (Object.hasOwn(removedAt, v) || (entry && entry.url !== target)) return stale();
  const task = start(v, options, () => registrations.get(v) === entry && (!live || configured()?.url === target));
  try {
    const result = await fetchTable(target, task).catch(() => ({ ok: false, error: '价目表内容无效' }));
    if (!task.current() || result.superseded) return stale();
    if (entry) entry.attempted = true;
    return receipt(options, result.ok, install(v, target, result, entry?.auto === true));
  } finally {
    finish(v, task);
  }
}

export function removeChannelFeed(vendor, options = {}) {
  const v = trim(vendor);
  if (!v) return receipt(options, false);
  if (runtime.signal?.aborted || !isPriceTaskCurrent(options)) return receipt(options, false, null, true);
  revoke(v);
  return receipt(options, true, persistRemoval([v]));
}

/** url 是登记地址；sourceTarget 和 sourceUrl 是生效表拉取时的登记地址与实际命中地址。 */
export function channelPriceStatus() {
  return Object.entries(feeds).map(([vendor, feed]) => ({
    vendor, url: feed.url, sourceUrl: feed.sourceUrl, sourceTarget: feed.sourceTarget,
    sourceStale: Boolean(feed.sourceTarget) && feed.sourceTarget !== feed.url,
    ok: feed.ok === true, error: String(feed.error || ''),
    fetchedAt: Number(feed.fetchedAt || 0), count: Number(feed.count || 0),
    dropped: Number(feed.dropped || 0), auto: feed.auto === true
  })).sort((a, b) => a.vendor.localeCompare(b.vendor));
}

export function channelPriceCounts() {
  return Object.fromEntries(Object.entries(feeds).map(([vendor, feed]) => [vendor, Object.keys(feed.prices).length]));
}

/** 自动探测只在成功登记实际命中地址后启用。合法启动即记下限频时间，失败也保留。 */
export async function maybeAutoProbeChannel({ baseUrl, vendor, feedsConfig = [], options = {} } = {}) {
  const url = trim(baseUrl), channel = trim(vendor);
  let task;
  const stale = () => ({ probed: !!task, ok: false, superseded: true, reason: 'superseded' });
  try {
    if (!channel || !/^https?:\/\//i.test(url)) return { probed: false, reason: 'no-target' };
    if (runtime.signal?.aborted || !isPriceTaskCurrent(options)) return stale();
    if (!readCache()) return { probed: false, reason: 'unavailable' };
    const read = options.getConfig || getConfig;
    const initial = read();
    const allowPrivate = initial.security?.allowPrivatePriceHosts === true;
    if (registrations.has(channel) || alreadyListed(feedsConfig, channel)
      || alreadyListed(initial.api?.channelPriceFeeds, channel)) return { probed: false, reason: 'configured' };
    if (Object.hasOwn(removedAt, channel) || Object.hasOwn(dormant, channel)) return { probed: false, reason: 'removed' };
    if (Object.hasOwn(autoProbeAt, channel) && Date.now() - autoProbeAt[channel] < DAY) {
      return { probed: false, reason: 'recent' };
    }
    const valid = () => {
      const cfg = read();
      return !registrations.has(channel) && !Object.hasOwn(removedAt, channel)
        && Array.isArray(cfg.api?.channelPriceFeeds) && !alreadyListed(cfg.api.channelPriceFeeds, channel)
        && (cfg.security?.allowPrivatePriceHosts === true) === allowPrivate
        && trim(cfg.api?.baseUrl) === url && trim(vendorOfConfig(cfg)) === channel;
    };
    if (!valid() || tasks.has(channel)) return stale();
    task = start(channel, { ...options, allowPrivate, timeoutMs: options.timeoutMs || 12000 }, valid);
    if (!task.current()) return stale();
    autoProbeAt[channel] = Date.now();
    writeFile();
    const probe = await probeChannelPrices({ ...task, url });
    if (!task.current() || probe.superseded) return stale();
    if (!probe.ok || !probe.sourceUrl) return { probed: true, ok: false, error: probe.error || '没有识别到价目' };
    const commit = () => {
      if (!task.current()) return stale();
      const rows = read().api?.channelPriceFeeds || [];
      const row = { vendor: channel, url: probe.sourceUrl, auto: true };
      const write = options.updateConfig || updateConfig;
      const installed = write({ api: { channelPriceFeeds: [...rows, row] } }, { protectedWrite: true });
      // 自己的写入已推进版本，不再用旧票据核对；复核实际安装的登记与停机信号。
      if (task.signal.aborted || tasks.get(channel) !== task
        || configuredFeeds(installed?.api?.channelPriceFeeds).get(channel)?.url !== row.url
        || configuredFeeds(read().api?.channelPriceFeeds).get(channel)?.url !== row.url) {
        return { probed: true, ok: false, error: '未能确认渠道价目表登记' };
      }
      registrations.set(channel, { url: row.url, auto: true, attempted: true });
      const cacheWritten = install(channel, row.url, probe, true);
      return { probed: true, ok: true, count: probe.modelCount, kind: probe.kind, cacheWritten };
    };
    return options.serialize ? await options.serialize(commit)() : commit();
  } catch (error) {
    return { probed: !!task, ok: false, error: String(error?.message ?? error) };
  } finally {
    finish(channel, task);
  }
}
