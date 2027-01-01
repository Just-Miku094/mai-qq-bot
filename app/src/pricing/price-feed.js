// 远程价格表：从自托管 URL 拉取模型价格，按 id 覆盖内置表。
//
// 设计原则（按需求定死，勿改）：
//   1. 本地永远有一张表可用：内置表（代码里）+ 拉到的表落盘缓存，
//      服务器挂了、重启了、断网了都不影响查价
//   2. 定期拉取：启动时拉一次，之后每 24 小时重拉；失败过 3 小时再试
//   3. 对正常使用**零影响**：拉取全异步（不阻塞启动/请求），所有错误
//      都被吞进状态字段，这个模块的任何函数都不允许把异常抛给调用方
//
// 工作方式：
//   1. 启动时先应用磁盘缓存（上次拉到的表），再联网拉新
//   2. 之后每小时检查一次：成功表超过 24h 就重拉；上次失败超过 3h 就重试
//   3. 拉取失败不清表 —— 远程缓存 > 内置表，总有一张表可用
//
// 远程 JSON 格式（兼容四种外形，方便直接复用各种导出物）：
//   { "deepseek-v4-flash": { "in": 1.5, "out": 4.5, "cached": 0.05 } }   // 裸 map
//   { "prices": { ...同上... } }                                          // 带包裹
//   { "prices": [ { "id": "...", "in": 1.5, ... } ] }                     // 数组（listOfficialPrices 的产物）
//   [ { "id": "...", ... } ]                                              // 裸数组
// 条目字段：in/out 必填数字（元/百万 token），cached 可 null，
//           peak/image/note/src 可选，与内置表条目同构。
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, getConfig } from '../core/config.js';
import { setRemotePrices } from './model-prices.js';
import { fetchJsonSafe, isPriceTaskCurrent } from './safe-fetch-json.js';

const CACHE_FILE = path.join(DATA_DIR, 'price-feed-cache.json');
const FETCH_TIMEOUT_MS = 10000;
const SUCCESS_INTERVAL_MS = 24 * 3600 * 1000;        // 成功后 24h 再拉
const FAILURE_RETRY_MS = 3 * 3600 * 1000;            // 失败过 3 小时重试
const TICK_MS = 3600 * 1000;                         // 每小时检查一次是否该拉

/**
 * 默认远程价格表：项目自己的 prices.json（仓库根目录那份，与内置表同结构）。
 * 留空即用这两个候选：优先 jsDelivr CDN（国内一般可达），raw.githubusercontent 只作兜底。
 * 想用自己的表就填 URL；`none` 表示完全不用远程表（只用内置表）。
 */
const DEFAULT_FEED_URLS = [
  'https://cdn.jsdelivr.net/gh/sakurawwwxh/qq-agent-plus@main/prices.json',
  'https://raw.githubusercontent.com/sakurawwwxh/qq-agent-plus/main/prices.json'
];
const DISABLED_VALUES = new Set(['none', 'off', 'false', '0', 'disabled']);

/** 配置值 → 候选地址列表（空 = 项目默认；'none' = 关闭）。 */
export function priceFeedTargets(configured) {
  const raw = String(configured ?? '').trim();
  if (DISABLED_VALUES.has(raw.toLowerCase())) return [];
  if (raw) return [raw];
  return [...DEFAULT_FEED_URLS];
}

const status = {
  url: '',
  enabled: false,
  source: 'builtin',      // 'remote' = 在线拉的 | 'cache' = 磁盘缓存 | 'builtin' = 内置表
  fetchedAt: 0,           // 上次拉取（尝试）时间
  ok: false,              // 上次拉取是否成功
  error: '',
  sourceUrl: '',         // 实际生效的那个地址（默认会给两个候选）
  tag: '',                // 候选地址组合的指纹（缓存校验用）
  count: 0,               // 生效的远程条目数
  aliasCount: 0,          // 生效的远程别名数
  dropped: 0              // 校验被丢弃的条目数
};

