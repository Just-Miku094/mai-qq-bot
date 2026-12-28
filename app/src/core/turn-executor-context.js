import {
  buildSlangContextForChat, modelMessagesForAudit, voiceForPersona, slangPilotEnabled, safeSlice
} from './turn-executor-deps.js';

export function readRecent(agent, chatKey) {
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
  return { recentEntries, recentCount, selfLastMessageAt, lastMessageAt };
}

export function readTurnContext(agent, cfg, persona, chatKey, triggerEntries) {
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
  return { slangContext, incidentContext, styleDistillContext, heartflowContext };
}

export function assembleInput({
  agent, session, chatKey, kind, chatId, selfNickname, persona, identityPilot,
  mediaSources, paced, signal, triggerEntries, mmInitial, openAiTools, cfg, prompt
}) {
  const { systemPrompt, priorProviderMessages, lifecycleContinuation, promptPrefixHash } = prompt;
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
  return { ctx, messages, currentUserMessage, transcriptStart };
}
