import { isVideoTurn } from '../video/turn.js';
import { redactText, hasInlineImage, lastSentText, log, safeSlice } from './turn-executor-deps.js';
import { safeParse } from './turn-executor-tools.js';

export function projectTranscript({
  conversationCfg, messages, transcriptStart, session, projectionRefs, staleTranscript
}) {
  if (isVideoTurn(session)) return {
    transientRecall: true, providerTranscriptDelta: [], forceThreadRollover: 'multimodal-context'
  };
  const providerTranscriptDelta = conversationCfg.mode === 'lifecycle'
    ? structuredClone(messages.slice(transcriptStart))
    : [];
  // 普通 assistant 文本不会发到 QQ，它只是本次运行的内部输出。下一生命周期轮次
  // 不应把它伪装成机器人曾经说过的话；移除后仍能完整命中上一请求的输入边界。
  const tail = providerTranscriptDelta.at(-1);
  const terminalReasoning = tail?.role === 'assistant' && !tail.tool_calls?.length
    ? tail.reasoning_content
    : '';
  if (tail?.role === 'assistant' && !tail.tool_calls?.length) providerTranscriptDelta.pop();
  providerTranscriptDelta.push({
    role: 'assistant',
    content: session.sent.length
      ? lastSentText(session)
      : '（本轮未向 QQ 发送消息）',
    ...(terminalReasoning ? { reasoning_content: terminalReasoning } : {})
  });
  const containsInlineImage = hasInlineImage(providerTranscriptDelta);
  return {
    // The message database remains authoritative. This delta would also
    // retain old provider prompts, tool payloads and drafts across restarts.
    transientRecall: projectionRefs.length > 0 || staleTranscript,
    providerTranscriptDelta: containsInlineImage || projectionRefs.length ? [] : providerTranscriptDelta,
    forceThreadRollover: containsInlineImage ? 'multimodal-context' : ''
  };
}

export function recordToolResult({
  agent, session, chatKey, midRunGuard, delivery, name, result, toolResults, imageUserMessages, call, argsRaw
}) {
  const uncertain = agent.store.hasUncertainEffects(session.leaseId);
  if (!uncertain) delivery.assertCurrent();
  if (
    result.isError && !midRunGuard.interrupted()
    && result.incidentCaptured !== true
    && result.reportIncident !== false
  ) {
    // 工具报错也写一行 journal（Issue #17 反馈：只进控制台异常面板、journal 里查不到，
    // 排查时容易漏）。同一判定口径：reportIncident:false 的工具照旧不刷。
    // 脱敏走 incident-pilot 同款规则——错误串里可能带上 URL 查询串里的 access_token。
    log.warn(`[tool] ${name} 出错：${redactText(String(result.content || '工具执行失败').replace(/\s+/g, ' '), 160)}`);
    agent.getIncidentPilot()?.capture(new Error(String(result.content || '工具执行失败')), {
      source: `tool:${name}`,
      category: 'tool',
      severity: 'warning',
      chatKey,
      sessionId: session.id,
      details: { tool: name }
    });
  }
  // tool 消息只带文本，图片随后以 user multimodal parts 补发。
  let contentStr = '';
  let images = [];
  if (Array.isArray(result.content)) {
    contentStr = result.content.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
    images = result.content.filter((p) => p.type === 'image_url');
  } else {
    contentStr = String(result.content);
  }
  toolResults.push({ role: 'tool', tool_call_id: call.id, name, content: contentStr, isError: !!result.isError });
  session.messages.push({
    toolCall: {
      name,
      args: result.parsedArgs ?? safeParse(argsRaw),
      result: safeSlice(contentStr, 2000),
      isError: !!result.isError,
      ...(result.errorCode ? { errorCode: result.errorCode } : {}),
      ...(result.argumentsRepaired ? { argumentsRepaired: true } : {})
    }
  });
  if (images.length) {
    imageUserMessages.push({
      role: 'user',
      content: [
        { type: 'text', text: `[系统：以下是工具 ${name} 返回的 ${images.length} 张图片，请直接"看图"回应]` },
        ...images
      ]
    });
    session.messages.push({ toolImages: { tool: name, count: images.length } });
  }
  return { uncertain, contentStr };
}
