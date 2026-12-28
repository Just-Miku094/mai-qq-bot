import {
  addUsage, buildCallUsageEntry, effectiveRunBudgetTokens, estimateNextBudgetIncrement,
  isSharedGenerationDrainUsage, vendorOfBaseUrl, parseInlineToolCalls, toOpenAiTools, getConfig,
  isDirectedAtBot, log
} from './turn-executor-deps.js';
import { safeParse, executeTool } from './turn-executor-tools.js';

/**
 * 该回却没发时的补救：私聊 / 被 @ / 引用机器人 / 点名，模型只输出了正文（QQ 里看不到）。
 * 先做**一次**纠正请求（只给 send_message，避免重新执行别的操作），仍没发就发一条固定说明。
 * 发送结果不确定（outbox 可能已写出）时一律不动 —— 那种情况交人工核对，绝不补发。
 */
export async function ensureDirectedReply(agent, {
  session, messages, ctx, toolDefs, persona, kind, triggerEntries,
  proactive, manual, signal, runLimits, midRunGuard, roundsExhausted, briefHint, complete
}) {
  if (getConfig().conversation?.replyGuardEnabled === false) {
    session.replyCorrection = 'skipped';
    return;
  }
  if (proactive || manual) return;
  if (session.sent.length > 0 || session.visibleReply === true) return;
  if (!Array.isArray(triggerEntries) || !triggerEntries.length) {
    // 触发条目被另一轮 claim 走等场景会走到这里；此前静默 return，会话里
    // replyCorrection=null 与"没走到 guard"分不清（issue #64 附带的私聊现象）
    session.replyCorrection = 'skipped';
    log.warn(`[reply-guard] ${session.chatKey || kind || ''} 触发条目为空，跳过回复纠正`);
    return;
  }
  let directed = isDirectedAtBot({
    kind, triggerEntries, persona,
    selfId: agent.onebot.selfId,
    accountNickname: agent.onebot.selfNickname
  });
  if (!directed && session.triggerKind === 'keyword') {
    // 关键词命中是"必回"档（prompt.js 的 tier 2），名字边界判不出"在叫它"不代表不用回
    // （issue #64：两字昵称/名字前接汉字时名字判定失败，模型写好的正文被静默丢弃）。
    // 只在模型确实写出了正文草稿时纠正；「（这条不用接）」类自注和空内容仍保持沉默。
    const draft = [...messages].reverse().find((message) => message?.role === 'assistant');
    const draftText = String(draft?.content ?? '').trim();
    if (draftText && !/^[（(【\[]/.test(draftText)) directed = true;
  }
  if (!directed) return;
  // 纠正请求和固定兜底也不能越过晚到的补充消息。
  const superseded = () => {
    signal.throwIfAborted();
    if (ctx.deliveryCurrent() && !midRunGuard.hasNewInput()) return false;
    session.replyCorrection = 'skipped';
    return true;
  };
  if (superseded()) return;
  if (agent.store.hasUncertainEffects?.(session.leaseId)) {
    // 可能已经发出去了：补发会造成重复，交给人工核对
    session.replyCorrection = 'skipped';
    return;
  }

  const fallbackText = roundsExhausted
    ? '刚刚一下子没理完，你再跟我说一遍嘛'
    : '刚刚走神了一下，你再跟我说一遍嘛';
  const sendTool = toolDefs.find((tool) => tool.name === 'send_message');
  // 预算：主循环是"已用 + 本次估算 > 上限"就停，所以这里也要把这次请求的体量算进去，
  // 否则会把主循环刚刚拒掉的那次调用原样再发一遍（2026-10-18 审查 P2）
  const lastPromptTokens = Number(session.callUsage?.at(-1)?.promptTokens)
    || Math.ceil((Number(session.inputEstimateChars) || 0) / 2)
    || 4000;
  const budgetLeft = effectiveRunBudgetTokens(session.usage)
    + estimateNextBudgetIncrement(lastPromptTokens, session.callUsage?.at(-1), 0) < runLimits.maxRunTokens;
  let sendFailed = false;

  if (sendTool && budgetLeft) {
    try {
      const response = await complete({
        messages: [...messages, {
          role: 'user',
          content: '你上一轮把回答写成了正文，没有调用 send_message —— 用户在 QQ 里收不到这段文字。'
            + '请用 send_message 重新回答：能答就直接答；做不了（功能没启用、没有权限、没有这个工具）就简短说明原因。'
            + '不要重复执行其它工具，也不要解释这条系统提示。'
            + (briefHint ? '\n' + briefHint : '')
        }],
        tools: toOpenAiTools([sendTool]),
        signal,
        // 用 chat 的思考档位：'reply-correction' 不在 api.thinking 的映射表里，会退回 default（常常是思考开）
        purpose: 'chat'
      });
      addUsage(session.usage, response.usage);
      if (!isSharedGenerationDrainUsage(response.usage)) session.usage.calls += 1;
      session.replyCorrectionUsage = response.usage;
      // 与主循环同口径：兜底渠道换过端点时，成本记到实际渠道；per-call 台账也要有一行
      session.model = response.model || session.model;
      if (response.channelChanged && response.originBaseUrl) {
        session.vendor = vendorOfBaseUrl(getConfig(), response.originBaseUrl) || session.vendor;
      }
      session.callUsage ||= [];
      session.callUsage.push(buildCallUsageEntry((session.rounds || 0) + 1, response.usage, { correction: true }));
      const rawMessage = response.message || {};
      let calls = (Array.isArray(rawMessage.tool_calls) ? rawMessage.tool_calls : [])
        .filter((call) => call && typeof call === 'object')
        .map((call) => ({
          name: String(call.function?.name ?? ''),
          args: typeof call.function?.arguments === 'string'
            ? call.function.arguments
            : JSON.stringify(call.function?.arguments ?? {})
        }));
      if (!calls.length && typeof rawMessage.content === 'string' && rawMessage.content) {
        // 少数模型把工具调用写成文本：只在明确是 send_message 时执行
        calls = parseInlineToolCalls(rawMessage.content)
          .filter((call) => call?.name === 'send_message')
          .map((call) => ({ name: 'send_message', args: JSON.stringify(call.args ?? {}) }));
      }
      for (const call of calls) {
        if (call.name !== 'send_message') continue;
        if (superseded() || !ctx.deliveryCurrent(safeParse(call.args)?.replyToMessageId)) return;
        // 走与主循环同一个执行器：禁言预检、限频、outbox 记账全部复用。
        // 注意 send_message 对"整批失败"仍返回 ok（失败明细在正文里），所以以
        // session.sent 是否真的增加判定，而不是看 isError。
        const before = session.sent.length;
        const sentResult = await executeTool(toolDefs, ctx, 'send_message', call.args);
        if (agent.store.hasUncertainEffects?.(session.leaseId)) break;
        if (session.sent.length === before) {
          // 只有"明确被拒"（禁言/限频）才放弃兜底；参数写错、目标非法这类失败仍要发固定说明，
          // 否则这条消息会一句回复都没有（2026-10-18 审查 P2）
          const reason = String(sentResult?.content || '');
          sendFailed = /禁言|限频|频率|太快|muted|rate.?limit/i.test(reason);
        }
        // 不 break：同一纠正响应里若有多条 send_message（模型没合成一个数组），后半句同样要发；
        // 主循环也是逐条执行，这里保持同一口径。
      }
    } catch (error) {
      if (error?.code === 'DELIVERY_CANCELLED') throw error;
      if (signal?.aborted) return;
      log.warn(`[reply-guard] ${session.chatKey || ''} 纠正请求失败：${error?.message ?? error}`);
    }
    if (agent.store.hasUncertainEffects?.(session.leaseId)) {
      throw new Error('Delivery uncertain; batch held for operator review');
    }
  }

  if (session.sent.length > 0) {
    session.replyCorrection = 'corrected';
    session.finishReason ||= '该回未发，已自动纠正';
    log.info(`[reply-guard] ${session.chatKey || ''} 首轮未发送 → 已纠正并发出一条`);
    return;
  }
  if (sendFailed) {
    // 纠正轮的发送被明确拒绝（禁言/限频）：不再补发兜底，避免二次打扰或重复失败
    session.replyCorrection = 'failed';
    log.warn(`[reply-guard] ${session.chatKey || ''} 首轮未发送，纠正轮发送被拒（禁言/限频？）`);
    return;
  }
  if (superseded()) return;
  // 纠正仍没发（或预算不足跳过）：发一条固定说明，绝不转发模型正文
  try {
    await executeTool(toolDefs, ctx, 'send_message', JSON.stringify({ messages: [fallbackText] }));
  } catch (error) {
    log.warn(`[reply-guard] ${session.chatKey || ''} 兜底发送异常：${error?.message ?? error}`);
  }
  if (agent.store.hasUncertainEffects?.(session.leaseId)) {
    throw new Error('Delivery uncertain; batch held for operator review');
  }
  if (session.sent.length > 0) {
    session.replyCorrection = 'fallback';
    session.finishReason ||= '该回未发，已发送兜底说明';
    log.info(`[reply-guard] ${session.chatKey || ''} 首轮未发送 → 已发送兜底说明`);
  } else {
    session.replyCorrection = 'failed';
    log.warn(`[reply-guard] ${session.chatKey || ''} 首轮未发送，兜底也失败（禁言/限频？）`);
  }
}
