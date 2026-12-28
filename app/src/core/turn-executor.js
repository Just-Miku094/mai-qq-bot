import {
  traceExpression, recentContextFor, buildMultimodalInitialContent, burstEvidence,
  dormLifeContext, resolvePersona, transcribeMessageAudio, canRun, recallRevision,
  conversationConfigForChat, getConfig, requestedPause, notePersonaInteraction,
  effectiveRunLimits, handoffParticipantIds, log
} from './turn-executor-deps.js';
import { ensureDirectedReply } from './turn-executor-reply.js';
import { selectTurnTools } from './turn-executor-capabilities.js';
import { preparePrompt } from './turn-executor-prompt.js';
import { readRecent, readTurnContext, assembleInput } from './turn-executor-context.js';
import { prepareInbox, bindDelivery } from './turn-executor-delivery.js';
import { prepareRequest, recordUsage, projectResponse } from './turn-executor-model.js';
import { projectTranscript, recordToolResult } from './turn-executor-result.js';
import { safeParse, executeTool, beginBatch, checkToolCall, applyToolOutcome } from './turn-executor-tools.js';
// Keep all turn-level suspension points here so extraction introduces no extra promise hops.

async function runAgent(agent, session, {
  kind,
  chatId,
  chatKey,
  triggerEntries,
  proactive,
  wakeNote = '',
  paced = false,
  manual = false,
  seq,
  nextIncomingId,
  contextLimit = null,
  tierInfo = null,
  conversation = null,
  signal
}) {
  const cfg = getConfig();
  // 固定本轮的撤回版本。异步取图或模型请求返回后，旧响应只能落入旧会话。
  const revision = recallRevision(agent.store, chatKey);
  // 本轮生效的人设：全局 persona + 这个群的覆盖（见 personas.resolvePersona）。
  // 一次解析、多处共用 —— 提示词、群内显示名、运行记录必须是同一份，
  // 否则会出现"提示词是猫娘、落款还是小鲸鱼"。
  const persona = resolvePersona(cfg, chatKey);
  // 明确暂停时无需调用模型，也不能被回复纠正当成漏发。
  if (!manual && !proactive && !paced && requestedPause({
    kind, chatId, selfId: cfg.onebot?.selfId || agent.onebot.selfId, triggerEntries
  })) {
    traceExpression({ paused: true });
    session.replyCorrection = 'skipped';
    session.finishReason = '对方要求暂停回复，本轮保持安静';
    return { providerTranscriptDelta: [], forceThreadRollover: '' };
  }
  // 人类化状态：有真实互动才轻微抬心情/掉精力；关闭时整条链路不碰。
  if (cfg.humanize?.enabled === true && triggerEntries?.length) {
    notePersonaInteraction(persona, { kind: 'incoming' });
    if (cfg.humanize?.relationship?.enabled !== false) {
      try {
        for (const userId of handoffParticipantIds(triggerEntries)) {
          agent.memory.noteInteraction?.(userId, { at: Date.now() });
        }
      } catch { /* 关系记忆写盘失败不能打断本轮回复 */ }
    }
  }
  const conversationCfg = conversation || conversationConfigForChat(chatKey);
  const chatName = kind === 'group' ? await lookupChatName(agent, chatId) : '';
  const selfNickname = kind === 'group' ? (persona.selfNickname || agent.onebot.selfNickname || persona.botName) : persona.botName;
  let thread = conversationCfg.mode !== 'legacy'
    ? agent.store.getConversationThread?.(chatKey)
    : null;
  if (thread && thread.mode !== conversationCfg.mode) thread = null;
  const recent = readRecent(agent, chatKey);

  // 表情包总开关：关掉时连动作类工具带清单一起摘（见下方 toolDefs 过滤，2026-10-02 用户反馈）
  const stickerEnabled = cfg.sticker?.enabled !== false;
  // 表情库快照（提示词用）
  let stickerEntries = [];
  if (stickerEnabled) {
    try {
      const entries = (await agent.stickers.sync(false)).entries ?? [];
      stickerEntries = entries.filter(e => !agent.stickers.recentSameSend?.(chatKey, e.id));
    } catch { stickerEntries = []; }
  }
  const context = readTurnContext(agent, cfg, persona, chatKey, triggerEntries);
  const capabilities = selectTurnTools({
    agent, cfg, persona, chatKey, chatId, kind, selfNickname, triggerEntries,
    recentEntries: recent.recentEntries, proactive, wakeNote, manual, paced, stickerEnabled
  });
  const { canSeeImages, asrEnabled, toolDefs, openAiTools, identityPilot, builtinToolDefs } = capabilities;

  // 状态行放本轮 user 消息，不拼进 system prompt：system 前缀参与 cacheKey/线程续接判定，
  // 每半小时变一次会让前缀缓存和 lifecycle 线程反复失效。
  const personaStateLine = dormLifeContext({ chatKey, triggerEntries }); // dorm context v3
  // 长期语义记忆属于每轮临时上下文：放入 user 内容而非 system 前缀，避免检索结果变化让
  // lifecycle 线程与前缀缓存失效。服务不可用时仅跳过召回，聊天主链路照常。
  let livingRecall = { text: '', entries: [], mode: 'disabled' };
  try {
    const recentContext = agent.livingMemory ? recentContextFor(agent.store, chatKey, triggerEntries) : [];
    livingRecall = await agent.livingMemory?.recall?.({
      chatKey, triggerEntries, recentContext, signal, messageStore: proactive ? null : agent.store,
      evidenceTrigger: burstEvidence({ chatKey, triggerEntries, proactive, cfg, livingMemory: agent.livingMemory })
    }) || livingRecall;
  } catch (error) {
    log.warn(`[living-memory] ${chatKey} 召回异常，已跳过：`, error?.message ?? error);
  }
  const prompt = preparePrompt({
    agent, session, cfg, persona, revision, chatKey, kind, chatId, chatName, selfNickname,
    triggerEntries, personaStateLine, livingRecall, conversationCfg, thread,
    stickerEntries, proactive, manual, paced, seq, contextLimit, tierInfo, wakeNote,
    recent, context, capabilities
  });
  const { rawInitialText, promptPrefixHash, staleTranscript } = prompt;

  const mediaSources = new Set(livingRecall.evidenceMids || []);
  const projectionRefs = [...(livingRecall.projectionRefs || [])];
  const mmInitial = await buildMultimodalInitialContent({
    mediaSources,
    allowFollowup: !proactive,
    baseText: rawInitialText,
    triggerEntries,
    chatKey,
    store: agent.store,
    onebot: agent.onebot,
    stickers: agent.stickers,
    cfg,
    canSeeImages,
    asrEnabled,
    transcribeFn: transcribeMessageAudio,
    signal
  });
  const { ctx, messages, currentUserMessage, transcriptStart } = assembleInput({
    agent, session, chatKey, kind, chatId, selfNickname, persona, identityPilot,
    mediaSources, paced, signal, triggerEntries, mmInitial, openAiTools, cfg, prompt
  });

  // 省 Token 模式：轮数与单次运行预算夹上限（关闭时与升级前逐字一致）
  const runLimits = effectiveRunLimits(cfg);
  const maxRounds = runLimits.maxRounds;
  let finish = false;
  let completed = false;
  // 发送动作跨模型轮次失败时仍要阻止“只总结、不回复”的 finish；有任何内容送达后解除。
  let unsentDeliveryFailure = false;
  let webSearchCount = 0;
  session.activity = ''; session.webSearchCount = 0;
  const { briefHintFor, evidenceFor, midRunGuard } = prepareInbox({
    agent, session, cfg, chatKey, selfNickname, persona, proactive, manual, paced, triggerEntries,
    livingRecall, projectionRefs, builtinToolDefs, nextIncomingId, canSeeImages, asrEnabled, signal, ctx
  });
  if (mmInitial.attachedCount) await midRunGuard.prepareInitialPhoto(currentUserMessage, mmInitial);
  const { delivery, complete, markActivity, ambientGroup } = bindDelivery({
    agent, session, chatKey, kind, triggerEntries, midRunGuard, ctx, projectionRefs, signal, manual, persona, cfg
  });
  const toolsJsonLength = JSON.stringify(openAiTools).length;
  let sharedDrains = 0;
  for (let round = 0; round < maxRounds && !finish; round++) {
    signal.throwIfAborted();
    if (agent.aborted || !canRun(chatKey)) throw new Error('Run cancelled');
    if (!prepareRequest({
      runLimits, session, messages, openAiTools, toolsJsonLength, round, delivery, midRunGuard, markActivity
    })) {
      completed = true;
      break;
    }
    // 网络抖动/5xx/429 会自动重试（同一轮请求，messages 不变，幂等不重复发言）
    const response = await complete({
      messages,
      tools: openAiTools,
      signal,
      cacheKey: `qq-agent:${promptPrefixHash.slice(0, 32)}`,
      sessionKey: `qq-agent:${chatKey}:${promptPrefixHash.slice(0, 16)}`,
      purpose: 'chat',
      ambientGroup
    });
    signal.throwIfAborted();
    const sharedDrain = recordUsage(session, response, round);
    delivery.assertCurrent();
    // 缓存分片没有消费新增输入。真正的新响应到达后复核，期间撤回或改写则整批作废。
    if (!midRunGuard.commitPending(sharedDrain)) {
      session.finishReason ||= '补充消息已变化，丢弃过期响应';
      completed = true;
      break;
    }
    const toolCalls = projectResponse({ response, round, messages, session, markActivity, agent });
    if (!toolCalls.length) {
      // 没有工具调用 = 模型结束思考（文本不会发给 QQ）
      completed = true;
      break;
    }

    const { toolResults, imageUserMessages } = beginBatch(session, agent, toolCalls, midRunGuard, sharedDrain);
    // 只在"同一批 tool_calls"内有效：上一批的失败不挡下一批。
    let priorFailure = false;
    let autoFinishRequested = false;
    for (const call of toolCalls) {
      signal.throwIfAborted();
      if (!canRun(chatKey)) throw new Error('Run cancelled');
      const name = call?.function?.name ?? '';
      const argsRaw = call?.function?.arguments ?? '{}';
      if (name === 'web_search' || name === 'web_fetch') webSearchCount += 1;
      session.webSearchCount = webSearchCount;
      markActivity(`正在调用 ${name}…`);
      const { intercepted, blocked, skillGate } = checkToolCall({
        ctx, name, argsRaw, finish, priorFailure, unsentDeliveryFailure, session, midRunGuard, delivery
      });
      const result = intercepted || (blocked ? { content: blocked, isError: true, reportIncident: false, skillBlocked: Boolean(skillGate) } : await executeTool(toolDefs, ctx, name, argsRaw));
      const { uncertain, contentStr } = recordToolResult({
        agent, session, chatKey, midRunGuard, delivery, name, result, toolResults, imageUserMessages, call, argsRaw
      });
      if (name === 'memory_query' && !result.isError && !sharedDrain && round + 1 < maxRounds
        && !midRunGuard.hasNewInput() && !session.sent.length && !session.visibleReply) {
        const note = await midRunGuard.fromImageQuery(result.parsedArgs ?? safeParse(argsRaw));
        if (note) imageUserMessages.push({ role: 'user', content: note });
      }
      agent.sessions.update(session.id);
      agent.emit('session-update', session.id);
      // 在途发送结果未决时保留核对记录，不走撤回或补发分支。
      if (uncertain) throw new Error('Delivery uncertain; batch held for operator review');
      signal.throwIfAborted();
      ({ priorFailure, unsentDeliveryFailure, autoFinishRequested, finish } = applyToolOutcome({
        result, name, contentStr, session, priorFailure, unsentDeliveryFailure, autoFinishRequested, finish
      }));
    }
    if (autoFinishRequested && !priorFailure && !unsentDeliveryFailure) finish = true;
    const lastChance = maxRounds >= 3 && round === maxRounds - 2;
    if (sharedDrain && sharedDrains < maxRounds) {
      sharedDrains += 1;
      round -= 1;
    }
    messages.push(...toolResults.map(({ role, tool_call_id, name, content }) => ({ role, tool_call_id, content, name })));
    // 图片消息跟随在全部 tool 结果之后（OpenAI 校验要求每个 tool_call 都有对应 tool 消息）
    messages.push(...imageUserMessages);
    if (midRunGuard.deferAfterDelivery()) {
      completed = true;
      break;
    }
    // A separate note keeps receipts parseable and never changes tool permissions or
    // delivery. A later message takes priority over advice for the previous question.
    if (!finish && !sharedDrain && round + 1 < maxRounds && toolResults.length
      && !session.sent.length && !session.visibleReply) {
      const hint = lastChance
        ? '[系统提示：工具查询轮次即将用尽，下一轮请直接基于已有信息调用 send_message 回复并调用 finish，不要再继续查询。]'
        : (!proactive && !manual && !paced ? evidenceFor(imageUserMessages.length ? [] : toolResults, triggerEntries?.length) : '');
      if (hint && !midRunGuard.hasNewInput()) {
        messages.push({ role: 'user', content: [hint, briefHintFor()].filter(Boolean).join('\n') });
      }
    }
    if (round + 1 < maxRounds) await midRunGuard.flushBatch(finish, messages);
    // 给 UI 的简化消息流（跳过纯 tool 结果的重复展示）
  }

  signal.throwIfAborted();
  // 该回却没发：只有正文、没有 send_message（QQ 里看不到）。一次纠正 + 固定兜底。
  // 放在轮数判定之前：跑满轮数且一条没发，同样属于"该回未发"，兜底文案会区分这两种原因。
  if (midRunGuard.discardPending(messages)) {
    session.replyCorrection = 'skipped';
  } else {
    await ensureDirectedReply(agent, {
      session, messages, ctx, toolDefs, persona, kind, triggerEntries,
      proactive, manual, signal, runLimits, midRunGuard, complete,
      briefHint: briefHintFor(), roundsExhausted: !finish && !completed
    });
  }
  delivery.assertCurrent();
  // 轮次用尽是"干不完活"的护栏，不是"需要人工核对"的故障：与 token 预算同口径，
  // 当作本轮正常收尾（已经说的话照常发出、消息正常 ack），并在会话里标注原因。
  // 不能标成可重试去重跑整轮：一条跑满 maxRounds 的会话重跑同样会跑满，成本放大且无解。
  if (!finish && !completed) {
    completed = true;
    session.roundBudgetStopped = true;
    session.finishReason ||= session.sent.length
      ? '已发送内容，因本轮模型轮数用尽安全结束'
      : '本轮模型轮数用尽，已安全结束';
  }
  return projectTranscript({
    conversationCfg, messages, transcriptStart, session, projectionRefs, staleTranscript
  });
}

async function lookupChatName(agent, groupId) {
  if (agent.chatNameCache.has(groupId)) return agent.chatNameCache.get(groupId);
  try {
    const info = await agent.onebot.getGroupInfo(groupId);
    if (info?.group_name) {
      agent.chatNameCache.set(groupId, String(info.group_name));
      return String(info.group_name);
    }
  } catch { /* 拿不到就用群号 */ }
  return '';
}

export {
  lookupChatName, runAgent
};
export { finishBarrierBlock } from './turn-executor-tools.js';
