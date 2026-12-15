import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, getConfig } from '../core/config.js';
import { listSessionFiles, personaLabelOfPrompt, readSessionFile } from '../core/sessions.js';
import { shanghaiDayStart, todayKey } from '../core/util.js';
import { cachedTokensOfUsage } from '../llm/llm.js';
import {
  UNKNOWN_VENDOR, isPeakHour, modelLabel, priceAt, resolveModelPrice, splitModelLabel
} from '../pricing/model-prices.js';
import { extractMemoizedSessionUsage } from './usage-file-memo.js';

/**
 * 成本看板数据：按天 / 按会话 / 按群聚合最近 N 天的用量。
 *
 * 数据源是 data/sessions/*.json（会话留档），每个会话对象里已有
 * usage.{promptTokens, completionTokens, cachedTokens} 与 chatKey / model / rounds。
 * 没有历史汇总文件也能算 —— 直接扫留档即可。
 */
/**
 * 解析时间范围参数。
 *   'today' → 今天 00:00 起
 *   '24h'   → 最近 24 小时（滚动窗口，可能跨天）
 *   '3'|'7'|'14'|'30' → 最近 N 个自然日
 */
function resolveRange(raw) {
  const s = String(raw || '7').trim().toLowerCase();
  const now = Date.now();
  if (s === 'today') {
    return { mode: 'today', start: shanghaiDayStart(now), end: now, label: '今天' };
  }
  if (s === '24h') {
    return { mode: '24h', start: now - 24 * 60 * 60 * 1000, end: now, label: '最近 24 小时' };
  }
  if (s === 'all') {
    // 「全部」档：从最早记录算起（start=0 让文件预筛收下所有记录）。UI 的「全部」按钮
    // 此前落进下面的 Number('all')||7，标签和数据都变成"最近 7 天"（2026-10-12 审查）。
    return { mode: 'all', start: 0, end: now, label: '全部' };
  }
  const n = Math.min(30, Math.max(1, Number(s) || 7));
  // 按上海自然日：从 N-1 天前的 00:00 算起。
  return {
    mode: 'days',
    start: shanghaiDayStart(now) - (n - 1) * 24 * 60 * 60 * 1000,
    end: now,
    label: `最近 ${n} 天`
  };
}

/** 上海时区的 YYYY-MM-DD（用于按天分桶）。 */
function dayKeyOf(ts) {
  return todayKey(ts);
}

/** 把一个 Session 展开为与用量页完全相同的逐调用计价行。 */
function usageRowsForSession(s) {
  const started = Number(s?.startedAt) || 0;
  if (!started) return [];
  const base = {
    vendor: String(s.vendor || '').trim() || UNKNOWN_VENDOR,
    chatKey: String(s.chatKey || '(未知)'),
    sessionId: s.id
  };
  const calls = [];
  for (const m of (s.messages || [])) {
    const raw = m?.raw;
    if (!raw || typeof raw !== 'object') continue;
    const ru = raw.usage || {};
    const promptTokens = Number(ru.prompt_tokens) || 0;
    const completionTokens = Number(ru.completion_tokens) || 0;
    if (!promptTokens && !completionTokens) continue;
    calls.push({
      ...base,
      promptTokens,
      completionTokens,
      cachedTokens: cachedTokensOfUsage(ru),
      at: Number(raw.created) ? Number(raw.created) * 1000 : started,
      model: String(raw.model || s.model || '') || '(未知)',
      exact: true
    });
  }
  const rows = calls.length ? calls : (() => {
    const usage = s.usage || {};
    const promptTokens = Number(usage.promptTokens) || 0;
    const completionTokens = Number(usage.completionTokens) || 0;
    if (!promptTokens && !completionTokens) return [];
    return [{
      ...base,
      promptTokens,
      completionTokens,
      cachedTokens: Number(usage.cachedTokens) || 0,
      at: started,
      model: String(s.model || '') || '(未知)',
      exact: false
    }];
  })();
  return rows.map((row) => ({
    ...row,
    modelKey: modelLabel(row.vendor, row.model)
  }));
}

