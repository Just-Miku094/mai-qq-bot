import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, getConfig } from './config.js';
import { estimateCost } from '../llm/llm.js';
import { vendorOfConfig } from '../pricing/model-prices.js';
import { todayKey } from './util.js';

/** 今日 token 统计（含运行中的）。 */
export function todayUsage(registry, dayKey) {
  let promptTokens = 0;
  let completionTokens = 0;
  let totalTokens = 0;
  let cachedTokens = 0;
  let runs = 0;
  let webSearchCount = 0;
  // 每日预算（改进方案 #8）的当日额度来源：此前这里的返回是 6 个 token 字段的白名单，
  // 漏传 estimatedYuan/unpricedRuns 会让 budgetStatus 永远读到 0（拦截失效，2026-09-30
  // 由集成用例抓到）。
  let estimatedYuan = 0;
  let unpricedRuns = 0;
  let byFeature = {};
  // 结束的会话记在汇总文件里
  try {
    const data = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'usage-today.json'), 'utf8'));
    if (data?.dayKey === dayKey) {
      promptTokens = data.promptTokens || 0;
      completionTokens = data.completionTokens || 0;
      totalTokens = data.totalTokens || 0;
      cachedTokens = data.cachedTokens || 0;
      runs = data.runs || 0;
      webSearchCount = data.webSearchCount || 0;
      estimatedYuan = Number(data.estimatedYuan) || 0;
      unpricedRuns = Number(data.unpricedRuns) || 0;
      byFeature = data.byFeature && typeof data.byFeature === 'object' && !Array.isArray(data.byFeature)
        ? data.byFeature : {};
    }
  } catch { /* 无记录 */ }
  // 加上运行中的。token 与**估算金额**都要加：只加 token 时，并发运行的会话在结束落盘前
  // 不计入当日花费，日预算会被"在途数 × 单次预算"地超出（2026-10-19 全项目审查 P2）。
  // 与 #mergeTodayUsage 同一套估价口径：会话结束时会再按同一份 usage 合并一次，
  // 但那时它已从 registry.current 移除，不会重复计。
  for (const s of registry.current.values()) {
    const usage = s.usage || {};
    const total = Number(usage.totalTokens) || 0;
    promptTokens += Number(usage.promptTokens) || 0;
    completionTokens += Number(usage.completionTokens) || 0;
    totalTokens += total;
    cachedTokens += Number(usage.cachedTokens) || 0;
    webSearchCount += Number(s.webSearchCount) || 0;
    let inFlightCost = 0;
    try {
      const cfgNow = getConfig();
      const est = estimateCost({
        promptTokens: Number(usage.promptTokens) || 0,
        completionTokens: Number(usage.completionTokens) || 0,
        totalTokens: total,
        cachedTokens: Number(usage.cachedTokens) || 0
      }, {
        model: s.model || cfgNow.api?.model,
        at: Date.now(),
        vendor: s.vendor || vendorOfConfig(cfgNow)
      });
      inFlightCost = Number(est?.cost) || 0;
      estimatedYuan += inFlightCost;
      if (total > 0 && est?.unpriced === true) unpricedRuns += 1;
    } catch { /* 估价失败不影响 token 统计（最坏情况＝这项当天少算） */ }
    const feature = String(s.feature || 'chat').slice(0, 40) || 'chat';
    const bucket = byFeature[feature] || { tokens: 0, cost: 0, calls: 0 };
    bucket.tokens = (Number(bucket.tokens) || 0) + total;
    bucket.cost = (Number(bucket.cost) || 0) + inFlightCost;
    bucket.calls = (Number(bucket.calls) || 0) + 1;
    byFeature[feature] = bucket;
  }
  return { dayKey, promptTokens, completionTokens, totalTokens, cachedTokens, runs, webSearchCount, estimatedYuan, unpricedRuns, byFeature };
}

