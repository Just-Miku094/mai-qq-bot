// 运行中未读消息感知与吸收：避免工具多轮耗时期间聊天已翻篇却仍发出过时回复。
import { isAmbientPoke, pokeText } from '../core/poke.js';
import { turnRecall } from './supplemental-recall.js';
import { isDeepStrictEqual } from 'node:util';
import { buildMultimodalInitialContent } from './gemini-media-inline.js';
import { isBlockedSender } from '../core/blocklist.js';
import { fitUnreadBatch } from '../core/unread-batch.js';
import { imageBurstGraceDelayFor } from '../core/message-burst.js';
import { isSelfSender, sanitizeUserText, safeSlice } from '../core/util.js';

export const DEFAULT_MAX_MIDRUN_INTERJECTIONS = 2;

export function resolveDirectDelayWithImageGrace(chatKey, cfg, unread, directDelay, fallbackIncoming = null) {
  const list = Array.isArray(unread) && unread.length ? unread : (fallbackIncoming ? [fallbackIncoming] : []);
  const graceDelay = imageBurstGraceDelayFor(chatKey, cfg, list);
  return graceDelay ?? directDelay;
}

// 只处理当前租约创建后到达的消息。积压、重试和延迟富化的旧输入仍由正常唤醒选择。
function eligible(m, { chatKey, selfId }) {
  return m && !m.self && !isAmbientPoke(m, selfId) && m.eventKind !== 'recalled' && !isSelfSender(m.senderId, selfId)
    && !isBlockedSender(chatKey, m.senderId);
}

function candidates(deps, retireEchoes = false) {
  const { store, chatKey, leaseId, proactive, nextIncomingId = 0, limit = 20, maxChars = 16000 } = deps;
  if (proactive || !leaseId || !chatKey || !store?.peekUnread) return [];
  const pending = store.peekUnread(chatKey, limit, nextIncomingId) || [];
  // 兼容协议层误标为入站的本机回声。只归档本轮新回声，不把它当用户输入。
  if (retireEchoes && deps.selfId && nextIncomingId > 0) {
    const echoes = pending.filter(m => isSelfSender(m?.senderId, deps.selfId)).map(m => m.id);
    if (echoes.length) store.markRead(chatKey, echoes);
  }
  // 只取一段连续可领的消息。不能先过滤再按条数从队首领取。
  const entries = [];
  for (const m of pending) {
    if (eligible(m, deps)) entries.push(m);
    else if (entries.length) break;
  }
  return fitUnreadBatch(entries, maxChars);
}

export function shouldInterjectBeforeSend(deps = {}) {
  const { interjectionsUsed = 0, maxInterjections = DEFAULT_MAX_MIDRUN_INTERJECTIONS } = deps;
  if (interjectionsUsed >= maxInterjections) return { interject: false };
  const count = candidates(deps).length;
  return count ? { interject: true, count } : { interject: false };
}