/** Session 详情使用的全局指标；成本与用量页共用同一计价函数。 */
function buildSessionMetrics(s) {
  const usage = s?.usage || {};
  const calls = Array.isArray(s?.callUsage) ? s.callUsage : [];
  const promptTokens = Number(usage.promptTokens) || 0;
  const completionTokens = Number(usage.completionTokens) || 0;
  const cachedTokens = Math.min(promptTokens, Number(usage.cachedTokens) || 0);
  const first = calls[0] || {};
  const firstPromptTokens = Number(first.promptTokens) || 0;
  const firstCachedTokens = Math.min(
    firstPromptTokens,
    Number(first.cachedTokens) || 0
  );
  const priced = costOfRows(usageRowsForSession(s));
  return {
    modelCalls: Number(usage.calls) || calls.length,
    firstCallCacheHitRate: firstPromptTokens ? firstCachedTokens / firstPromptTokens : 0,
    cacheHitRate: promptTokens ? cachedTokens / promptTokens : 0,
    promptTokens,
    completionTokens,
    cachedTokens,
    totalTokens: Number(usage.totalTokens) || promptTokens + completionTokens,
    toolCalls: (s?.messages || []).filter((message) => message?.toolCall).length,
    webSearchCount: Number(s?.webSearchCount) || 0,
    estimatedCost: priced.cost,
    costBreakdown: priced.breakdown,
    exactCostCalls: priced.exactCalls,
    unpricedCalls: priced.unpricedCalls || 0,
    // 包月/本地也要带给会话上下文面板：只有 unpriced 会漏掉"这次是按月付/不计费"
    flatCalls: priced.flatCalls || 0,
    localCalls: priced.localCalls || 0
  };
}

function lifecycleDeadline(thread) {
  if (!thread) return 0;
  if (thread.state === 'rollover_armed') {
    return Number(thread.resumeArmedUntil) || Number(thread.expiresAt) || 0;
  }
  const deadlines = [
    Number(thread.idleDeadline) || 0,
    Number(thread.hardDeadline) || 0,
    Number(thread.expiresAt) || 0
  ].filter((value) => value > 0);
  return deadlines.length ? Math.min(...deadlines) : 0;
}

function sessionLifecycleView(s, store, {
  now = Date.now(),
  threadCache = new Map()
} = {}) {
  if (s?.conversationMode !== 'lifecycle') return null;
  const chatKey = String(s.chatKey || '');
  const threadId = String(s.threadId || '');
  if (!threadId) {
    return {
      threadId: '',
      state: ['waiting', 'running'].includes(s.status) ? 'starting' : 'closed',
      disposition: '',
      openedAt: Number(s.threadOpenedAt) || 0,
      idleDeadline: 0,
      hardDeadline: 0,
      resumeArmedUntil: 0,
      expiresAt: 0,
      deadline: 0,
      remainingMs: 0,
      hardRemainingMs: 0,
      closeReason: String(s.threadCloseReason || ''),
      isCurrent: false
    };
  }

  let current = null;
  if (threadCache.has(chatKey)) {
    current = threadCache.get(chatKey);
  } else {
    current = store?.getConversationThread?.(chatKey, now) || null;
    threadCache.set(chatKey, current);
  }
  const isCurrent = current?.mode === 'lifecycle'
    && String(current.threadId || '') === threadId;
  const source = isCurrent ? current : {
    threadId,
    state: 'closed',
    disposition: '',
    openedAt: Number(s.threadOpenedAt) || 0,
    idleDeadline: Number(s.threadIdleDeadline) || 0,
    hardDeadline: Number(s.threadHardDeadline) || 0,
    resumeArmedUntil: Number(s.threadResumeArmedUntil) || 0,
    expiresAt: Number(s.threadExpiresAt) || 0,
    closeReason: String(s.threadCloseReason || '')
  };
  const deadline = isCurrent ? lifecycleDeadline(source) : 0;
  return {
    threadId,
    state: String(source.state || (isCurrent ? s.threadState : 'closed') || 'closed'),
    disposition: String(source.disposition || ''),
    openedAt: Number(source.openedAt) || 0,
    idleDeadline: Number(source.idleDeadline) || 0,
    hardDeadline: Number(source.hardDeadline) || 0,
    resumeArmedUntil: Number(source.resumeArmedUntil) || 0,
    expiresAt: Number(source.expiresAt) || 0,
    deadline,
    remainingMs: deadline ? Math.max(0, deadline - now) : 0,
    hardRemainingMs: isCurrent && Number(source.hardDeadline) > 0
      ? Math.max(0, Number(source.hardDeadline) - now)
      : 0,
    closeReason: String(source.closeReason || ''),
    isCurrent
  };
}

