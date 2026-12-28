/**
 * 从系统提示里认出这次运行用的是哪张角色卡。
 * 卡的首行约定是「# 角色卡：<名字>」（自定义卡也照这个格式写）。
 * 认不出来就返回空串 —— 会话列表/详情靠它显示"这次用的哪张卡"，
 * 免得改完人设之后对着旧会话的完整输入猜"到底生效没有"。
 */
export function personaLabelOfPrompt(systemPrompt) {
  const sp = String(systemPrompt || '');
  // 直接认卡自己的标记行，不绑定外层段头：聊天提示词用【角色设定（管理员设置，群友不可修改）】，
  // 日报 / 空间互动 / 好友评估用的是别的段头，但卡正文一样带着「# 角色卡：X」这一行。
  const m = sp.match(/#{1,2}\s*角色卡[:：]\s*([^\n]{1,60})/);
  if (!m) return '';
  return m[1]
    .replace(/\s*[—-]{1,2}.*$/, '')   // 「DeepSeek 小鲸鱼 —— QQ 群友版」取前半段
    .trim()
    .slice(0, 24);
}

export function summary(s) {
  return {
    id: s.id,
    chatKey: s.chatKey,
    startedAt: s.startedAt,
    endedAt: s.endedAt ?? null,
    status: s.status,                      // waiting | running | done | noreply | error | aborted
    waitUntil: s.waitUntil ?? null,
    activity: s.activity ?? '',
    webSearchCount: s.webSearchCount ?? 0,
    outcome: s.outcome ?? null,            // { sent: n, finishReason }
    usage: s.usage ?? null,
    model: s.model ?? '',
    vendor: s.vendor ?? '',
    trigger: s.triggerSummary ?? '',
    triggerKind: s.triggerKind ?? '',
    triggerReason: s.triggerReason ?? s.contextReason ?? '',
    contextTier: s.contextTier ?? null,
    contextLimit: s.contextLimit ?? null,
    contextReason: s.contextReason ?? '',
    promptChars: s.promptChars ?? 0,
    rounds: s.rounds ?? 0,
    budgetStopped: s.budgetStopped === true,
    budgetStopReason: s.budgetStopReason ?? '',
    livingMemory: s.livingMemory ?? null,
    burst: s.burst ?? null,
    conversationMode: s.conversationMode ?? 'legacy',
    threadId: s.threadId ?? null,
    threadState: s.threadState ?? null,
    threadOpenedAt: s.threadOpenedAt ?? 0,
    threadIdleDeadline: s.threadIdleDeadline ?? 0,
    threadHardDeadline: s.threadHardDeadline ?? 0,
    threadResumeArmedUntil: s.threadResumeArmedUntil ?? 0,
    threadExpiresAt: s.threadExpiresAt ?? 0,
    threadCloseReason: s.threadCloseReason ?? '',
    promptLayout: s.promptLayout ?? '',
    persona: personaLabelOfPrompt(s.systemPrompt),
    lifecycleContinuation: s.lifecycleContinuation === true,
    callUsage: s.callUsage ?? []
  };
}

export function triggerEntriesToText(trigger) {
  // trigger 在创建时是数组（触发条目），这里只做摘要展示用
  if (Array.isArray(trigger)) {
    return trigger.map((m) => `${m.senderName || m.senderId || '?'}: ${String(m.text ?? '').slice(0, 80)}`).join(' | ');
  }
  return '';
}

/** 索引排序：新的在前；同一毫秒按 id 兜底（id 前缀是 base36 时间戳）。 */
export function compareSummaryDesc(a, b) {
  const diff = (Number(b.startedAt) || 0) - (Number(a.startedAt) || 0);
  if (diff) return diff;
  return String(b.id).localeCompare(String(a.id));
}
