import {
  estimateNextPromptTokens, addUsage, buildCallUsageEntry, effectiveRunBudgetTokens,
  estimateNextBudgetIncrement, isSharedGenerationDrainUsage, vendorOfBaseUrl,
  parseInlineToolCalls, getConfig, hasInlineImage
} from './turn-executor-deps.js';

export function prepareRequest({
  runLimits, session, messages, openAiTools, toolsJsonLength, round, delivery, midRunGuard, markActivity
}) {
  const maxRunTokens = runLimits.maxRunTokens;
  const previousCall = session.callUsage?.at(-1);
  const estimate = estimateNextPromptTokens({
    messages,
    tools: openAiTools,
    toolsJsonLength,
    previousPromptTokens: Number(previousCall?.promptTokens) || 0,
    previousEstimateChars: Number(session.inputEstimateChars) || 0,
    previousImageCount: Number(session.inputImageCount) || 0
  });
  const requestPayloadChars = estimate.estimateChars + (estimate.omittedInlineChars || 0);
  const {
    estimatedPromptTokens,
    estimateChars: requestEstimateChars,
    imageCount: requestImageCount,
    auditMessages: requestAuditMessages
  } = estimate;
  const outputReserveTokens = 2048;
  // 首轮跳过预算截断，防止繁忙会话未调用即被丢弃。
  if (round > 0 && effectiveRunBudgetTokens(session.usage) + estimateNextBudgetIncrement(estimatedPromptTokens, previousCall, outputReserveTokens) > maxRunTokens) {
    session.budgetStopped = true;
    session.budgetStopReason = 'next-call-budget';
    session.estimatedNextPromptTokens = estimatedPromptTokens;
    session.finishReason ||= session.sent.length
      ? '已发送内容，因本轮 Token 预算不足安全结束'
      : '本轮 Token 预算不足，已安全结束';
    return false;
  }
  delivery.assertCurrent();
  if (!midRunGuard.readyForRequest()) {
    session.finishReason ||= '补充消息已变化，留给后续调度';
    return false;
  }
  session.inputRound = round + 1;
  session.inputPayloadChars = requestPayloadChars;
  session.inputEstimateChars = requestEstimateChars;
  session.inputImageCount = requestImageCount;
  session.tokenEstimator = 'audit-chars-plus-image-reserve-v2';
  session.inputHasOmittedImages = hasInlineImage(messages);
  session.inputMessages = requestAuditMessages;
  markActivity('正在思考…');
  return true;
}

export function recordUsage(session, response, round) {
  session.model = response.model || session.model;
  // 2026-10-06 复审 P3：兜底模型接管且端点真的换了渠道时，成本要记到实际渠道名下
  //（model-prices 的约定就是"会话用它自己记录的 vendor"）—— 否则渠道价/渠道价目表
  // 会按主渠道单价给兜底模型计价，而渠道价目表可自动注入，错价路径生产可达。
  if (response.channelChanged && response.originBaseUrl) {
    session.vendor = vendorOfBaseUrl(getConfig(), response.originBaseUrl) || session.vendor;
  }
  addUsage(session.usage, response.usage);
  const sharedDrain = isSharedGenerationDrainUsage(response.usage);
  if (!sharedDrain) session.usage.calls += 1;
  session.callUsage ||= [];
  session.callUsage.push(buildCallUsageEntry(round + 1, response.usage));
  return sharedDrain;
}

export function projectResponse({ response, round, messages, session, markActivity, agent }) {
  const msg = response.message;
  const finalContent = typeof msg.content === 'string' ? msg.content : (msg.content ?? null);
  const reasoningContent = typeof msg.reasoning_content === 'string'
    ? msg.reasoning_content
    : null;
  // 2026-10-06 复审 P2：部分网关/自部署推理服务返回的 tool_calls 形态不规整（缺 id、
  // 非数组、null 项）。缺 id 的 tool 消息下一轮会被多数 OpenAI 兼容端点整请求 400 拒掉，
  // isRetryableError 判 false → 批次转人工、被 @ 的消息当场无人回。与 inline 路径自造
  // inline_${round}_${i} 同口径：进 messages 前先归一化 —— 补 id、补 type、参数字符串化
  //（id 要同步落在 providerAssistant.tool_calls 上，保证 assistant/tool 配对一致）。
  const normalizedToolCalls = (Array.isArray(msg.tool_calls) ? msg.tool_calls : [])
    .filter((c) => c && typeof c === 'object')
    .map((c, i) => ({
      ...c,
      id: c.id || `toolcall_${round}_${i}`,
      type: c.type || 'function',
      function: {
        name: String(c.function?.name ?? ''),
        arguments: typeof c.function?.arguments === 'string'
          ? c.function.arguments
          : JSON.stringify(c.function?.arguments ?? {})
      }
    }));
  const finalToolCalls = normalizedToolCalls.length ? normalizedToolCalls : undefined;
  const providerAssistant = {
    role: 'assistant',
    content: finalContent,
    ...(reasoningContent ? { reasoning_content: reasoningContent } : {}),
    ...(finalToolCalls ? { tool_calls: finalToolCalls } : {})
  };
  const assistantEntry = {
    ...providerAssistant,
    raw: response.raw ?? null
  };
  messages.push(providerAssistant);
  session.messages.push(structuredClone(assistantEntry));
  session.rounds = round + 1;
  markActivity('');

  let toolCalls = normalizedToolCalls;
  // 兼容：少数模型把工具调用写成文本而不是原生 tool_calls。解析成功后需要把
  // 该 assistant 消息改成 tool_calls 形态回填 messages，并追加真正的 tool 结果。
  const rawContent = typeof msg.content === 'string' ? msg.content : '';
  let inlineCalls = [];
  if (!toolCalls.length && rawContent) {
    inlineCalls = parseInlineToolCalls(rawContent);
  }
  if (inlineCalls.length) {
    toolCalls = inlineCalls.map((c, i) => ({
      id: `inline_${round}_${i}`,
      type: 'function',
      function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) }
    }));
    // 替换最后一条 assistant 消息：文本清空、附加 tool_calls，避免后续请求报错
    const last = messages[messages.length - 1];
    if (last?.role === 'assistant') {
      last.content = null;
      last.tool_calls = toolCalls;
    }
    const live2 = agent.sessions.current.get(session.id);
    const uiLast = live2?.messages?.[live2.messages.length - 1];
    if (uiLast?.role === 'assistant') {
      uiLast.content = null;
      uiLast.tool_calls = structuredClone(toolCalls);
      uiLast.inlineParsed = true;
    }
    agent.sessions.update(session.id);
    agent.emit('session-update', session.id);
  }
  if (!toolCalls.length) return toolCalls;
  // finish 须排在批末执行，确保前置发送失败能拦下结束标记。
  if (toolCalls.length > 1) {
    const ordered = [
      ...toolCalls.filter((call) => call?.function?.name !== 'finish'),
      ...toolCalls.filter((call) => call?.function?.name === 'finish')
    ];
    if (ordered.some((call, index) => call !== toolCalls[index])) {
      toolCalls = ordered;
      const lastAssistant = messages[messages.length - 1];
      if (lastAssistant?.role === 'assistant') lastAssistant.tool_calls = toolCalls;
      const live = agent.sessions.current.get(session.id);
      const liveLast = live?.messages?.[live.messages.length - 1];
      if (liveLast?.role === 'assistant') liveLast.tool_calls = structuredClone(toolCalls);
      agent.sessions.update(session.id);
      agent.emit('session-update', session.id);
    }
  }
  return toolCalls;
}