/** 在会话结束时累加今日用量。 */
export function bumpTodayUsage(s) {
  // 2026-10-06 复审 P3：waiting 会话被 finish 成 aborted（预算 block、并发满、无未读等
  // 早退路径）时 0 token、0 发送 —— 与启动回收"不是一次真实运行就不计"的口径对齐
  //（启动回收为此专门写了不 bump 的 #writeSessionFileSync），这类会话不计 runs，
  // 否则预算 block 期间每条进群消息都虚增一次"运行次数"。
  if (!(Number(s.usage?.totalTokens) > 0) && !(s.sent?.length > 0)) return;
  // 按"结束时刻"归属。用 startedAt 的话，跨零点的会话会把它的数字按开始那天算，发现文件
  // 是另一天就把新一天已累计的量重置成 0；之后当天的会话又因 dayKey 不匹配一直少算。
  mergeTodayUsage({
    promptTokens: Number(s.usage?.promptTokens) || 0,
    completionTokens: Number(s.usage?.completionTokens) || 0,
    totalTokens: Number(s.usage?.totalTokens) || 0,
    cachedTokens: Number(s.usage?.cachedTokens) || 0,
    runs: 1,
    webSearchCount: Number(s.webSearchCount) || 0
  }, { model: s.model, vendor: s.vendor, feature: 'chat' });
}

/**
 * 非会话类模型调用（记忆整理、群日报等）计入今日台账：这些调用照样花钱，此前完全没有账
 * —— 控制台"今日花费"与预算判定都偏乐观（2026-10-07 复审 P3）。
 * 与 bumpTodayUsage 共用同一份文件与估价口径，但不计 runs（不是一次会话运行）。
 */
export function recordExternalUsage(usage, { model, vendor, feature }) {
  const totalTokens = Number(usage?.totalTokens) || 0;
  if (!(totalTokens > 0)) return;
  mergeTodayUsage({
    promptTokens: Number(usage.promptTokens) || 0,
    completionTokens: Number(usage.completionTokens) || 0,
    totalTokens,
    cachedTokens: Number(usage.cachedTokens) || 0,
    runs: 0,
    webSearchCount: 0
  }, { model, vendor, feature });
}

/** 把一份用量增量并进 usage-today.json（读盘合并 → 估算金额 → 原子落盘）。 */
function mergeTodayUsage(delta, { model = '', vendor = '', feature = 'chat' } = {}) {
  const dayKey = todayKey(Date.now());
  let data = { dayKey, promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedTokens: 0, runs: 0, webSearchCount: 0 };
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'usage-today.json'), 'utf8'));
    if (parsed?.dayKey === dayKey) data = parsed;
  } catch { /* 新的一天 */ }
  if (!data.byFeature || typeof data.byFeature !== 'object' || Array.isArray(data.byFeature)) data.byFeature = {};
  data.promptTokens += delta.promptTokens;
  data.completionTokens += delta.completionTokens;
  data.totalTokens += delta.totalTokens;
  data.cachedTokens = (data.cachedTokens || 0) + delta.cachedTokens;
  data.runs += delta.runs;
  data.webSearchCount = (data.webSearchCount || 0) + delta.webSearchCount;
  let cost = 0;
  // 估算金额（改进方案 #8/J.3）：按实际模型估价；价格缺失记 0 并计 unpricedRuns
  // —— budgetStatus 会把它暴露给控制台，防"没价＝永远不超限"的静默失效。
  try {
    const cfgNow = getConfig();
    const est = estimateCost({ ...delta }, {
      model: model || cfgNow.api?.model,
      at: Date.now(),
      // 调用方记录过 vendor（兜底模型接管后记实际渠道）就优先用它；
      // 拿当前配置倒推历史是错的（vendorOfConfig 注释同款约定）。
      vendor: vendor || vendorOfConfig(cfgNow)
    });
    cost = Number(est?.cost) || 0;
    data.estimatedYuan = (Number(data.estimatedYuan) || 0) + cost;
    if (delta.totalTokens > 0 && est?.unpriced === true) data.unpricedRuns = (Number(data.unpricedRuns) || 0) + 1;
  } catch { /* 估价失败不影响用量累加（最坏情况＝这项当天少算） */ }
  const key = String(feature || 'external').slice(0, 40) || 'external';
  const bucket = data.byFeature[key] || { tokens: 0, cost: 0, calls: 0 };
  bucket.tokens = (Number(bucket.tokens) || 0) + (Number(delta.totalTokens) || 0);
  bucket.cost = (Number(bucket.cost) || 0) + cost;
  bucket.calls = (Number(bucket.calls) || 0) + 1;
  data.byFeature[key] = bucket;
  const tmp = path.join(DATA_DIR, `usage-today.json.${process.pid}.tmp`);
  try { fs.rmSync(tmp, { force: true }); } catch { /* 不存在就算了 */ }
  fs.writeFileSync(tmp, JSON.stringify(data), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, path.join(DATA_DIR, 'usage-today.json'));
  fs.chmodSync(path.join(DATA_DIR, 'usage-today.json'), 0o600); // btrfs 兜底（Issue #11）
}