export function appendTriggerEntriesMeta(ctx, triggerEntries, absorbed) {
  if (!Array.isArray(absorbed) || !absorbed.length) return;
  if (Array.isArray(triggerEntries)) triggerEntries.push(...absorbed);
  if (Array.isArray(ctx?.triggerEntries) && ctx.triggerEntries !== triggerEntries) {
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

// 准备媒体时不改变消息状态。在真实模型轮返回后才复核并领取快照。
async function prepareInbox(deps, absorbed) {
  const { store, chatKey, onebot = null, stickers = null, cfg = {}, canSeeImages = false,
    asrEnabled = false, transcribeFn = null, signal = null } = deps;
  signal?.throwIfAborted();
  const lines = absorbed.map((m) => {
    const idTag = m.mid != null ? `#${m.mid}` : `#${m.id ?? '?'}`;
    const sender = sanitizeUserText(String(m.senderName || m.senderId || '群友'));
    const text = m.eventKind === 'poke' ? pokeText(m, deps.selfId) : sanitizeUserText(String(m.text || ''));
    return `- [${idTag}] ${sender} (${m.senderId || ''}): ${text}`;
  });
  let baseText = `[系统：在你刚才思考/查工具期间，聊天里又新来了 ${absorbed.length} 条未读消息，请先结合最新消息再决定回复内容（若对方补充了问题/已纠偏或话题已翻篇，优先回应最新消息）]\n${lines.join('\n')}`;
  if (deps.briefHintFor) {
    const updated = deps.briefHintFor([...(deps.triggerEntries || []), ...absorbed]);
    if (updated) baseText += '\n' + updated;
    else if (deps.briefHintFor()) baseText += '\n先前的短答要求只针对当时那个人的问题，改口时按现在的意思回应。';
  }
  // 补图会回写附件，若直接修改原行会让自己的快照失效。先暂存，成功领取后再回写。
  const mediaUpdates = [];
  const references = new Map();
  const mediaStore = {
    db: store.db,
    deliverySource: store.deliverySource?.bind(store),
    findByMid(key, mid) {
      const row = store.findByMid?.(key, mid);
      if (row && !references.has(row.id)) references.set(row.id, row);
      return row;
    },
    updateByMid(key, mid, patch) {
      if (key === chatKey && patch?.appendMedia) mediaUpdates.push({ mid, appendMedia: patch.appendMedia, refreshVisuals: patch.refreshVisuals });
    }
  };
  const mm = await buildMultimodalInitialContent({
    baseText,
    triggerEntries: absorbed,
    chatKey,
    store: mediaStore,
    onebot,
    stickers,
    cfg,
    canSeeImages,
    asrEnabled,
    transcribeFn,
    signal
  }).catch(error => {
    if (error?.code === 'DELIVERY_CANCELLED') return null;
    throw error;
  });
  if (!mm) return null;
  signal?.throwIfAborted();
  return {
    absorbed, references, mediaUpdates,
    attachedMids: mm.attachedMids, attachedCount: mm.attachedCount, videoCount: mm.videoCount,
    userMessage: { role: 'user', content: mm.content },
    mediaMeta: { attachedCount: mm.attachedCount, videoCount: mm.videoCount, audioTranscribed: mm.audioTranscribed },
    summaryText: baseText
  };
}

function currentSources(deps, { absorbed, references }) {
  deps.signal?.throwIfAborted();
  if (!absorbed.length || !absorbed.every(m => eligible(m, deps))) return false;
  for (const row of references.values()) {
    if (!row.self && isBlockedSender(deps.chatKey, row.senderId)) return false;
    if (!isDeepStrictEqual(row, deps.store.findByMid(deps.chatKey, row.mid))) return false;
  }
  return true;
}

function claimSnapshot(deps, prepared) {
  if (!currentSources(deps, prepared)) return false;
  const { absorbed: entries, mediaUpdates } = prepared;
  const claimed = deps.store.absorbPendingIntoLease(deps.chatKey, deps.leaseId, {
    limit: entries.length, maxChars: deps.maxChars ?? 16000, fromId: entries[0].id,
    expectedMessages: entries
  });
  if (claimed.length !== entries.length) return false;
  for (const { mid, appendMedia, refreshVisuals } of mediaUpdates) {
    try { deps.store.updateByMid?.(deps.chatKey, mid, { appendMedia, refreshVisuals }); }
    catch { /* 媒体缓存写回失败不影响消息处理 */ }
  }
  return true;
}

export async function absorbMidRunInbox(deps = {}) {
  const entries = candidates(deps);
  if (entries.length) {
    const prepared = await prepareInbox(deps, entries);
    if (prepared && claimSnapshot(deps, prepared)) {
      const { absorbed, userMessage, mediaMeta, summaryText } = prepared;
      return { absorbed, userMessage, mediaMeta, summaryText };
    }
  }
  return { absorbed: [], userMessage: null, mediaMeta: null, summaryText: '' };
}

const deliveryTools = new Set([
  'send_message', 'send_voice', 'send_qq_voice', 'send_sticker', 'send_face', 'send_poke',
  'send_memory_image', 'send_group_file', 'send_private_file', 'send_media_snapshot',
  'react_to_message', 'share_bilibili', 'generate_image', 'like_album_photo',
  'comment_album_photo', 'upload_to_group_album'
]);

function staleReply() {
  return {
    content: '发送暂缓：聊天里有新消息，本批回复已暂停。请先阅读最新消息再决定如何回复，或直接 finish。',
    isError: true, reportIncident: false, midRunStaleBlocked: true
  };
}

export function createMidRunGuard(deps) {
  const { session, ctx, triggerEntries } = deps;
  const max = String(deps.cfg?.api?.apiFormat || '').toLowerCase() === 'acp' ? 1 : DEFAULT_MAX_MIDRUN_INTERJECTIONS;
  const recall = turnRecall(deps);
  let initialPhoto = null;
  let stale = false;
  let pending = null;
  let withdrawn = false;
  session.midRunInterjections = 0;
  const incoming = () => candidates(deps, true);
  const hasNewInput = () => incoming().length > 0;
  const delivered = () => session.sent?.length > 0 || session.visibleReply === true;
  function interrupt(log) {
    stale = true;
    session.midRunInterjections += 1;
    log?.info?.('[midrun] 有新消息，暂缓本批回复');
    return staleReply();
  }
  return {
    async prepareInitialPhoto(userMessage, mm) {
      if (!mm?.attachedCount) return;
      initialPhoto = { absorbed: triggerEntries, userMessage, attachedCount: mm.attachedCount,
        attachedMids: mm.attachedMids, videoCount: mm.videoCount };
      await recall.prepare(initialPhoto, true);
    },
    fromImageQuery: recall.fromImageQuery,
    resetBatch(sharedDrain = false) {
      // 同一次生成拆成多段返回时，缓存的后半段也基于旧输入。
      stale = sharedDrain && (stale || Boolean(pending));
    },
    beforeTool(name, blocked, log) {
      if (blocked) return null;
      if (name === 'finish' && stale) return staleReply();
      if (!deliveryTools.has(name)) return null;
      if (stale) return staleReply();
      if (session.midRunInterjections >= max || !hasNewInput()) return null;
      return interrupt(log);
    },
    beforeDelivery() {
      if (stale) return false;
      if (session.midRunInterjections >= max || deps.proactive) return true;
      // 已排队的回复只因原发言人的新补充暂停，群里其他人的闲聊不打断。
      const sender = triggerEntries?.at(-1)?.senderId;
      if (!sender || !incoming().some(m => String(m.senderId) === String(sender))) return true;
      interrupt();
      return false;
    },
    interrupted() {
      return stale;
    },
    async flushBatch(finish, messages) {
      if (finish || pending || delivered()) return;
      const entries = incoming();
      if (!entries.length) return;
      pending = await prepareInbox(deps, entries);
      if (!pending) { withdrawn = true; return; }
      if (currentSources(deps, pending)) await recall.prepare(pending);
      messages.push(pending.userMessage);
    },
    readyForRequest() {
      if (withdrawn) return false;
      if (!pending) return true;
      if (!currentSources(deps, pending)) return false;
      const entries = pending.absorbed;
      const fresh = deps.store.peekUnread(deps.chatKey, entries.length, entries[0].id);
      return isDeepStrictEqual(fitUnreadBatch(fresh, deps.maxChars ?? 16000), entries);
    },
    commitPending(sharedDrain = false) {
      if (sharedDrain) return true;
      if (initialPhoto) { recall.commit(initialPhoto); initialPhoto = null; }
      if (!pending) return true;
      if (!claimSnapshot(deps, pending)) return false;
      appendTriggerEntriesMeta(ctx, triggerEntries, pending.absorbed);
      recall.commit(pending);
      pending = null;
      return true;
    },
    discardPending(messages) {
      if (withdrawn) return true;
      if (!pending) return false;
      const index = messages.lastIndexOf(pending.userMessage);
      if (index >= 0) messages.splice(index);
      pending = null;
      return true;
    },
    // 已经产生外发时，后到的输入单独调度，避免卷入原有外发的核对流程。
    deferAfterDelivery() { return stale && delivered(); },
    hasNewInput
  };
}
