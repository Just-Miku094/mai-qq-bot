import { timedPhase, skillGateMessage, invokeTool, log } from './turn-executor-deps.js';

/**
 * finish 的同批屏障（issue #58）：finish 可以与其它工具同批，但
 *  - 同批前面已有工具失败时，finish 不许提交（否则模型以为答完了，实际消息没发出去）；
 *  - finish 成功之后，同批后面的工具不再执行（不能再产生副作用）。
 * 返回空串 = 放行；返回非空串 = 这条工具要返回的拒绝原因。
 */
export function finishBarrierBlock(name, {
  finished = false,
  priorFailure = false,
  unsentDeliveryFailure = false
} = {}) {
  if (finished) return '未执行：finish 已形成本轮终止边界，之后的工具不能再产生副作用。';
  if (name === 'finish' && unsentDeliveryFailure) {
    return 'finish 未执行：本轮尝试发送内容但尚未成功送达。请立即改用 send_message 发送文字回复；不要重试表情，也不要只结束本轮。';
  }
  if (name === 'finish' && priorFailure) {
    return 'finish 未执行：本轮前置工具有失败项，需要先查看错误并重新决定。';
  }
  return '';
}

export function safeParse(text) {
  try { return typeof text === 'string' ? JSON.parse(text) : text; } catch { return { raw: String(text).slice(0, 500) }; }
}

export function executeTool(defs, ctx, name, args) {
  const phase = ['send_voice', 'send_qq_voice'].includes(name) ? 'voice'
    : name === 'send_message' ? 'text'
      : ['send_image', 'send_media_snapshot', 'send_memory_image'].includes(name) ? 'image' : 'tool';
  return timedPhase(phase, () => invokeTool(defs, ctx, name, args));
}

export function beginBatch(session, agent, toolCalls, midRunGuard, sharedDrain) {
  const toolResults = [], imageUserMessages = [];
  midRunGuard.resetBatch(sharedDrain);
  // 流式响应结束后，把 assistant 条目的 tool_calls 也同步到会话消息流（一次）
  const liveTool = agent.sessions.current.get(session.id);
  const lastAssistantUi = liveTool?.messages?.[liveTool.messages.length - 1];
  if (lastAssistantUi?.role === 'assistant' && Array.isArray(toolCalls) && toolCalls.length) {
    if (!lastAssistantUi.tool_calls) lastAssistantUi.tool_calls = structuredClone(toolCalls);
  }
  return { toolResults, imageUserMessages };
}

export function checkToolCall({
  ctx, name, argsRaw, finish, priorFailure, unsentDeliveryFailure, session, midRunGuard, delivery
}) {
  // 技能白名单只收窄本轮工具；finish/skill_list/skill_use 在 skill_use 时已加入集合。
  // send_message 永远放行：模型可能只是想“看看有哪些技能，然后正常回一句”；
  // 不能因为列过一次技能就把正常回复也堵死。
  const skillGate = skillGateMessage(ctx.activeSkill, ctx.pendingSkillUse, name, safeParse(argsRaw));
  const blocked = finishBarrierBlock(name, {
    finished: finish,
    priorFailure,
    unsentDeliveryFailure: unsentDeliveryFailure && session.sent.length === 0 && session.visibleReply !== true
  }) || skillGate;
  const intercepted = midRunGuard.beforeTool(name, blocked, log);
  if (!blocked && !intercepted) delivery.assertCurrent(safeParse(argsRaw)?.replyToMessageId);
  return { intercepted, blocked, skillGate };
}

export function applyToolOutcome({
  result, name, contentStr, session, priorFailure, unsentDeliveryFailure, autoFinishRequested, finish
}) {
  // 部分发送失败（sendTextBatch 有 failed 但至少一条成功）不算 isError，
  // 但同样不能把 finish 提交掉，否则失败的那几条永远没有下一轮补发（复审 P1）。
  // 技能白名单拦截不是"工具坏了"：不让它把 finish 屏障也一起触发，否则模型被挡住一次
  // 就再也收不了尾。真正的工具失败仍然照旧挡 finish。
  if ((result.isError && result.skillBlocked !== true) || result.partialFailure === true) priorFailure = true;
  if (name === 'send_sticker'
    && result.isError
    && (result.errorCode === 'action-cooldown' || /这个动作刚刚用过/.test(contentStr))
    && session.sent.length === 0
    && session.visibleReply !== true) {
    // 表情被冷却拦下且本轮还什么都没有送到：拦住"只 finish 不回复"（PR #65）。
    // visibleReply（拍一拍/点赞/传相册等）已算"回过"，不必再逼一条文字。
    unsentDeliveryFailure = true;
  }
  if ((name === 'send_message' || name === 'send_voice') && result.autoFinished === true && !result.isError && !result.partialFailure) autoFinishRequested = true;
  if (name === 'finish' && !result.isError) finish = true;
  return { priorFailure, unsentDeliveryFailure, autoFinishRequested, finish };
}