function buildSessionView(s, store, options = {}) {
  const lifecycle = sessionLifecycleView(s, store, options);
  return {
    ...s,
    // 列表走索引摘要（带 persona）；详情拿的是完整会话对象，只有 systemPrompt —— 这里补算，
    // 否则详情头部永远显示"没记录到角色卡"。
    persona: s.persona || personaLabelOfPrompt(s.systemPrompt),
    threadState: lifecycle?.state || s.threadState || null,
    lifecycle,
    sessionMetrics: buildSessionMetrics(s)
  };
}

/**
 * 收集时间窗内的所有"调用行"。
 * 每行是一次真实 API 调用（有 raw 时）或一次会话聚合（无 raw 时），
 * 都带自己的 token、发生时刻、模型、所属会话。
 */
// ── 用量行缓存 ──
// collectUsageRows 要遍历并 JSON.parse 全部会话文件。实测 300 个文件 / 25MB 时
// 单次约 200ms，而前端每 15 秒轮询一次、stats 与 breakdown 还各扫一遍。
// 注意：会话文件在运行期会被节流重写（sessions.js #persistThrottled），不是"写一次就不动"，
// 所以可靠性绑定在下面两条失效策略上，别把它当不可变数据用。
//
// 失效策略（双保险，任一条命中就重算）：
//   1. 文件集合变化：新增/删除会话文件（Issue #45：以前用目录 mtime，而运行中的会话每
//      2 秒 rename 重写一次会话文件 —— rename 会改目录 mtime，等于每次写盘都让缓存失效，
//      控制台开着时 /api/status 几乎每次都全量扫盘。文件名集合只在增删时变）。
//   2. TTL 到期：120 秒（见 USAGE_CACHE_TTL_MS），兜住"内容被改写但文件名不变"（会话结束时
//      的最终统计最多晚 2 分钟进用量页；顶栏的 token 数另有实时来源）。
//      用量统计不是实时数据，2 分钟的新鲜度可以接受。
//      另外前端还有一层：切过去先用上次数据立即渲染，不等网络。
// 2026-10-02 复审：缓存改成**按 range 分槽的 Map** —— 单槽时 /api/status 每 15 秒用
// range='today' 调一次（它要日统计），与用量页的 range='7' 交替覆盖同一个槽，导致 key
// 永远对不上、缓存实际从未命中（用量页每次打开仍全量扫）。分槽后各自的 TTL 独立生效。
const usageRowsCache = new Map();
const USAGE_CACHE_MAX_KEYS = 8;
const USAGE_CACHE_TTL_MS = 120000;  // Issue #45：60 → 120 秒。签名不再随运行中重写抖动，
                                    // 2 分钟一次全量扫描足以覆盖新会话与最终统计

/**
 * 缓存签名：排序后的文件名集合（哈希）。只看增删，不看 mtime —— 运行中的会话重写
 * 不会让缓存失效；会话结束的最终统计由 TTL 兜住。
 */
