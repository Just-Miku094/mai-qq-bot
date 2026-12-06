// 运行中未读消息感知与吸收：避免工具多轮耗时期间聊天已翻篇却仍发出过时回复。
import { buildMultimodalInitialContent } from './gemini-media-inline.js';
import { imageBurstGraceDelayFor } from '../core/message-burst.js';
import { sanitizeUserText, safeSlice } from '../core/util.js';

export const DEFAULT_MAX_MIDRUN_INTERJECTIONS = 2;

export function resolveDirectDelayWithImageGrace(chatKey, cfg, unread, directDelay, fallbackIncoming = null) {
  const list = Array.isArray(unread) && unread.length ? unread : (fallbackIncoming ? [fallbackIncoming] : []);
  const graceDelay = imageBurstGraceDelayFor(chatKey, cfg, list);
  return graceDelay ?? directDelay;
}

export function shouldInterjectBeforeSend({
  store,
  chatKey,
  leaseId,
  interjectionsUsed = 0,
  maxInterjections = DEFAULT_MAX_MIDRUN_INTERJECTIONS,
  selfId = ''
} = {}) {
  if (!store?.peekUnread || !chatKey || !leaseId) return { interject: false };
  if (interjectionsUsed >= maxInterjections) return { interject: false };
  const pending = store.peekUnread(chatKey, 20) || [];
  const incoming = pending.filter((m) => m && !m.self && (!selfId || String(m.senderId || '') !== String(selfId)));
  return incoming.length > 0 ? { interject: true, count: incoming.length } : { interject: false };
}

export function appendTriggerEntriesMeta(ctx, triggerEntries, absorbed) {
  if (!Array.isArray(absorbed) || !absorbed.length) return;
  if (Array.isArray(triggerEntries)) triggerEntries.push(...absorbed);
  if (Array.isArray(ctx?.triggerEntries)) {
    for (const m of absorbed) {
      ctx.triggerEntries.push({
        senderId: m?.senderId || '',
        senderName: m?.senderName || '',
        self: Boolean(m?.self),
        mentionsSelf: m?.mentionsSelf === true,
        replySenderId: String(m?.reply?.senderId || ''),
        eventKind: String(m?.eventKind || ''),
        targetUserId: String(m?.targetUserId || ''),
        text: safeSlice(String(m?.text || ''), 300)
      });
    }
  }
}

export async function absorbMidRunInbox({
  store,
  chatKey,
  leaseId,
  onebot = null,
  stickers = null,
  cfg = {},
  canSeeImages = false,
  asrEnabled = false,
  transcribeFn = null,
  signal = null,
  limit = 20,
  maxChars = 16000
} = {}) {
  const absorbed = store?.absorbPendingIntoLease?.(chatKey, leaseId, { limit, maxChars }) || [];
  if (!absorbed.length) {
    return { absorbed: [], userMessage: null, mediaMeta: null, summaryText: '' };
  }
  const lines = absorbed.map((m) => {
    const idTag = m.mid != null ? `#${m.mid}` : `#${m.id ?? '?'}`;
    const sender = sanitizeUserText(String(m.senderName || m.senderId || '群友'));
    const text = sanitizeUserText(String(m.text || ''));
    return `- [${idTag}] ${sender} (${m.senderId || ''}): ${text}`;
  });
  const baseText = `[系统：在你刚才思考/查工具期间，聊天里又新来了 ${absorbed.length} 条未读消息，请先结合最新消息再决定回复内容（若对方补充了问题/已纠偏或话题已翻篇，优先回应最新消息）]\n${lines.join('\n')}`;
  const mm = await buildMultimodalInitialContent({
    baseText,
    triggerEntries: absorbed,
    chatKey,
    store,
    onebot,
    stickers,
    cfg,
    canSeeImages,
    asrEnabled,
    transcribeFn,
    signal
  });
  return {
    absorbed,
    userMessage: { role: 'user', content: mm.content },
    mediaMeta: { attachedCount: mm.attachedCount, videoCount: mm.videoCount, audioTranscribed: mm.audioTranscribed },
    summaryText: baseText
  };
}

export async function maybeInterjectBeforeSend({
  store, chatKey, leaseId, proactive, interjectionsUsed, selfId,
  onebot, stickers, cfg, canSeeImages, asrEnabled, transcribeFn, signal,
  ctx, triggerEntries
}) {
  if (proactive || !leaseId) return null;
  const maxInterjections = String(cfg?.api?.apiFormat || '').toLowerCase() === 'acp' ? 1 : DEFAULT_MAX_MIDRUN_INTERJECTIONS;
  const check = shouldInterjectBeforeSend({ store, chatKey, leaseId, interjectionsUsed, maxInterjections, selfId });
  if (!check.interject) return null;
  const res = await absorbMidRunInbox({
    store, chatKey, leaseId, onebot, stickers, cfg, canSeeImages, asrEnabled, transcribeFn, signal
  });
  if (!res.userMessage) return null;
  appendTriggerEntriesMeta(ctx, triggerEntries, res.absorbed);
  return {
    absorbedCount: res.absorbed.length,
    userMessage: res.userMessage,
    blockedResult: {
      content: '发送暂缓：你刚才思考期间聊天里新到了未读消息（已附在下方最新 user 消息中）。请先阅读新消息再决定是否需要调整回复内容，或直接 finish。',
      isError: true,
      reportIncident: false,
      midRunStaleBlocked: true
    }
  };
}

export async function maybeAbsorbPostToolBatch({
  finish, store, chatKey, leaseId, proactive, alreadyAbsorbed,
  onebot, stickers, cfg, canSeeImages, asrEnabled, transcribeFn, signal,
  ctx, triggerEntries
}) {
  if (finish || proactive || !leaseId || alreadyAbsorbed) return null;
  if (!(store?.unreadCount?.(chatKey) > 0)) return null;
  const res = await absorbMidRunInbox({
    store, chatKey, leaseId, onebot, stickers, cfg, canSeeImages, asrEnabled, transcribeFn, signal
  });
  if (!res.userMessage) return null;
  appendTriggerEntriesMeta(ctx, triggerEntries, res.absorbed);
  return { absorbedCount: res.absorbed.length, userMessage: res.userMessage };
}
export function createMidRunGuard(deps) {
  let interjections = 0;
  let pendingUserMsgs = [];
  deps.session.midRunInterjections = 0;
  return {
    resetBatch() { pendingUserMsgs = []; },
    async beforeTool(name, blocked, log) {
      if (blocked || name !== 'send_message') return null;
      const inter = await maybeInterjectBeforeSend({ ...deps, interjectionsUsed: interjections });
      if (!inter) return null;
      interjections += 1;
      deps.session.midRunInterjections = interjections;
      pendingUserMsgs.push(inter.userMessage);
      log?.info?.(`[midrun] ${deps.chatKey} send_message 前拦下过期发送并吸收 ${inter.absorbedCount} 条新未读`);
      return inter.blockedResult;
    },
    async flushBatch(finish, messages, log) {
      const post = await maybeAbsorbPostToolBatch({ ...deps, finish, alreadyAbsorbed: pendingUserMsgs.length > 0 });
      if (post) {
        pendingUserMsgs.push(post.userMessage);
        log?.info?.(`[midrun] ${deps.chatKey} 工具间隙同步吸收 ${post.absorbedCount} 条新未读`);
      }
      if (pendingUserMsgs.length) messages.push(...pendingUserMsgs);
    }
  };
}
