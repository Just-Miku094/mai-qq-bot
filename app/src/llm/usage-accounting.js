// OpenAI / Magpie / agy-local 用量核算与缓存加权预算辅助函数。

/** 兼容各供应商返回缓存命中 Token 的字段差异。 */
export function cachedTokensFromUsage(usage = {}) {
  return Number(
    usage?.prompt_tokens_details?.cached_tokens
    ?? usage?.prompt_cache_hit_tokens
    ?? usage?.cached_tokens
    ?? 0
  ) || 0;
}

/**
 * 识别 agy-local 同一次模型生成内分步排空多个 MCP 工具调用时的零调用占位响应
 * （agy_same_generation：input_tokens=0, output_tokens=0, cache_read=context）。
 * 该响应未实际请求上游模型，不应重复累加 Token 或消耗工具轮次上限。
 */
export function isSharedGenerationDrainUsage(usage = {}) {
  if (!usage || typeof usage !== 'object') return false;
  const prompt = Number(usage.prompt_tokens) || 0;
  const completion = Number(usage.completion_tokens) || 0;
  if (prompt <= 0 || completion !== 0) return false;
  const total = Number(usage.total_tokens) || prompt;
  if (total !== prompt) return false;
  return cachedTokensFromUsage(usage) >= prompt;
}

export function accumulateUsage(target, usage) {
  if (!usage || isSharedGenerationDrainUsage(usage)) return target;
  const prompt = Number(usage.prompt_tokens) || 0;
  const completion = Number(usage.completion_tokens) || 0;
  target.promptTokens += prompt;
  target.completionTokens += completion;
  target.totalTokens += Number(usage.total_tokens) || (prompt + completion);
  target.cachedTokens = (Number(target.cachedTokens) || 0) + cachedTokensFromUsage(usage);
  return target;
}

/**
 * 计算单轮运行预算口径的等效已用 Token：
 * - 未命中缓存的新输入与输出按 1.0x 计；
 * - 确认命中前缀缓存的输入按 cachedWeight（默认 0.2x）折算，避免 OpenAI 口径每轮重复全额计入缓存前缀而过早断轮；
 * - 无缓存命中（cachedTokens=0）时与 totalTokens 完全等价。
 */
export function effectiveRunBudgetTokens(usage = {}, { cachedWeight = 0.2 } = {}) {
  const prompt = Math.max(0, Number(usage?.promptTokens) || 0);
  const completion = Math.max(0, Number(usage?.completionTokens) || 0);
  const cached = Math.min(prompt, Math.max(0, Number(usage?.cachedTokens) || 0));
  if (cached <= 0) {
    return Math.max(Number(usage?.totalTokens) || 0, prompt + completion);
  }
  const fresh = Math.max(0, prompt - cached);
  return fresh + Math.ceil(cached * cachedWeight) + completion;
}

/**
 * 预估下一次模型调用新增的等效预算消耗：
 * 仅当上一轮已实测确认存在缓存命中（previousCall.cachedTokens > 0）时，对可复用的前缀部分按 cachedWeight 折算。
 */
export function estimateNextBudgetIncrement(
  estimatedPromptTokens,
  previousCall = null,
  outputReserveTokens = 2048,
  { cachedWeight = 0.2 } = {}
) {
  const est = Math.max(0, Number(estimatedPromptTokens) || 0);
  const reserve = Math.max(0, Number(outputReserveTokens) || 0);
  const prevPrompt = Math.max(0, Number(previousCall?.promptTokens) || 0);
  const prevCached = Math.max(0, Number(previousCall?.cachedTokens) || 0);
  if (prevPrompt <= 0 || prevCached <= 0) {
    return est + reserve;
  }
  const reusable = Math.min(est, prevPrompt);
  const fresh = Math.max(0, est - reusable);
  return fresh + Math.ceil(reusable * cachedWeight) + reserve;
}

export function buildCallUsageEntry(round, usage = {}, extra = {}) {
  const promptTokens = Number(usage?.prompt_tokens) || 0;
  const rawCached = cachedTokensFromUsage(usage);
  const cachedTokens = Math.min(promptTokens, Math.max(0, rawCached));
  const completionTokens = Number(usage?.completion_tokens) || 0;
  const totalTokens = Number(usage?.total_tokens) || (promptTokens + completionTokens);
  return {
    round,
    promptTokens,
    cachedTokens,
    cacheHitRate: promptTokens ? Math.min(1, cachedTokens / promptTokens) : 0,
    completionTokens,
    totalTokens,
    ...(isSharedGenerationDrainUsage(usage) ? { sharedGeneration: true } : {}),
    ...extra
  };
}