// 每次启用、换址或切换网络策略都创建独立对象，地址换回去也不会复用旧任务。
let cycle = null;
let inFlight = null;
let runtime = {};

/**
 * 取一个价格数字：只接受"真的写了非负数字"（数字或数字串）。
 * null / 空串 / 布尔 / 负数 / 非数字串一律算坏值 —— `Number(null) === 0`、
 * `Number('') === 0` 会把它们悄悄变成"0 元免费价"，这正是本文档最忌讳的
 * "未定价 ≠ 免费"（见 docs/model-prices.md）。
 */
function priceNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  return null;
}

/** 校验并规范化一条价格条目；不合格返回 null。 */
function normEntry(v) {
  if (!v || typeof v !== 'object') return null;
  const inVal = priceNumber(v.in), outVal = priceNumber(v.out);
  // 写了但写坏（null / 空串 / 负数 / 非数字）→ 整条丢弃，绝不当成 0 元
  if ((Object.hasOwn(v, 'in') && inVal === null) || (Object.hasOwn(v, 'out') && outVal === null)) return null;
  // 两边都没写数字：坏条目（0/0 是写出来的合法免费价，不算坏）
  if (inVal === null && outVal === null) return null;
  const e = {
    in: inVal ?? 0,
    out: outVal ?? 0,
    cached: priceNumber(v.cached)
  };
  if (v.peak && typeof v.peak === 'object') {
    const pi = priceNumber(v.peak.in), po = priceNumber(v.peak.out), pc = priceNumber(v.peak.cached);
    // peak 里某一档写坏时退回基础价即可，不因为一条坏数据丢掉整条价目
    e.peak = {
      in: pi ?? e.in,
      out: po ?? e.out,
      cached: pc ?? e.cached
    };
  }
  // 图片计费规则结构各异（capped/pixel/unknown），原样透传，由 imageTokens 解读
  if (v.image && typeof v.image === 'object') e.image = v.image;
  if (typeof v.note === 'string' && v.note) e.note = v.note;
  // 计费方式（token / flat 包月 / none 本地不计费）也允许由表提供
  const billing = String(v.billing ?? '').trim().toLowerCase();
  if (billing === 'flat') {
    e.billing = 'flat';
    const amount = Number(v.amount);
    e.amount = Number.isFinite(amount) && amount > 0 ? amount : 0;
    e.period = String(v.period ?? '').trim().toLowerCase() === 'day' ? 'day' : 'month';
  } else if (billing === 'none') {
    e.billing = 'none';
  }
  e.src = typeof v.src === 'string' && v.src ? v.src : 'remote';
  return e;
}

/**
 * 校验并规范化远程价格表的整个载荷。
 * 顺带接受可选的 aliases（{ "渠道叫法": "表内条目名" }），
 * 让别名表也能随远程价格表更新，不必等发版。
 * @returns {{ prices: object, aliases: object, dropped: number } | null} 载荷完全不可用返回 null
 */
