import { selectVideoTools } from '../video/turn.js';
import {
  traceExpression, knowledgeEnabled, buildSystemPrompt, ttsConfigured, visionEnabled,
  voiceTurnPlan, checkVoiceQuota, buildToolDefs, platformToolAllowed, toOpenAiTools, asrAvailable,
  friendProposalEnabled, identityPilotEnabled, imageGenAvailable, promptFriendProposalEnabled,
  idList
} from './turn-executor-deps.js';

export function selectTurnTools({
  agent, cfg, persona, chatKey, chatId, kind, selfNickname, triggerEntries,
  recentEntries, proactive, wakeNote, manual, paced, stickerEnabled
}) {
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
  const { textPreferred, coolingDown, discussion, limited, writing, balance, textOnly, preferred, hint: plannedHint } = voiceTurnPlan(voiceContext);
  // 首选语音时只推荐当前 TTS 声线。按群覆盖优先于全局，不能顺带开放平台角色。
  const ownVoiceOnly = preferred && !textOnly && kind === 'group';
  const groupId = chatKey.slice(6);
  const platform = ownVoiceOnly ? {
    ...cfg.platform, perGroup: { [groupId]: { ...cfg.platform?.perGroup?.[groupId], qqVoice: false } }
  } : cfg.platform;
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
    if (!platformToolAllowed(d.name, platform, chatKey)) return false;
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
  const video = canSeeImages && selectVideoTools(toolDefs, cfg, {
    kind, triggerEntries, proactive, manual, paced, selfId: voiceContext.selfId, selfNickname
  });
  const tts = toolDefs.some((tool) => tool.name === 'send_voice');
  const voiceHint = !tts && plannedHint.includes('send_voice') ? '' : plannedHint;
  traceExpression({
    textPreferred, coolingDown, discussion, limited, writing, balance: balance && textOnly, tts, hint: voiceHint.includes('send_voice'),
    nativeVoice: toolDefs.some((tool) => tool.name === 'send_qq_voice'),
    stickers: toolDefs.some((tool) => tool.name === 'send_sticker')
  });
  // 插件工具：**不放进 buildToolDefs()**（那份是内置工具表，另有"每个工具都要有调度分类"
  // 的契约，见 test/experimental-tool-scheduler.test.mjs），而是每轮现取现追加。
  // 授权由注册表自己收口（总开关 / enabledIds / 进程状态 / manifest 声明，默认拒）——
  // 内置工具的默认是"放行"（platformToolAllowed 对未登记工具返回 true），插件绝不能沿用那个默认。
  const pluginToolDefs = video ? [] : agent.getPlugins?.()?.toolDefsFor?.() ?? [];
  const mcpToolDefs = video ? [] : agent.getMcp?.()?.toolDefsFor?.() ?? [];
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
    platform,
    textOnly: textOnly || video, chatKey
  });
  return {
    toolDefs, builtinToolDefs, pluginToolDefs, mcpToolDefs, openAiTools, baseSystemPrompt,
    lifeFeedUsable, canSeeImages, asrEnabled, identityPilot, voiceHint
  };
}
