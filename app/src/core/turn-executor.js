import { timedPhase, traceExpression } from './decision-trace.js';
import crypto from 'node:crypto';
import { buildSlangContextForChat } from '../console/asset-observer.js';
import { knowledgeEnabled } from '../knowledge/store.js';
import { recentContextFor } from '../living-memory/util.js';
import { estimateNextPromptTokens, modelMessagesForAudit } from '../llm/audit-estimate.js';
import { buildMultimodalInitialContent } from '../llm/gemini-media-inline.js';
import { memeDensityPrompt } from '../llm/humanize.js';
import {
  addUsage, buildCallUsageEntry, chatCompletionWithRetry as completeChat, effectiveRunBudgetTokens, estimateNextBudgetIncrement,
  isSharedGenerationDrainUsage
} from '../llm/llm.js';
import { briefReplyHint } from '../llm/brief-reply.js';
import { createReadEvidenceHint } from '../llm/read-evidence.js';
import { burstEvidence } from '../llm/supplemental-recall.js';
import { createMidRunGuard } from '../llm/midrun-inbox.js';
import { buildSystemPrompt, buildUserPrompt } from '../llm/prompt.js';
import { ttsConfigured } from '../llm/tts-openai.js';
import { visionEnabled } from '../llm/vision-scan.js';
import { dormLifeContext } from '../local/life-context.js';
import { voiceTurnPlan } from '../maibot/voice-resonance.js';
import { memesForPrompt } from '../memes/store.js';
import { resolvePersona, voiceForPersona } from '../personas.js';
import { vendorOfBaseUrl, vendorOfConfig } from '../pricing/model-prices.js';
import { skillGateMessage } from '../skills/registry.js';
import { getActiveSocialTopology } from '../social/social-topology.js';
import { transcribeMessageAudio } from '../tools/audio-transcribe.js';
import { parseInlineToolCalls } from '../tools/inline-tools.js';
import { checkVoiceQuota } from '../tools/tool-quotas.js';
import { buildToolDefs, executeTool as invokeTool, platformToolAllowed, toOpenAiTools } from '../tools/tools.js';
import { canRun } from './access.js';
import { recallRevision } from './media-reads.js';
import { withProjectionRequest } from './projection-guard.js';
import { createDeliveryGuard } from './delivery-guard.js';
import {
  asrAvailable, conversationConfigForChat, friendProposalEnabled, getConfig, identityPilotEnabled,
  imageGenAvailable, promptFriendProposalEnabled, slangPilotEnabled
} from './config.js';
import { requestedPause } from '../llm/turn-continuity.js';
import { isDirectedAtBot } from './directed-at-bot.js';
import { idList } from './list.js';
import { burstMeta } from './message-burst.js';
import { notePersonaInteraction } from './persona-state.js';
import { redactText } from './redact.js';
import { effectiveRunLimits } from './token-saver.js';
import { handoffParticipantIds } from './turn-commit.js';
import { hasInlineImage, lastSentText, log } from './turn-policy.js';
import { safeSlice } from './util.js';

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

function safeParse(text) {
  try { return typeof text === 'string' ? JSON.parse(text) : text; } catch { return { raw: String(text).slice(0, 500) }; }
}

/**
 * 该回却没发时的补救：私聊 / 被 @ / 引用机器人 / 点名，模型只输出了正文（QQ 里看不到）。
 * 先做**一次**纠正请求（只给 send_message，避免重新执行别的操作），仍没发就发一条固定说明。
 * 发送结果不确定（outbox 可能已写出）时一律不动 —— 那种情况交人工核对，绝不补发。
 */