export function normalizePriceFeed(data, { preserveModelCase = false } = {}) {
  if (!data || typeof data !== 'object') return null;

  // 四种外形 → 统一的 [id, entry] 列表
  let pairs = [];
  let rawAliases = null;
  if (Array.isArray(data)) {
    pairs = data.map((x) => [x?.id, x]);
  } else if (Array.isArray(data.prices)) {
    pairs = data.prices.map((x) => [x?.id, x]);
    rawAliases = data.aliases;
  } else if (data.prices && typeof data.prices === 'object') {
    pairs = Object.entries(data.prices);
    rawAliases = data.aliases;
  } else {
    // 裸 map：排除明显的元数据键，避免把 {"updated": "..."} 当成模型
    rawAliases = data.aliases;
    pairs = Object.entries(data).filter(([k]) => !/^(updated|version|meta|comment|aliases)$/i.test(k));
  }

  const prices = {};
  let dropped = 0;
  for (const [id, v] of pairs) {
    // Global feeds are case-insensitive. An explicit import writes exact custom price keys.
    const model = String(id ?? '').trim();
    const key = preserveModelCase ? model : model.toLowerCase();
    const e = normEntry(v);
    if (!key || !e || ['__proto__', 'constructor', 'prototype'].includes(key)) { dropped++; continue; }
    prices[key] = e;
  }
  // 空表一律判失败：返回 {} / {prices:[]} / 只有元数据键时，若当成成功就会
  // setRemotePrices({}) 清掉已生效的远程覆盖价，还会把空表写进磁盘缓存跨重启保留。
  if (!Object.keys(prices).length) return null;

  const aliases = {};
  if (rawAliases && typeof rawAliases === 'object' && !Array.isArray(rawAliases)) {
    for (const [from, to] of Object.entries(rawAliases)) {
      const key = String(from ?? '').trim().toLowerCase();
      if (!key) continue;
      // 字符串 = 永久别名；对象 = 带时间区间，原样透传给查价层
      if (typeof to === 'string') {
        const value = to.trim().toLowerCase();
        if (value && key !== value) aliases[key] = value;
        continue;
      }
      if (to && typeof to === 'object' && to.to) aliases[key] = { ...to, to: String(to.to).trim().toLowerCase() };
    }
  }
  return { prices, aliases, dropped };
}

/** 应用一张表：注入查价层 + 更新状态。 */
function applyPrices(prices, source, aliases = null) {
  setRemotePrices(prices, aliases);
  status.source = source;
  status.count = Object.keys(prices).length;
  status.aliasCount = aliases ? Object.keys(aliases).length : 0;
}

/** 启动时先吃磁盘缓存（地址组合对得上才用）。 */
function applyDiskCache(targets, tag) {
  try {
    const data = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    if (data?.tag !== tag || !targets.includes(data.url)) return false;   // 缓存是另一组地址的，不能用
    const norm = normalizePriceFeed({ prices: data.prices, aliases: data.aliases });
    if (!norm) return false;
    applyPrices(norm.prices, 'cache', norm.aliases);
    status.dropped = norm.dropped;
    status.sourceUrl = String(data.url || '');
    return true;
  } catch {
    return false;
  }
}