export function sessionsDirSignature() {
  const dir = path.join(DATA_DIR, 'sessions');
  try {
    // 文件名集合（含压缩归档）：压缩会改名，签名随之变化一次，缓存失效后重算即可。
    const files = listSessionFiles(dir).map((f) => path.basename(f.file)).sort();
    return crypto.createHash('sha1').update(files.join('\n')).digest('hex');
  } catch {
    return '';
  }
}

/**
 * 用量缓存的稳定 key。`end` 是 Date.now()，绝不能进 key —— 否则每次请求都是新 key，
 * TTL 缓存永远不命中（issue #61）。today/days/all 的 start 固定；24h 是滚动窗口，
 * 按 TTL 分桶，最多滞后一个 TTL。
 */
export function usageCacheSignature(range, win = resolveRange(range)) {
  const bucketStart = win?.mode === '24h'
    ? Math.floor(Number(win.start) / USAGE_CACHE_TTL_MS)
    : Number(win?.start) || 0;
  return `${sessionsDirSignature()}@${String(range)}@${win?.mode || ''}@${bucketStart}`;
}

function collectUsageRows({ range }) {
  const win = resolveRange(range);
  // 命中缓存就直接返回（注意 rows 会被调用方改写字段，所以必须给副本）
  // 窗口也进签名：TTL 跨过午夜时，同一个文件名集合下 today/7 天的起点已经变了，
  // 不能再命中前一天算好的 rows（否则今日花费会把昨天整天算进来）。
  const sig = usageCacheSignature(range, win);
  const hit = usageRowsCache.get(sig);
  if (hit && (Date.now() - hit.at) < USAGE_CACHE_TTL_MS) {
    return {
      rows: hit.rows.slice(),
      // 返回缓存对应的窗口：rows 是按它筛的，返回当前 win 会让标签和行列不同步。
      win: hit.win || win,
      searchCount: hit.searchCount || 0,
      toolCounts: { ...(hit.toolCounts || {}) }
    };
  }

  const dir = path.join(DATA_DIR, 'sessions');
  // 留档可能已被压缩成 .json.gz：统一走 listSessionFiles/readSessionFile，
  // 否则"用量"会静默少算压缩掉的那几个月（同一 id 两种形态并存时只算明文那份）。
  const byId = new Map();
  try {
    for (const entry of listSessionFiles(dir)) {
      const cur = byId.get(entry.id);
      if (!cur || (cur.compressed && !entry.compressed)) byId.set(entry.id, entry);
    }
  } catch {
    // 目录读不了（EACCES/EBUSY）：返回空结果，不能让用量接口 500。
    // 空结果会进缓存，TTL 到期后重试。
    return { rows: [], win, searchCount: 0, toolCounts: {} };
  }
  const files = [...byId.values()];
  // mtime 预筛（2026-10-02）：窗口外的会话文件不必读 —— 749 个文件全读 + parse 约 1 秒，
  // 是"用量页打开要等一秒"的主因。会话文件的写入发生在运行期内/之后，mtime 只会晚于
  // startedAt，留 6 小时余量后按 mtime 跳过窗口外文件是安全的。
  const mtimeFloor = Number(win.start) > 0 ? Number(win.start) - 6 * 60 * 60 * 1000 : 0;

  const rows = [];
  // 会话级计数：搜索次数、各工具的调用次数。
  // 与 rows 在同一个循环里统计 —— 不额外多读一次文件。
  // 注意这些是"次数"不是"成本"：搜索通常是资源包或免费的，
  // 所以只列数量、绝不参与成本计算（用户明确要求）。
  let searchCount = 0;
  const toolCounts = Object.create(null);

  for (const entry of files) {
    const filePath = entry.file;
    let st;
    try { st = fs.statSync(filePath); } catch { continue; }
    if (mtimeFloor > 0 && st.mtimeMs < mtimeFloor) continue;
    const memo = extractMemoizedSessionUsage(filePath, st, { readSessionFile, usageRowsForSession });
    if (!memo) continue;

    if (memo.started >= win.start && memo.started <= win.end) {
      searchCount += memo.webSearchCount;
      for (const [name, cnt] of Object.entries(memo.toolCounts)) {
        toolCounts[name] = (toolCounts[name] || 0) + cnt;
      }
    }
    for (const row of memo.usageRows) {
      if (row.at < win.start || row.at > win.end) continue;
      rows.push({ ...row });
    }
  }
  // 写缓存：存的是"清洗完的 rows"，取用时给副本避免调用方污染
  usageRowsCache.set(sig, {
    rows: rows.slice(),
    win,
    searchCount,
    toolCounts: { ...toolCounts },
    at: Date.now()
  });
  if (usageRowsCache.size > USAGE_CACHE_MAX_KEYS) {
    let oldestKey = null;
    let oldestAt = Infinity;
    for (const [key, entry] of usageRowsCache) {
      if (entry.at < oldestAt) { oldestAt = entry.at; oldestKey = key; }
    }
    if (oldestKey !== null) usageRowsCache.delete(oldestKey);
  }
  return { rows, win, searchCount, toolCounts };
}