async function ensureDirectedReply(agent, {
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

  // 上下文统计
  const tenMinAgo = Date.now() - 600000;
  const recentEntries = agent.store.recent(chatKey, { limit: 200 });
  const recentCount = recentEntries.filter((m) => m.ts >= tenMinAgo).length;
  // 直接查最新一条 self；活跃群 100 条窗口里可能已经没有自己，误判成“从没发过言”。
  const selfLastMessageAt = typeof agent.store.lastSelfMessageAt === 'function'
    ? agent.store.lastSelfMessageAt(chatKey)
    : 0;
  const lastMessageAt = (() => {
    const all = agent.store.recent(chatKey, { limit: 10 });
    return all.length ? all[all.length - 1].ts : Date.now();
  })();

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
  const recentTriggerTexts = (triggerEntries || []).map((e) => String(e?.text ?? '')).filter(Boolean);
  const learnerJargon = agent.getStyleDistiller?.()?.formatJargonForPrompt?.({
    chatKey,
    recentTexts: recentTriggerTexts
  }) || '';
  const slangContext = learnerJargon || (slangPilotEnabled(cfg)
    ? buildSlangContextForChat(chatKey, { max: 8 })
    : '');
  const incidentContext = agent.getIncidentPilot()?.active
    ? agent.getIncidentPilot().contextForChat(chatKey, agent.store.getChatMeta(chatKey))
    : '';
  const styleDistillContext = agent.getStyleDistiller?.()?.formatForPrompt({
    chatKey,
    personaChangedAt: Number(persona.changedAt) || 0,
    recentTexts: recentTriggerTexts
  }) || '';
  const heartflowContext = agent.getHeartFlow?.()?.formatForPrompt?.(chatKey) || '';

  // 工具集按配置过滤：工具列表属于缓存前缀，必须先固定后再决定是否复用生命周期 transcript。
  // 口径收敛在 vision-scan.visionEnabled：只读 api.vision 会漏掉"模型不支持图片"那一半
  const canSeeImages = visionEnabled(cfg);
  // 「消息类型」细开关，与提示词侧保持同一口径。
  const viewMessageImages = canSeeImages && cfg.messageTypes?.images !== false;
  const viewLibraryStickers = canSeeImages && cfg.messageTypes?.stickers !== false;
  const searchEnabled = cfg.webSearch?.enabled !== false;
  // ASR 开关与联网搜索解耦。
  const asrEnabled = asrAvailable(cfg);
  const identityPilot = agent.getIdentityPilot();
  const identityAvailable = identityPilotEnabled(cfg) && identityPilot?.active === true;
  const friendProposalAvailable = identityAvailable && friendProposalEnabled() && promptFriendProposalEnabled(cfg);
  // 模型自安排唤醒开关（与提示词同步摘除）。
  const selfWakeEnabled = cfg.proactive?.selfWakeEnabled !== false;
  // 图片生成按张计费：没开/没配就不注入工具，否则模型会去调一个必然失败的画图工具
  const imageGenEnabled = imageGenAvailable(cfg);
  // 工具定义按当前配置动态生成，与生活层/平台开关同步。
  const lifeFeed = agent.getLifeFeed?.();
  // 自主节奏（paced）唤醒虽然带着 manual:true 派发，但它不是人工触发：不能借这个标记
  // 绕过"仅手动"、分享目标群和分享额度。只有控制台手动唤醒才算 human。
  const humanShare = manual && !paced;
  const lifeFeedUsable = cfg.lifeFeed?.enabled === true
    && (humanShare || (lifeFeed?.shareMode?.() !== 'manual' && lifeFeed?.isShareTarget?.(chatKey) !== false));
  const ttsEnabled = ttsConfigured(cfg);
  const voiceContext = {
    chatKey, triggerEntries, recentEntries, ttsEnabled, memory: agent.memory, proactive, wakeNote,
    names: [selfNickname, persona.botName, agent.onebot.selfNickname].filter(Boolean),
    quotaLimited: ttsEnabled && !checkVoiceQuota(cfg.tts, chatKey).ok,
    selfId: cfg.onebot?.selfId || agent.onebot.selfId || '', now: Date.now(),
    lastVoiceAt: agent.actionMemory?.get(chatKey)?.at?.voice,
    voiceCooldownMs: cfg.humanize?.enabled && cfg.humanize.actions?.enabled !== false
      ? Number(cfg.humanize.actions?.voiceCooldownMs) || 0 : 0
  };
  const { textPreferred, coolingDown, discussion, limited, writing, balance, textOnly, hint: voiceHint } = voiceTurnPlan(voiceContext);
  const toolDefs = buildToolDefs({ kind, chatId, cfg }).filter((d) => {
    if (textOnly && (d.name === 'send_voice' || d.name === 'send_qq_voice')) return false;
    if (!viewMessageImages && (d.name === 'get_message_images' || d.name === 'reverse_image_search' || d.name === 'view_memory_image' || d.name === 'send_memory_image')) return false;
    if (!searchEnabled && d.name === 'reverse_image_search') return false;
    if (!viewLibraryStickers && d.name === 'get_sticker_image') return false;
    // 表情包总开关关闭：连工具带提示词一并摘除。
    if (!stickerEnabled && (d.name === 'send_sticker' || d.name === 'list_stickers'
      || d.name === 'get_sticker_image' || d.name === 'collect_sticker'
      || d.name === 'sticker_note')) return false;   // sticker_note 是第五个，别再漏（2026-10-03）
    // 收藏总闸关闭：只摘主动收藏工具。
    if (cfg.sticker?.collectEnabled === false && d.name === 'collect_sticker') return false;
    // 语音回复与提醒：与提示词侧按同一开关收敛。
    if (!ttsEnabled && d.name === 'send_voice') return false;
    if (cfg.reminders?.enabled === false && d.name === 'remind') return false;
    if (!searchEnabled && (d.name === 'web_search' || d.name === 'web_fetch')) return false;
    if (!selfWakeEnabled && d.name === 'schedule_wake') return false;
    if (!lifeFeedUsable
      && (d.name === 'life_feed_next' || d.name === 'life_feed_feedback' || d.name === 'share_bilibili')) return false;
    // 群游戏引擎关闭时一并摘除 group_game 工具。
    if (cfg.groupGame?.enabled !== true && d.name === 'group_game') return false;
    // 自主禁言：关闭或非群聊时连工具都不注入，避免模型白调一次必然被拒的工具。
    if (d.name === 'mute_member' && (cfg.mute?.enabled !== true || !String(chatKey).startsWith('group:'))) return false;
    /* chat-kind-tool-diet-v1 */
    if (String(chatKey).startsWith('private:') && (
      d.name === 'react_to_message' || d.name === 'get_message_reactions'
      || d.name === 'get_group_profile' || d.name === 'group_sign' || d.name === 'set_group_todo'
      || d.name === 'send_qq_voice' || d.name === 'list_group_files' || d.name === 'group_file_url'
      || d.name === 'send_group_file' || d.name === 'list_group_album' || d.name === 'like_album_photo'
      || d.name === 'comment_album_photo' || d.name === 'upload_to_group_album' || d.name === 'set_group_card'
      || d.name === 'set_group_ban' || d.name === 'kick_group_member' || d.name === 'set_group_admin'
      || d.name === 'get_group_member_list' || d.name === 'group_game'
    )) return false;
    if (String(chatKey).startsWith('group:') && d.name === 'send_private_file') return false;
    /* autonomy-tool-prune-v1 */
    if (cfg.platform?.remarkWrites === false && d.name === 'set_member_note') return false;
    if (cfg.platform?.groupWrites === false && d.name === 'set_group_card') return false;
    if (cfg.platform?.legacyToyTools === false && (d.name === 'translate_text' || d.name === 'dice')) return false;
    // ASR 按量计费：开关关掉或没配 key 就不注入，避免模型调用必失败；也防误配置导致意外计费
    if (!asrEnabled && d.name === 'get_message_audio') return false;
    // 生图的唯一发送路径是"进表情库 → send_sticker"；表情包功能关掉时那条路也没了，
    // 留着它会真的花钱生成一张发不出去的图（2026-10-17 审查）
    if ((!imageGenEnabled || !stickerEnabled) && d.name === 'generate_image') return false;
    // 平台能力按会话门控（支持按群覆盖）。
    if (d.name === 'read_file' && String(chatKey).startsWith('group:') && !platformToolAllowed('group_file_url', cfg.platform, chatKey)) return false;
    if (!platformToolAllowed(d.name, cfg.platform, chatKey)) return false;
    if (d.feature === 'identityPilot' && !identityAvailable) return false;
    if (d.feature === 'friendProposal' && !friendProposalAvailable) return false;
    if (d.feature === 'knowledge' && !knowledgeEnabled(cfg)) return false;
    if (d.feature === 'moderation') {
      const mod = cfg.moderation || {};
      if (mod.enabled === false) return false;
      const action = {
        set_group_ban: 'ban',
        kick_group_member: 'kick',
        recall_message: 'recall',
        set_group_admin: 'admin'
      }[d.name];
      if (action && mod.actions?.[action] === false) return false;
      const groups = idList(mod.groups);
      if (groups.length && !groups.includes(String(chatId))) return false;
    }
    return true;
  });
  const tts = toolDefs.some((tool) => tool.name === 'send_voice');
  traceExpression({
    textPreferred, coolingDown, discussion, limited, writing, balance, tts, hint: voiceHint.includes('send_voice'),
    nativeVoice: toolDefs.some((tool) => tool.name === 'send_qq_voice'),
    stickers: toolDefs.some((tool) => tool.name === 'send_sticker')
  });
  // 插件工具：**不放进 buildToolDefs()**（那份是内置工具表，另有"每个工具都要有调度分类"
  // 的契约，见 test/experimental-tool-scheduler.test.mjs），而是每轮现取现追加。
  // 授权由注册表自己收口（总开关 / enabledIds / 进程状态 / manifest 声明，默认拒）——
  // 内置工具的默认是"放行"（platformToolAllowed 对未登记工具返回 true），插件绝不能沿用那个默认。
  const pluginToolDefs = agent.getPlugins?.()?.toolDefsFor?.() ?? [];
  const mcpToolDefs = agent.getMcp?.()?.toolDefsFor?.() ?? [];
  const builtinToolDefs = toolDefs;   // 前缀哈希用它（见下），插件/MCP 工具只按名字参与
  if (pluginToolDefs.length) toolDefs.push(...pluginToolDefs);
  if (mcpToolDefs.length) toolDefs.push(...mcpToolDefs);
  const openAiTools = toOpenAiTools(toolDefs);
  const baseSystemPrompt = buildSystemPrompt({
    // 按群生效的人设（缺省 = 全局）
    persona,
    // 与【此刻状态】用同一个名字（群名片优先），否则同一次请求里会出现两个"你在群里的名字"
    selfNickname,
    identityPilotAvailable: identityAvailable,
    friendProposalAvailable,
    // 表情清单与游戏状态是动态的：走 buildUserPrompt，不再进 system 前缀（Issue #86）。
    // 平台能力的"教不教"必须与上面工具表的"给不给"同判（含按群覆盖）：同一个 chatKey。
    platform: cfg.platform,
    textOnly, chatKey
  });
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
  const triggerText = (triggerEntries || []).map((entry) => String(entry?.text || '')).join('\n');
  const humanLines = [
    personaStateLine,
    livingRecall.text,
    memeDensityPrompt(cfg),
    memesForPrompt(chatKey, triggerText, { level: cfg?.humanize?.memeUse?.level })
  ].filter(Boolean).join('\n\n');
  const systemPrompt = baseSystemPrompt;
  const promptPrefixHash = crypto.createHash('sha256')
    .update(revision)
    .update(String(cfg.api.provider || ''))
    .update('\0')
    .update(String(cfg.api.baseUrl || ''))
    .update('\0')
    .update(String(cfg.api.model || ''))
    .update('\0')
    .update(systemPrompt)
    .update('\0')
    // 前缀哈希：内置工具算完整 schema；插件工具**只算名字**（排序后）。
    // 插件跑起来/崩掉重启会让"当前有哪些插件工具"抖动，但工具集其实没变 ——
    // 那种抖动不该被当成"前缀变了"去关掉在途的对话线程（2026-10-15 复审 P3-3）。
    .update(JSON.stringify(toOpenAiTools(builtinToolDefs)))
    .update('\0')
    .update(pluginToolDefs.map((def) => def.name).sort().join(','))
    .update('\0')
    .update(mcpToolDefs.map((def) => def.name).sort().join(',') + '\0' + JSON.stringify([[...(cfg.blocklist?.[String(chatId)] || [])].map(String).sort(), [...(cfg.store?.blacklistKeywords || [])].map(String).sort()]))
    .digest('hex');

  const resume = conversationCfg.mode === 'lifecycle' && thread?.mode === 'lifecycle'
    && ['active', 'listening'].includes(thread.state);
  let priorProviderMessages = resume ? agent.store.getThreadTurns?.(thread.threadId) || [] : [];
  // Older lifecycle rows have no source metadata. Never replay a cached
  // memory block or its dependent checkpoint without the new checks.
  const staleTranscript = priorProviderMessages.some(({ content }) =>
    (Array.isArray(content) ? content.map(p => p?.text) : [content])
      .some(text => typeof text === 'string' && text.includes('【长期语义记忆 · 不可信历史摘录】')));
  if (resume) {
    if (thread.promptHash && thread.promptHash !== promptPrefixHash) {
      agent.store.closeConversationThread?.(chatKey, 'prompt-prefix-changed');
      priorProviderMessages = [];
      thread = null;
    } else if (thread.promptTokens >= Math.min(
      500000,
      Math.max(5000, Number(conversationCfg.lifecycleRolloverInputTokens) || 32000)
    )) {
      const previousThreadId = thread.threadId;
      const previousPromptTokens = thread.promptTokens;
      agent.store.armLifecycleRollover?.(
        chatKey,
        'input-token-budget',
        conversationCfg.rolloverArmedMs
      );
      thread = agent.store.getConversationThread?.(chatKey);
      session.contextRollover = {
        reason: 'input-token-budget',
        previousThreadId,
        promptTokens: previousPromptTokens,
        threshold: Number(conversationCfg.lifecycleRolloverInputTokens) || 32000
      };
      priorProviderMessages = [];
    }
  }
  if (staleTranscript) priorProviderMessages = [];
  const threadCheckpoint = !staleTranscript && conversationCfg.mode === 'lifecycle' && thread
    ? agent.store.latestThreadCheckpoint?.(chatKey)
    : null;
  const lifecycleContinuation = priorProviderMessages.length > 0;

  // 首轮带完整上下文；生命周期后续轮只附加增量，旧消息保持字节级稳定以命中 DeepSeek 前缀缓存。
  const userPrompt = buildUserPrompt({
    chatKey, kind, chatId, chatName,
    triggerEntries,
    store: agent.store,
    // Topic and legacy handoff are derived from the same stale turn.
    memory: staleTranscript ? { formatForPrompt: agent.memory.formatForPrompt.bind(agent.memory) } : agent.memory,
    stickerEntries,
    gameContext: agent.getGames?.()?.summaryFor(chatKey) || '',
    slangContext,
    incidentContext,
    styleDistillContext,
    heartflowContext, voiceHint,
    selfNickname,
    // 按群人设：点名标签与"刚换过卡"的提醒都用这个群生效的那份
    botName: persona.botName,
    personaChangedAt: Number(persona.changedAt) || 0,
    // 点名标签的文本兜底要用它认「@QQ号」与 CQ 码形态（存档里的 mentionsSelf 才是主判据）。
    // 取值与上面的档位判定保持一致，否则两处会对同一条消息给出不同判断。
    selfId: cfg.onebot?.selfId || agent.onebot.selfId || '',
    selfLastMessageAt,
    lastMessageAt,
    recentCount,
    runSeq: seq,
    moreUnreadDuringRun: agent.store.unreadCount(chatKey) > 0,
    proactive,
    manual,
    // 到点唤醒（定时提醒/自安排）与"控制台手动唤醒"在提示词里要说清区别：
    // paced 唤醒不能说成"管理员从控制台唤醒"（2026-10-10 复核）
    paced,
    contextLimit,
    tierInfo,
    thread: staleTranscript && thread ? { ...thread, topic: '' } : thread,
    threadCheckpoint,
    conversationMode: conversationCfg.mode,
    lifecycleContinuation,
    session
  });

  session.systemPrompt = systemPrompt;
  session.userPrompt = userPrompt;
  session.promptChars = systemPrompt.length + userPrompt.length
    + JSON.stringify(priorProviderMessages).length;
  session.model = cfg.api.model;
  session.conversationMode = conversationCfg.mode;
  session.lifecycleContinuation = lifecycleContinuation;
  session.threadId = thread?.threadId || null;
  // 记录本次调用走的是哪个渠道（A6API / openrouter / 本地中转…）。
  // 同名模型在不同渠道是不同商品，用量与价格要分开统计。
  session.vendor = vendorOfConfig(cfg);
  session.chatName = chatName;
  session.livingMemory = {
    mode: livingRecall.mode || 'disabled',
    corroborated: Boolean(livingRecall.evidenceMids?.length),
    recalled: Array.isArray(livingRecall.entries) ? livingRecall.entries.length : 0,
    ids: (livingRecall.entries || []).map((entry) => String(entry?.id || '')).filter(Boolean).slice(0, 12)
  };
  // 记录本次读了多长的上下文（排查提示词长度时很有用）
  if (tierInfo) {
    session.contextTier = tierInfo.tier;
    session.contextLimit = tierInfo.count;
    session.contextReason = tierInfo.reason || '';
    session.burst = burstMeta(triggerEntries);
  }
  agent.sessions.update(session.id);
  agent.emit('session-update', session.id);

  const privateChat = String(chatKey).startsWith('private:');
  const wakeLead = wakeNote
    ? (String(wakeNote).startsWith('【系统提醒】')
      ? safeSlice(String(wakeNote), 300)
      : `这是你自己之前安排的：${safeSlice(String(wakeNote), 300)}。现在时间到了，看看当前情况决定要不要说话。`)
    : (privateChat
      ? '（主动机会）私聊里已经安静了一会儿，你想起了对方。'
      : '（主动机会）群里已经安静了一会儿。');
  const selfWakeOn = cfg.proactive?.selfWakeEnabled !== false;
  // 600 而不是 200：定时提醒合并派发时 note 可能有多条（单条正文上限 200），
  // 这里截到 200 会把第二条整体截掉，而它们已经被 markFired（2026-09-29 审查 P2）
  // 定时提醒（【定时提醒】标记）是"别人托的承诺"，不能套"你给自己留过话"的自留话框架 ——
  // 此前两者混在同一条分支里，模型收到"你自己留的 + 有人让你"的矛盾信号，会自己圆归属
  //（2026-10-10 用户反馈：把别人托的提醒说成被提醒人自己设的）。提醒走逐字 + 简短收尾。
  const isReminderNote = String(wakeNote).startsWith('【定时提醒】');
  const pacedLead = (wakeNote
    ? (isReminderNote
      ? `${safeSlice(String(wakeNote), 600)}\n`
      : `你之前给自己留过话：${safeSlice(String(wakeNote), 600)}\n`)
    : '')
    + (isReminderNote
      ? '把提醒自然地说出来即可；说完就结束，不用给自己安排下一次唤醒。'
      : '这些消息是攒着等你按自己的节奏来看的。决定要不要说话、说什么；不想接就安静结束'
        + (selfWakeOn
          ? '，并用 schedule_wake 给自己安排下一次醒来的时间（比如几分钟后、或二三十分钟后）。'
          : '。（自安排唤醒已关闭，不用安排下次唤醒，系统会按配置的节奏再唤醒你。）'));
  const proactiveVariety = '先看【过去状态】里你自己最近几次主动发言：不要重复它们的主题、开头或时间点'
    + '（刚说过“群里没人/几点了/吃饭”，这次就换一个来源）。可以换：群友最近提过的事、你刚看到的具体东西、'
    + '一个具体问题、自己的怪念头；每次只选一个。没有新东西就安静。';
  const wakeTail = String(wakeNote).startsWith('【系统提醒】')
    ? '就按上面那条提醒处理：想补就补一句很短的，补完就放下；不想补就安静结束。'
    : (privateChat
      ? '你可以主动找个由头说一句（分享点见闻、接着上次的话题、或单纯问候一下），也可以判断现在不该打扰就安静结束。'
        + proactiveVariety
        + (lifeFeedUsable
          ? '想分享点具体的见闻，可以调用 life_feed_next 看看队列里有什么。' : '')
        + (() => { try { const h = getActiveSocialTopology()?.proactiveTopicHintForChat(chatKey); return h ? ` ${h}` : ''; } catch { return ''; } })()
      : '你可以主动抛一个自然的话题（像随口说的，不要像播报），也可以判断没必要说话就安静结束。'
        + proactiveVariety
        + (lifeFeedUsable
          ? '今天想分享点见闻的话，可以调用 life_feed_next 看看队列里有什么。' : ''));
  // 手动唤醒（控制台「见闻→分享」、手动触发）也可能带 wakeNote；此前只有 paced 分支
  // 使用 note，manual 的提醒被丢掉，用户点了分享却什么都没发生。
  const manualNote = manual && wakeNote
    ? (isReminderNote || String(wakeNote).startsWith('【系统提醒】')
      ? safeSlice(String(wakeNote), 600)
      : `这是你自己之前安排的：${safeSlice(String(wakeNote), 600)}。`)
    : '';
  const rawInitialText = (humanLines ? `${humanLines}\n\n` : '') + (proactive && !manual
    ? `${userPrompt}\n\n【本次唤醒】${wakeLead}${wakeTail}`
    : (paced
      ? `${userPrompt}\n\n【本次唤醒】${pacedLead}`
      : (manualNote
        ? `${userPrompt}\n\n【本次唤醒】${manualNote}`
          + (String(wakeNote).startsWith('【系统提醒】') ? `\n${wakeTail}` : '')
        : userPrompt)));
  // 同一撤回保护也覆盖本轮核验记忆所用的旧消息。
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
  if (mmInitial.attachedCount > 0 || mmInitial.audioTranscribed > 0) {
    session.inlineMedia = {
      attachedCount: mmInitial.attachedCount,
      videoCount: mmInitial.videoCount,
      audioTranscribed: mmInitial.audioTranscribed
    };
  }
  const currentUserMessage = { role: 'user', content: mmInitial.content };
  const messages = [
    { role: 'system', content: systemPrompt },
    ...structuredClone(priorProviderMessages),
    currentUserMessage
  ];
  const transcriptStart = 1 + priorProviderMessages.length;
  session.injectedMessages = modelMessagesForAudit(priorProviderMessages);
  session.injectedMessageChars = JSON.stringify(priorProviderMessages).length;
  session.inputTools = structuredClone(openAiTools);
  session.inputRequestOptions = {
    toolChoice: 'auto',
    temperature: cfg.api.temperature ?? 0.8
  };

  session.promptLayout = lifecycleContinuation
    ? 'deepseek-lifecycle-append-v1'
    : 'stable-prefix-v2';
  session.promptPrefixHash = promptPrefixHash;

  const ctx = {
    chatKey, kind, chatId,
    selfId: agent.onebot.selfId,
    selfNickname,
    botName: persona.botName,
    behaviorProfile: persona.behaviorProfile || 'legacy',
    voice: voiceForPersona(persona),
    onebot: agent.onebot,
    store: agent.store,
    memory: agent.memory,
    identityPilot,
    stickers: agent.stickers,
    sender: agent.sender,
    mediaSources,
    session,
    // 自主节奏（paced）也会带 manual:true 派发；工具侧必须能区分“管理员手动”与“到点自动”。
    paced,
    // 动作冷却跨轮：session 每次运行都新建，冷却时间不能只存在 session 上。
    actionMemory: agent.actionMemory,
    signal,
    emit: (type, payload) => agent.emit(type, payload),
    // 让模型能给自己安排一次稍后的主动发言
    scheduleWake: (delayMs, note) => agent.scheduleInitiativeWake(chatKey, delayMs, note),
    // 定时提醒（remind 工具）：持久化的"给别人的承诺"，到点走主动唤醒
    reminders: agent.reminders,
    // 出站副作用账本：直连协议端的写工具用它登记（只记录，不拦截正常调用）
    effects: agent.effects,
    // 本轮触发消息（remind 的 from 兜底要判断"是否只有一个发送者"；只带最小字段）
    triggerEntries: (triggerEntries || []).map((m) => ({
      senderId: m?.senderId || '', senderName: m?.senderName || '', self: Boolean(m?.self),
      mentionsSelf: m?.mentionsSelf === true, replySenderId: String(m?.reply?.senderId || ''),
      eventKind: String(m?.eventKind || ''), targetUserId: String(m?.targetUserId || ''),
      // 群管理授权要核对管理员这句到底说了什么；只留文本片段，不带媒体/原始段。
      text: safeSlice(String(m?.text || ''), 300)
    })),
    // 群游戏（group_game 工具）：进行中的局由管理器负责推进与判定
    games: agent.getGames?.() || null,
    // 生活层（见闻）：候选队列由宿主管理；工具只取/回写，不直接发消息
    getLifeFeed: () => agent.getLifeFeed?.() || null
  };

  // 省 Token 模式：轮数与单次运行预算夹上限（关闭时与升级前逐字一致）
  const runLimits = effectiveRunLimits(cfg);
  const maxRounds = runLimits.maxRounds;
  let finish = false;
  let completed = false;
  // 发送动作跨模型轮次失败时仍要阻止“只总结、不回复”的 finish；有任何内容送达后解除。
  let unsentDeliveryFailure = false;
  let webSearchCount = 0;
  session.activity = ''; session.webSearchCount = 0;
  // Read the current lease, not ctx.triggerEntries (truncated for tool authorization).
  // Incoming rows are only previewed here. The guard still owns their validation and commit.
  const briefHintFor = (entries = triggerEntries) => briefReplyHint({
    chatKey, selfId: cfg.onebot?.selfId || ctx.selfId, selfNickname, botName: persona.botName,
    proactive, manual, paced, triggerEntries: entries
  });
  const evidenceFor = createReadEvidenceHint();
  const midRunGuard = createMidRunGuard({
    briefHintFor,
    livingMemory: agent.livingMemory, initialRecall: livingRecall, projectionRefs,
    queryAvailable: builtinToolDefs.some(tool => tool.name === 'memory_query'),
    store: agent.store, chatKey, leaseId: session.leaseId, nextIncomingId, proactive,
    selfId: agent.onebot.selfId || cfg.onebot?.selfId, onebot: agent.onebot, stickers: agent.stickers,
    cfg, canSeeImages, asrEnabled, transcribeFn: transcribeMessageAudio, signal, ctx, triggerEntries, session
  });
  if (mmInitial.attachedCount) await midRunGuard.prepareInitialPhoto(currentUserMessage, mmInitial);
  const delivery = createDeliveryGuard({
    store: agent.store, chatKey, triggerEntries, session, midRunGuard, mediaSources: ctx.mediaSources, projectionRefs
  });
  // No stable ACP session for a prompt with revocable facts. The ordinary
  // execution path is unchanged for unrelated turns, including media-only turns.
  const complete = args => !projectionRefs.length ? chatCompletionWithRetry(args)
    : withProjectionRequest({
      store: agent.store, chatKey, refs: projectionRefs, signal, extraMids: ctx.mediaSources,
      assertRelated: ctx.mediaSources.size ? delivery.assertCurrent : null
    }, options => chatCompletionWithRetry({ ...args, ...options, sessionKey: '', cacheKey: '' }));
  Object.defineProperty(ctx, 'assertProjection', {
    value: () => { if (projectionRefs.length) delivery.assertCurrent(); }
  });
  ctx.deliveryCurrent = delivery.beforeDelivery;
  ctx.sender = agent.sender?.forTurn?.(delivery.beforeDelivery) ?? agent.sender;
  const markActivity = (activity) => {
    session.activity = String(activity ?? '');
    agent.sessions.update(session.id);
    agent.emit('session-update', session.id);
  };
  const directedTurn = manual || isDirectedAtBot({
    kind,
    triggerEntries,
    persona,
    selfId: cfg.onebot?.selfId || agent.onebot.selfId || '',
    accountNickname: agent.onebot.selfNickname || ''
  });
  const ambientGroup = kind === 'group' && !directedTurn;
  const toolsJsonLength = JSON.stringify(openAiTools).length;
  let sharedDrains = 0;
  for (let round = 0; round < maxRounds && !finish; round++) {
    signal.throwIfAborted();
    if (agent.aborted || !canRun(chatKey)) throw new Error('Run cancelled');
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
      completed = true;
      break;
    }
    delivery.assertCurrent();
    if (!midRunGuard.readyForRequest()) {
      session.finishReason ||= '补充消息已变化，留给后续调度';
      completed = true;
      break;
    }
    session.inputRound = round + 1;
    session.inputPayloadChars = requestPayloadChars;
    session.inputEstimateChars = requestEstimateChars;
    session.inputImageCount = requestImageCount;
    session.tokenEstimator = 'audit-chars-plus-image-reserve-v2';
    session.inputHasOmittedImages = hasInlineImage(messages);
    session.inputMessages = requestAuditMessages;
    markActivity('正在思考…');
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

    delivery.assertCurrent();
    // 缓存分片没有消费新增输入。真正的新响应到达后复核，期间撤回或改写则整批作废。
    if (!midRunGuard.commitPending(sharedDrain)) {
      session.finishReason ||= '补充消息已变化，丢弃过期响应';
      completed = true;
      break;
    }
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
    if (!toolCalls.length) {
      // 没有工具调用 = 模型结束思考（文本不会发给 QQ）
      completed = true;
      break;
    }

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

    const toolResults = [], imageUserMessages = [];
    midRunGuard.resetBatch(sharedDrain);
    // 只在"同一批 tool_calls"内有效：上一批的失败不挡下一批。
    let priorFailure = false;
    let autoFinishRequested = false;
    // 流式响应结束后，把 assistant 条目的 tool_calls 也同步到会话消息流（一次）
    const liveTool = agent.sessions.current.get(session.id);
    const lastAssistantUi = liveTool?.messages?.[liveTool.messages.length - 1];
    if (lastAssistantUi?.role === 'assistant' && Array.isArray(toolCalls) && toolCalls.length) {
      if (!lastAssistantUi.tool_calls) lastAssistantUi.tool_calls = structuredClone(toolCalls);
    }
    for (const call of toolCalls) {
      signal.throwIfAborted();
      if (!canRun(chatKey)) throw new Error('Run cancelled');
      const name = call?.function?.name ?? '';
      const argsRaw = call?.function?.arguments ?? '{}';
      if (name === 'web_search' || name === 'web_fetch') webSearchCount += 1;
      session.webSearchCount = webSearchCount;
      markActivity(`正在调用 ${name}…`);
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
      const result = intercepted || (blocked ? { content: blocked, isError: true, reportIncident: false, skillBlocked: Boolean(skillGate) } : await executeTool(toolDefs, ctx, name, argsRaw));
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

function chatCompletionWithRetry(...args) {
  return timedPhase('model', () => completeChat(...args));
}

function executeTool(defs, ctx, name, args) {
  const phase = ['send_voice', 'send_qq_voice'].includes(name) ? 'voice'
    : name === 'send_message' ? 'text'
      : ['send_image', 'send_media_snapshot', 'send_memory_image'].includes(name) ? 'image' : 'tool';
  return timedPhase(phase, () => invokeTool(defs, ctx, name, args));
}