function writeDiskCache(tag, url, prices, aliases) {
  const tmp = `${CACHE_FILE}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const data = { tag, url, fetchedAt: status.fetchedAt, prices, aliases };
    fs.writeFileSync(tmp, JSON.stringify(data), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, CACHE_FILE);
    return true;
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* 没有临时文件 */ }
    return false;
  }
}

function stopTimer() {
  if (cycle?.timer) clearInterval(cycle.timer);
  runtime.signal?.removeEventListener('abort', stopTimer);
}

// 配置安装后立即执行。这里没有网络等待，真正的刷新由 initPriceFeed 安排。
function selectCycle(configured, allowPrivate) {
  const targets = priceFeedTargets(configured);
  const key = JSON.stringify(targets);
  status.url = String(configured ?? '').trim();
  if (cycle?.key === key && cycle.allowPrivate === allowPrivate && cycle.signal === runtime.signal) return cycle;
  stopTimer();
  inFlight?.controller.abort();
  cycle = { key, targets, allowPrivate, signal: runtime.signal, timer: null, attempted: false };
  Object.assign(status, { enabled: !!targets.length, tag: targets.join(','), fetchedAt: 0, ok: false, error: '' });
  if (!targets.length) {
    // 关闭立即撤掉价格和别名，但保留磁盘缓存供以后同址重启。
    applyPrices({}, 'builtin');
    status.sourceUrl = '';
    status.dropped = 0;
  }
  return cycle;
}

export function invalidatePriceFeed(configured, options = {}) {
  const next = { ...runtime, ...options };
  if (next.signal?.aborted) return;
  if (next.signal !== runtime.signal) stopTimer();
  runtime = next;
  selectCycle(configured, runtime.allowPrivate ?? getConfig().security?.allowPrivatePriceHosts === true);
}

function superseded() {
  return { ...priceFeedStatus(), ok: false, superseded: true, cacheWritten: null };
}

/** 同一轮、同一组地址才可复用。换址仍串行，排队时失效的任务不再发请求。 */
export function refreshPriceFeed(configured, options = {}) {
  if (!isPriceTaskCurrent(options) || runtime.signal?.aborted) return Promise.resolve(superseded());
  const allowPrivate = options.allowPrivate ?? runtime.allowPrivate ?? getConfig().security?.allowPrivatePriceHosts === true;
  const selected = selectCycle(configured, allowPrivate);
  if (!selected.targets.length) {
    return Promise.resolve({ ...priceFeedStatus(), superseded: false, cacheWritten: null });
  }
  if (inFlight?.cycle === selected && inFlight.current()) {
    return inFlight.promise.then(result => isPriceTaskCurrent(options) ? result : superseded());
  }
  const previous = inFlight;
  previous?.controller.abort();
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, selected.signal, options.signal].filter(Boolean));
  const current = () => selected === cycle && !signal.aborted && isPriceTaskCurrent(options);
  const run = () => refreshOnce(selected, {
    signal, current, allowPrivate, fetchImpl: options.fetchImpl ?? runtime.fetchImpl,
    timeoutMs: Number(options.timeoutMs ?? runtime.timeoutMs) || FETCH_TIMEOUT_MS
  });
  const promise = previous ? previous.promise.then(run, run) : run();
  inFlight = { cycle: selected, controller, current, promise };
  const done = () => { if (inFlight?.promise === promise) inFlight = null; };
  promise.then(done, done);
  return promise;
}

async function refreshOnce(selected, options) {
  const failures = [];
  for (const url of selected.targets) {
    if (!options.current()) return superseded();
    try {
      const data = await fetchJsonSafe(url, options);
      const norm = normalizePriceFeed(data);
      if (!norm) throw new Error('JSON 里没有可用的价格条目');
      if (!options.current()) return superseded();
      selected.attempted = true;
      applyPrices(norm.prices, 'remote', norm.aliases);
      Object.assign(status, { ok: true, error: '', fetchedAt: Date.now(), dropped: norm.dropped, sourceUrl: url });
      const cacheWritten = writeDiskCache(status.tag, url, norm.prices, norm.aliases);
      return { ...priceFeedStatus(), superseded: false, cacheWritten };
    } catch (error) {
      failures.push(`${url}：${String(error?.cause?.message ?? error?.message ?? error)}`);
    }
  }
  if (!options.current()) return superseded();
  selected.attempted = true;
  Object.assign(status, { ok: false, error: failures.join('；'), fetchedAt: Date.now() });
  return { ...priceFeedStatus(), superseded: false, cacheWritten: null };
}

/** 启动注入停机信号。之后热更新只换配置，继续使用同一生命周期和定时器。 */
export function initPriceFeed(configured, options = {}) {
  invalidatePriceFeed(configured, options);
  if (options.signal?.aborted || runtime.signal?.aborted || !cycle?.targets.length || cycle.timer) return;
  const selected = cycle;
  const refresh = () => refreshPriceFeed(status.url).catch(() => {});
  if (!selected.attempted) {
    if (!selected.targets.includes(status.sourceUrl)) applyDiskCache(selected.targets, status.tag);
    refresh();
  }
  selected.timer = setInterval(() => {
    if (cycle !== selected || selected.signal?.aborted) return;
    const age = Date.now() - status.fetchedAt;
    if (age >= (status.ok ? SUCCESS_INTERVAL_MS : FAILURE_RETRY_MS)) refresh();
  }, TICK_MS);
  selected.timer.unref?.();
  selected.signal?.addEventListener('abort', stopTimer, { once: true });
}

/** 当前状态（给 /api/model-prices 与设置页展示）。 */
export function priceFeedStatus() {
  return {
    ...status,
    sourceStale: Boolean(status.sourceUrl) && !priceFeedTargets(status.url).includes(status.sourceUrl)
  };
}