/** 用配置解析价格（成本只与实际调用的模型有关，与当前选中模型无关）。 */
/**
 * 取某次调用的单价：渠道价（「渠道：模型」）→ 模型自定义价 → 价格表 → 兜底 → 未定价。
 * 链路本身在 resolveModelPrice 里，这里只负责把这次的渠道身份传进去。
 *
 * ⚠️ 必须与前端展示/批量编辑用的身份一致，否则用户设的渠道价永远不会生效。
 */
function priceOf(model, vendor, at = 0) {
  // at = 这次调用的时刻：带时间区间的别名（如某日起路由到新模型）要按当时规则算
  return resolveModelPrice(model, getConfig(), null, { vendor, at });
}

/** 对一批行计价，返回总额与峰谷拆分。 */
function costOfRows(rows) {
  let cost = 0, peakCost = 0, offPeakCost = 0, peakTokens = 0, offPeakTokens = 0;
  let freshCost = 0, cachedCost = 0, outputCost = 0;
  let promptTokens = 0, completionTokens = 0, cachedTokens = 0, exactCalls = 0, hasPeakModel = false;
  // 未定价 = 价格表里查不到（不是"免费"）。这些调用不计成本，但必须能看见。
  let unpricedCalls = 0, unpricedTokens = 0;
  // 口径拆分：实付（用户自己填的渠道价/自定义价）vs 估算（官方表/兜底）。
  // 面板要能说清"这个数字里有多少是真价、多少是估的"。
  let actualCost = 0, estimateCost = 0, actualCalls = 0, estimateCalls = 0;
  // 包月/本地：不按 token 计价，成本以"固定支出"单独呈现（不计入区间成本）
  let flatCalls = 0, flatTokens = 0;
  const flatItems = new Map();
  let localCalls = 0, localTokens = 0;
  // 按"当前模型"的价估算的调用（没有自己价格的模型，避免变成用户的作业）
  let fallbackCalls = 0, fallbackTokens = 0;
  for (const r of rows) {
    const p = priceOf(r.model, r.vendor, r.at);
    if (p.peak) hasPeakModel = true;
    const tier = p.peak ? priceAt({ in: p.in, out: p.out, cached: p.cached, peak: p.peak }, r.at) : p;
    const prompt = Number(r.promptTokens) || 0;
    const completion = Number(r.completionTokens) || 0;
    const cached = Math.min(Number(r.cachedTokens) || 0, prompt);
    const fresh = Math.max(0, prompt - cached);
    const freshPart = (fresh / 1_000_000) * tier.in;
    const cachedPart = (cached / 1_000_000) * tier.cached;
    const outputPart = (completion / 1_000_000) * tier.out;
    const c = freshPart + cachedPart + outputPart;
    cost += c;
    freshCost += freshPart;
    cachedCost += cachedPart;
    outputCost += outputPart;
    const tk = prompt + completion;
    if (isPeakHour(r.at)) { peakCost += c; peakTokens += tk; } else { offPeakCost += c; offPeakTokens += tk; }
    promptTokens += prompt;
    completionTokens += completion;
    cachedTokens += cached;
    if (r.exact) exactCalls += 1;
    if (p.unpriced === true) { unpricedCalls += 1; unpricedTokens += tk; }
    else if (p.billing === 'flat') {
      flatCalls += 1;
      flatTokens += tk;
      // 账户级包月（订阅制/本地自建）是**一个**固定支出，不能按模型个数各记一份：
      // 否则面板会把 ¥68/月 显示成 ¥68 × 用过的模型数。按账户口径定价的调用
      // 统一并到同一个条目里，模型级包月（价格表/自定义价里标 flat 的）仍按模型分开。
      const accountLevel = p.source === 'subscription';
      const key = accountLevel ? '(账户月费)' : (r.modelKey || r.model || '(未知)');
      const item = flatItems.get(key) || {
        key,
        amount: Number(p.amount) || 0,
        period: p.period === 'day' ? 'day' : 'month',
        calls: 0,
        tokens: 0,
        ...(accountLevel ? { accountLevel: true } : {})
      };
      item.calls += 1;
      item.tokens += tk;
      flatItems.set(key, item);
    } else if (p.billing === 'none') {
      localCalls += 1;
      localTokens += tk;
    } else if (p.source === 'fallback-model') {
      fallbackCalls += 1;
      fallbackTokens += tk;
      if (p.kind === 'actual') { actualCost += c; actualCalls += 1; }
      else { estimateCost += c; estimateCalls += 1; }
    } else if (p.kind === 'actual') { actualCost += c; actualCalls += 1; }
    else { estimateCost += c; estimateCalls += 1; }
  }
  return {
    cost, peakCost, offPeakCost, peakTokens, offPeakTokens,
    promptTokens, completionTokens, cachedTokens,
    breakdown: { fresh: freshCost, cached: cachedCost, output: outputCost },
    totalTokens: promptTokens + completionTokens,
    cacheHitRate: promptTokens ? Math.min(1, cachedTokens / promptTokens) : 0,
    peakRatio: (peakTokens + offPeakTokens) ? peakTokens / (peakTokens + offPeakTokens) : 0,
    exactCalls, hasPeakModel, runs: rows.length,
    unpricedCalls, unpricedTokens,
    actualCost, estimateCost, actualCalls, estimateCalls,
    flatCalls, flatTokens, flatItems: [...flatItems.values()],
    localCalls, localTokens,
    fallbackCalls, fallbackTokens
  };
}

