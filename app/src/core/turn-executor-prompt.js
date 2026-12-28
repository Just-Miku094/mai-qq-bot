import {
  crypto, memeDensityPrompt, buildUserPrompt, memesForPrompt, vendorOfConfig,
  getActiveSocialTopology, toOpenAiTools, burstMeta, safeSlice
} from './turn-executor-deps.js';

export function preparePrompt({
  agent, session, cfg, persona, revision, chatKey, kind, chatId, chatName, selfNickname,
  triggerEntries, personaStateLine, livingRecall, conversationCfg, thread,
  stickerEntries, proactive, manual, paced, seq, contextLimit, tierInfo, wakeNote,
  recent, context, capabilities
}) {
  const { selfLastMessageAt, lastMessageAt, recentCount } = recent;
  const {
    baseSystemPrompt, builtinToolDefs, pluginToolDefs, mcpToolDefs, lifeFeedUsable, voiceHint
  } = capabilities;
  const { slangContext, incidentContext, styleDistillContext, heartflowContext } = context;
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
  return {
    rawInitialText, systemPrompt, promptPrefixHash, priorProviderMessages, lifecycleContinuation, staleTranscript
  };
}