/** 按某个字段分组后各自计价。 */
function groupBy(rows, field, limit = 0) {
  const map = new Map();
  for (const r of rows) {
    const k = String(r[field] ?? '(未知)');
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(r);
  }
  let out = [...map.entries()].map(([key, list]) => ({ key, ...costOfRows(list) }));
  out.sort((a, b) => b.cost - a.cost || b.totalTokens - a.totalTokens);
  if (limit) out = out.slice(0, limit);
  return out;
}

/** 主统计：按天 / 按会话 / 按模型三个维度。 */
function buildUsageStats({ range = '7' } = {}) {
  const { rows, win, searchCount, toolCounts } = collectUsageRows({ range });
  const totals = costOfRows(rows);
  // 按天分桶需要 dayKey 字段
  for (const r of rows) r.dayKey = dayKeyOf(r.at);
  const byDay = (win.mode === 'days' || win.mode === 'all')
    ? groupBy(rows, 'dayKey').map((x) => ({ day: x.key, ...x })).sort((a, b) => a.day.localeCompare(b.day))
    : [];
  const chats = groupBy(rows, 'chatKey', 0);
  // 不截断：截断会让"各行成本之和 ≠ 总成本"，用户核对时会困惑。
  // 行数多时由前端滚动容器处理。
  const models = groupBy(rows, 'modelKey', 0).map((m) => {
    const { vendor, model } = splitModelLabel(m.key);
    return { ...m, vendor, model };
  });
  // 未定价清单：哪些模型没有价格、涉及多少次调用与 token。
  // 页面顶部要把这件事说清楚，否则用户会以为这些调用是免费的。
  const unpricedByModel = new Map();
  for (const r of rows) {
    if (priceOf(r.model, r.vendor, r.at).unpriced !== true) continue;
    const cur = unpricedByModel.get(r.modelKey) || { key: r.modelKey, calls: 0, tokens: 0 };
    cur.calls += 1;
    cur.tokens += (Number(r.promptTokens) || 0) + (Number(r.completionTokens) || 0);
    unpricedByModel.set(r.modelKey, cur);
  }
  const unpricedList = [...unpricedByModel.values()]
    .sort((a, b) => b.calls - a.calls)
    .map((x) => {
      const { vendor, model } = splitModelLabel(x.key);
      return { ...x, vendor, model };
    });
  const UNPRICED_LIMIT = 20;
  return {
    range: String(range),
    rangeLabel: win.label,
    mode: win.mode,
    totals,
    // 次数类统计：只看数量，不参与成本计算
    searchCount: searchCount || 0,
    toolCounts: toolCounts || {},
    days: byDay,
    chats,
    models,
    // 包月/本地：不按 token 计价，单独列出（不计入上面的区间成本）
    billing: {
      flatCalls: totals.flatCalls || 0,
      flatTokens: totals.flatTokens || 0,
      flatItems: (totals.flatItems || []).slice(0, 20),
      localCalls: totals.localCalls || 0,
      localTokens: totals.localTokens || 0
    },
    unpriced: {
      calls: totals.unpricedCalls || 0,
      tokens: totals.unpricedTokens || 0,
      models: unpricedList.slice(0, UNPRICED_LIMIT),
      more: Math.max(0, unpricedList.length - UNPRICED_LIMIT)
    }
  };
}

/**
 * 下钻明细：在某个维度取某个值，再按另一个维度展开。
 *   dim/key 定位子集，by 决定展开方式
 * 例：dim=chat&key=group:123&by=model → 该群下各模型的成本
 */
function buildUsageBreakdown({ range = '7', dim = '', key = '', by = '' } = {}) {
  const { rows } = collectUsageRows({ range });
  for (const r of rows) r.dayKey = dayKeyOf(r.at);
  // dim/by 为 model 时按复合身份匹配（模型 + 供应商）
  const fieldOf = (d) => (d === 'day' ? 'dayKey' : d === 'model' ? 'modelKey' : 'chatKey');
  const subset = dim ? rows.filter((r) => String(r[fieldOf(dim)] ?? '') === key) : rows;
  // 同样不截断：保证明细各项之和 = 该子集总成本
  const groups = groupBy(subset, fieldOf(by) || 'chatKey', 0);
  const sum = costOfRows(subset);
  // 峰谷信息跟随子集（弹窗外部上方展示用）
  return {
    range: String(range),
    dim, key, by,
    totals: sum,
    showPeak: sum.hasPeakModel && (sum.peakCost > 0 || sum.offPeakCost > 0),
    rows: groups.map((g) => ({
      key: g.key,
      cost: g.cost,
      promptTokens: g.promptTokens,
      completionTokens: g.completionTokens,
      cachedTokens: g.cachedTokens,
      totalTokens: g.totalTokens,
      cacheHitRate: g.cacheHitRate,
      runs: g.runs,
      exactCalls: g.exactCalls,
      // 包月/本地/未定价也要带给明细行：否则这些行的成本列只剩 ¥0.00，
      // 会被读成"免费"（主表已经用徽标规避了这个问题，明细表同样需要）。
      flatCalls: g.flatCalls || 0,
      flatItems: (g.flatItems || []).slice(0, 5),
      localCalls: g.localCalls || 0,
      unpricedCalls: g.unpricedCalls || 0
    }))
  };
}

export {
  buildSessionMetrics, buildSessionView, buildUsageBreakdown, buildUsageStats
};
