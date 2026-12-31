import { withMediaConversation } from '../core/media-budget.js';
import { createHash } from 'node:crypto';
import { EffectLedger } from '../core/effects.js';
import { createReconnect, catchUpMissedMessages } from './reconnect.js';
import { DATA_DIR, adminOwnerUin, getConfig } from '../core/config.js';
import {
  historyAllowsSourceTime, historyExcludesOneBotEvent, oneBotEventTimeMs
} from '../core/history-exclusions.js';
import { matchesBlacklistKeyword } from '../core/keyword-rules.js';
import { createTimeBudget } from '../core/time-budget.js';
import { isTimeActive } from '../core/time-gate.js';
import { pokeDirection, pokeId } from '../core/poke.js';
import { isIsolatedSystemSelfNotice, isSelfSender, safeSlice, sanitizeUserText } from '../core/util.js';
import {
  formatAmbiguousFriendPendingReply, parseNaturalFriendDecisionCommand
} from '../identity/friend-request-ux.js';
import { syncExternalSelfEcho } from '../maibot/external-self-sync.js';
import { faceNameOf } from '../onebot/face-catalog.js';
import { forwardResIdFromSegment, readForwardMessages, readForwardNodesById } from '../onebot/forward-reader.js';
import { expandForwardNodes, extractMediaFromSegments, segmentsToText } from '../onebot/onebot.js';
import { allowed } from './http-auth.js';
import { createNoticeDedup, emojiNoticeKey, pokeNoticeKey } from './notice-dedup.js';
import { handleRecallNotice } from './recall-sync.js';

function createIngress({
  onebot, log, store, emit, adminServices, groupGame, getIdentityPilot, getSlangPilot, pluginRegistry, stickers,
  livingMemory, orchestrator, heartFlow, sendIdentityAdminText, sender, catchUpDelayMs
}) {
  // ── 入站事件处理 ──
  let atNameCache = new Map(); // groupId:userId -> name
  async function resolveAtName(groupId, userId, signal = ingestAbort.signal) {
    const key = `${groupId}:${userId}`;
    if (atNameCache.has(key)) return atNameCache.get(key);
    try {
      signal.throwIfAborted();
      const info = await onebot.getGroupMemberInfo(groupId, userId, signal);
      signal.throwIfAborted();
      const name = info?.card || info?.nickname || null;
      if (name) {
        atNameCache.set(key, String(name));
        if (atNameCache.size > 500) atNameCache.clear(); // 简单防膨胀
        return String(name);
      }
    } catch { /* ignore */ }
    return null;
  }

  async function resolveReply(chatKey, messageId, signal) {
    try {
      signal?.throwIfAborted();
      const msg = await onebot.getMsg(messageId, signal);
      signal?.throwIfAborted();
      if (!historyAllowsSourceTime(DATA_DIR, msg?.time)) return null;
      // OneBot 的 message_id 是全局的：引用的可能是别的群/私聊消息。入站富化只能把
      // 当前会话里的引用原文带进历史，否则跨会话内容会被复制到本群并送进模型。
      const [kind, chatId] = String(chatKey).split(':');
      if (kind === 'group') {
        if (msg?.group_id == null || String(msg.group_id) !== String(chatId)) return null;
      } else if (kind === 'private') {
        // 私聊里不能接受群消息（适配器可能不带 message_type，但带 group_id）。
        if (msg?.group_id != null || msg?.message_type === 'group') return null;
        if (msg?.message_type && String(msg.message_type) !== 'private') return null;
        if (msg?.user_id != null && String(msg.user_id) !== String(chatId)) return null;
      }
      const senderName = msg?.sender?.card || msg?.sender?.nickname || '';
      const senderId = String(msg?.sender?.user_id ?? msg?.user_id ?? '');
      let text = '';
      if (Array.isArray(msg?.message)) {
        // 引用富化与正文同口径（Issue #99）：[图片] 才能命中提示词的看图触发词；includeReply:false 防递归。
        text = await segmentsToText(msg.message, { includeReply: false, selfId: String(onebot.selfId || '') });
      } else if (typeof msg?.message === 'string') {
        text = msg.message;
      }
      return {
        messageId: String(messageId),
        sender: String(senderName),
        senderId,
        // 引用的是不是自己的消息：引用块里要标"我"（与历史行口径一致），
        // 否则模型会把机器人自己的名片名当成别人（Issue #16：引用了自己的一条，答成"你发的啊"）。
        self: isSelfSender(senderId, onebot.selfId),
        text: safeSlice(String(text), 120)
      };
    } catch {
      return null;
    }
  }

  // 只在停服时短暂取消本次同步归档的锁等待。不能跨 await 或覆盖其他调用的超时。
  // 持续占锁时保留落库的 release_state，原有启动/过期清扫会按 acked 收尾。
  function archiveWrite(write) {
    if (!ingestStopping) return write();
    const db = store.db;
    const timeout = db.prepare('PRAGMA busy_timeout').get().timeout;
    if (!Number.isSafeInteger(timeout) || timeout <= 0) return write();
    db.exec('PRAGMA busy_timeout=0');
    try { return write(); }
    finally { db.exec(`PRAGMA busy_timeout=${timeout}`); }
  }

  // 刷新失败不能使已入库的占位失去收尾任务，或让业务分发被兜底路径重放。
  function notifyStored(chatKey) {
    try { emit('chat-update', chatKey); }
    catch { log('[ingest] 聊天视图更新失败'); }
  }

  // 入站富化任务：串行执行同会话的富化（保持引用/转发的处理顺序），但不阻塞事件入口。
  const deferredIngestChains = new Map();
  const deferredIngestTasks = new Set();
  let ingestAbort = new AbortController();
  let ingestStopping = false;

  function enqueueDeferredIngest(chatKey, job) {
    const previous = deferredIngestChains.get(chatKey) || Promise.resolve();
    const task = previous.then(() => job.run()).catch(async () => {
      log('[ingest] 延迟富化失败');
      try {
        await job.fallback();
      } catch {
        log('[ingest] 延迟富化兜底失败');
      }
    });
    deferredIngestChains.set(chatKey, task);
    deferredIngestTasks.add(task);
    const cleanup = () => {
      deferredIngestTasks.delete(task);
      if (deferredIngestChains.get(chatKey) === task) deferredIngestChains.delete(chatKey);
    };
    task.then(cleanup, cleanup);
  }

  async function resolveReplyWithLocal(chatKey, mid, budget, cfgNow, signal) {
    if (budget.expired) return null;
    const remote = await budget.run(resolveReply(chatKey, mid, signal), null);
    if (signal.aborted) return null;
    if (remote) return remote;
    const local = store.findByMid(chatKey, mid);
    if (!local) return null;
    return {
      messageId: String(mid),
      sender: local.self ? (onebot.selfNickname || cfgNow.persona?.botName || '我') : local.senderName,
      senderId: local.self ? String(onebot.selfId || '') : String(local.senderId || ''),
      self: Boolean(local.self),
      text: safeSlice(String(local.text || ''), 120)
    };
  }

  /**
   * 富化一条入站消息：解析引用、@昵称、合并转发。
   * 所有网络操作都走同一个 budget；到点返回 null/占位符，调用方照常落库与唤醒。
   * 黑名单不在里面做：调用方拿到最终正文后再判，避免把未展开的内容喂给模型。
   */
  async function enrichIncomingMessage({
    chatKey, kind, id, segments, replySegment, looksForward, autoExpand, forwardResId, event, media, budget, cfgNow, signal = ingestAbort.signal
  }) {
    const replyCache = new Map();
    const getReply = (mid) => {
      const key = String(mid);
      if (!replyCache.has(key)) {
        replyCache.set(key, resolveReplyWithLocal(chatKey, key, budget, cfgNow, signal));
      }
      return replyCache.get(key);
    };
    let text = await segmentsToText(segments, {
      selfId: String(onebot.selfId || ''),
      resolveReply: getReply,
      resolveAtName: (qq) => (kind === 'group' && !budget.expired ? budget.run(resolveAtName(id, qq, signal), null) : null)
    });
    let reply = replySegment ? await getReply(replySegment.data.id) : null;
    let nextMedia = media;
    if (segments && looksForward && event.message_id != null && autoExpand) {
      const isCard = !text.includes('[合并转发') && !text.includes('[转发消息');
      if (budget.expired) {
        log(`[ingest] 合并转发富化预算用尽，保留占位符`);
      } else {
        const work = (async () => {
          try {
            const reader = { call(action, params) {
              signal.throwIfAborted();
              if (budget.expired) throw new Error('读取已超时');
              return onebot.call(action, params, Math.max(1, budget.remaining), signal);
            } };
            const nodes = await readForwardMessages(reader, event.message_id, segments);
            const ex = await expandForwardNodes(nodes, {
              filterNode: (node) => historyAllowsSourceTime(DATA_DIR, node?.time),
              fetchNested: (rid) => readForwardNodesById(reader, rid)
            });
            return { nodes, ex };
          } catch (error) {
            return { error };
          }
        })();
        const result = await budget.run(work, { timeout: true });
        if (result?.ex?.text) {
          text = result.ex.text;
          if (result.ex.media?.length) nextMedia = [...media, ...result.ex.media];
          // 诊断（每张卡片一行，低噪音）：卡片能不能读，靠这行下结论
          if (isCard) log(`[ingest] 聊天记录卡片：resid ${forwardResId ? '有' : '无'}，取回 ${result.nodes?.length ?? 0} 条`);
        } else if (result?.error) {
          if (isCard) log(`[ingest] 聊天记录卡片展开失败（resid ${forwardResId ? '有' : '无'}）`);
          else log(`[ingest] 展开合并转发失败（保留占位符）`);
        } else {
          log(`[ingest] 合并转发展开超时（保留占位符，可用 read_forward 重试）`);
        }
      }
    }
    return { text: text || '', reply, media: nextMedia };
  }

  /**
   * 消息落库后的统一收尾。非延迟路径直接调用；延迟路径在富化完成、状态放行前调用。
   * finalize 只在延迟路径传入：命令拦截时也放行（保持原有"不叫醒模型"语义）。
   */
  async function dispatchStoredIncoming(options) {
    const { chatKey, kind, id, stored, isSelf, recordOnly = false, backlog = false } = options;
    const finalize = options.finalize || null;
    const stopped = () => {
      if (ingestAbort.signal.aborted) {
        // 停服时仅放行原占位，不能遗留 deferred 或在这里唤醒新任务。
        finalize?.('wake');
        return true;
      }
      if (stored?.mid != null && store.deliverySource?.(chatKey, stored.mid, true)?.eventKind === 'recalled') return true;
      return options.round && !options.round.current();
    };
    if (stopped()) return;
    notifyStored(chatKey);
    if (recordOnly) return;
    const ackHandled = async () => {
      if (finalize) {
        await options.finalize('handled');
        return;
      }
      // 非延迟路径已经是 pending：命令被消费后必须 ack，否则恢复循环 5 秒内仍会叫醒模型
      // 让它看到"同意好友申请 fp_xxx"这类命令正文（deferred 路径由 finalize 负责）。
      try { store.markRead(chatKey, [stored.id]); } catch {
        log(`[ingest] 管理员命令消息标记已读失败`);
      }
    };
    if (!isSelf && kind === 'group' && ((getConfig().blocklist?.[id] || []).map(String).includes(String(stored.senderId)) || await adminServices.handleGroupMessage({ chatKey, kind, id, stored, backlog, onAccepted: ackHandled }))) { await ackHandled(); return; }
    // 群游戏私聊行动由引擎在入口接管：不回模型、不给插件观察者；解析不了才落回普通链路。
    if (!isSelf && kind === 'private' && groupGame?.consumePrivateAction
      && await groupGame.consumePrivateAction(chatKey, stored)) {
      await ackHandled();
      return;
    }
    if (stopped()) return;
    if (!isSelf) getIdentityPilot()?.observeMessage(chatKey, stored);
    if (!isSelf) getSlangPilot()?.observeMessage(chatKey, stored);
    // 插件只读观察：只给已去重、已过 sanitizeUserText 的正文与最小元信息，不给 media；
    // 插件改不了内容、也拦不住消息（没有回执通道）。不投自己发的消息，避免自问自答环。
    if (!isSelf) {
      pluginRegistry.observe({
        chatKey, group: kind === 'group',
        mid: stored.mid, ts: stored.ts,
        senderId: stored.senderId, senderName: stored.senderName,
        text: stored.text
      });
    }
    if (!isSelf) {
      Promise.resolve(withMediaConversation(chatKey, () => stickers.autoCollect?.(chatKey, stored))).catch(() =>
        log('[sticker] 自动收藏失败'));
    }
    if (
      !isSelf
      && (
        await handleFriendProposalAdminCommand(kind, id, stored.text)
        || await handleSlangPilotAdminCommand(kind, id, stored.text)
      )
    ) {
      await ackHandled();
      return;
    }
    // 被动采集放在命令/游戏私聊消费之后：管理员批准命令、狼人杀夜间行动这类
    // "就地消费、不叫醒模型"的消息不该进长期记忆（backlog 补课历史同样跳过）。
    if (stopped()) return;
    if (!isSelf && !backlog) livingMemory.captureIncoming?.({ chatKey, message: stored });
    if (finalize) {
      const released = await options.finalize('wake');
      if (released !== 'pending') return;   // 'acked' = 只存档，不触发 wake
    }
    if (stopped()) return;
    if (!isSelf) orchestrator.onIncoming(chatKey, stored);
    else if (!backlog && !recordOnly && stored?.eventKind !== 'game-secret') {
      syncExternalSelfEcho({ chatKey, kind, id, stored, segments: options.segments, selfId: onebot.selfId, getConfig, store, heartFlow });
    }
  }

  async function ingestMessage(kind, id, event, arrivedInactive = false, backlog = false, round = null) {
    // Catch-up calls this directly, bypassing handleOneBotEvent.
    if (historyExcludesOneBotEvent(DATA_DIR, event)) return;
    const cfgNow = getConfig();
    if (!allowed(kind, id, cfgNow)) return; // 白名单外的聊天完全不记录
    const chatKey = `${kind}:${id}`;

    const segments = Array.isArray(event.message) ? event.message : null;
    const senderId = String(event.sender?.user_id ?? event.user_id ?? '');
    const senderName = String(event.sender?.card || event.sender?.nickname || senderId || '');
    // 私聊回显的 user_id 可能是对端，且 sender 可缺省。不能把自己的回显
    // 当成管理员来信，在补全后的命令处理里再执行一次审批。
    const isSelf = (kind === 'private' && event.post_type === 'message_sent') || senderId === onebot.selfId;

    // 屏蔽名单：被屏蔽群员的消息直接丢弃 —— 不存档、不触发会话、不进提示词背景。
    // 放在最前面：连合并转发展开这种网络请求都不值得为它做。
    if (kind === 'group' && senderId && (cfgNow.blocklist?.[id] || []).map(String).includes(senderId)) return;
    const media = segments ? extractMediaFromSegments(segments) : [];
    const mentionsSelf = Boolean(segments?.some((segment) =>
      segment?.type === 'at'
      && String(segment?.data?.qq ?? '') === String(onebot.selfId || '')));

    const replySegment = segments?.find((segment) => segment?.type === 'reply' && segment?.data?.id != null) || null;
    let text;
    if (segments) {
      // 先用不解析引用/@昵称的正文落库：弱网下这一步不做任何网络请求（Issue #85）。
      // 引用块和 @ 的最终渲染由后台富化补上，超时就保留占位符。
      text = await segmentsToText(segments, { selfId: String(onebot.selfId || '') });
    } else {
      // 协议端以字符串 / CQ 码上报时（message_format=string）正文也要清洗：
      // 否则这种部署形态下群友文本可以原样伪造段标记
      text = sanitizeUserText(String(event.raw_message ?? event.message ?? '').trim());
    }
    if (isIsolatedSystemSelfNotice({ isSelf, postType: event.post_type, text })) return;
    if (!isSelf && matchesBlacklistKeyword(text, cfgNow.store?.blacklistKeywords)) {
      log(`[ingest] 命中消息关键词黑名单，已丢弃`);
      return;
    }

    // 合并转发：占位符 → 展开真实内容（模型要读懂、看懂转发的聊天记录）
    // 优先使用当前转发卡片的资源 id，兼容仅支持 message_id 的旧适配器。
    // 媒体里的 url 此时是新鲜的，一并收进 media（取图/金句都能用）。
    // 展开失败时占位符留在存档里，模型可用 read_forward 工具稍后重试。
    // 卡片（json 段里的 multimsg）也走同一条路：先从卡片里取资源 id，取不到就只剩摘要
    //（那是协议端给不给的问题，不是深度问题）。
    const forwardResId = Array.isArray(segments) ? segments.map(forwardResIdFromSegment).find(Boolean) : null;
    const looksForward = Boolean(forwardResId)
      || text.includes('[合并转发') || text.includes('[转发消息') || text.includes('[卡片聊天记录');
    // 「消息类型」页可以关掉自动展开（一条 20 条的记录展开后是几千字符，还要跟着进存档与
    // 后续每一轮的上下文）。**被 @ 的那条仍然展开** —— 用户点名要看的东西不该再多花一轮
    // 工具调用；关掉后正文留占位符，模型需要时自己调 read_forward。
    const autoExpand = cfgNow.messageTypes?.expandForward !== false || mentionsSelf;
    if (!isSelf && segments && looksForward && event.message_id != null && !autoExpand) {
      log('[ingest] 合并转发未自动展开（「消息类型」页关着）：占位符已存档，需要时模型可调 read_forward');
    }
    const hasAtName = Boolean(segments?.some((segment) =>
      segment?.type === 'at' && String(segment?.data?.qq ?? '') !== 'all'));
    const needsEnrichment = Boolean(
      segments
      && (replySegment || hasAtName || (looksForward && event.message_id != null && autoExpand))
    );
    const enrichTimeoutMs = Math.max(200, Math.min(15000,
      Number(cfgNow.messageTypes?.enrichTimeoutMs) || 5000));

    // 补拉在提交之前完成富化。旧代次不会留下 deferred 占位，也不会在新连接上补写。
    // 实时入站仍先落库再后台富化，不能让慢引用挡住同会话的后续实时消息。
    let initialReply = null;
    let preparedMedia = media;
    if ((isSelf || round) && needsEnrichment) {
      const signal = round?.signal || ingestAbort.signal;
      if (signal.aborted) return;
      const budget = createTimeBudget(enrichTimeoutMs, { signal });
      const enriched = await enrichIncomingMessage({
        chatKey, kind, id, segments, replySegment, looksForward, autoExpand, forwardResId,
        event, media, budget, cfgNow, signal
      });
      text = enriched.text || text;
      initialReply = enriched.reply;
      if (round && !isSelf && matchesBlacklistKeyword(text, getConfig().store?.blacklistKeywords)) return;
      preparedMedia = enriched.media;
    }

    // 富化期间实时撤回或管理员命令可能已先到。等同会话入口的消费结果确定后，
    // 在最后一次 await 之后重新检查回执和代次，等待超期则本轮放弃，不能抢先提交。
    if (round && round.current()) {
      const previous = ingress.get(chatKey);
      if (previous) {
        const budget = createTimeBudget(enrichTimeoutMs, { signal: round.signal });
        if (!await budget.run(previous.then(() => true), false)) {
          if (round.current()) round.fail();
          return;
        }
      }
      if (round.current() && (consumed(commandKey(chatKey, event)) || store.findByMid(chatKey, event.message_id))) {
        reconnect.duplicate();
        return;
      }
    }
    if (round && !round.current()) { round.stale(); return; }
    if (event.self_id != null && onebot.selfId && String(event.self_id) !== onebot.selfId) return;
    if (ingestAbort.signal.aborted || (!text && !preparedMedia.length)) return;
    if (round && (!allowed(kind, id, getConfig()) || !historyAllowsSourceTime(DATA_DIR, event.time))) return;
    const recordOnly = arrivedInactive || !isTimeActive(chatKey);
    const message = {
      mid: event.message_id,
      ts: oneBotEventTimeMs(event),
      senderId,
      senderName,
      // 表情包（QQ 标记为动画表情/表情的图）与普通图片分开标注，让模型和存档一眼能分辨
      text: text || (media.some((m) => m.kind === 'image' && (m.isSticker || /表情/.test(String(m.summary || ''))))
        ? '[动画表情]' : '[图片]'),
      reply: initialReply,
      media: preparedMedia,
      mentionsSelf,
      // 引擎发的游戏私聊（身份/查验结果/行动回执）标成 game-secret：提示词构建时会过滤掉，
      // 模型在私聊里不该是上帝视角（2026-09-29 审查 P2）
      eventKind: isSelf && groupGame?.isSecretSelfMessage?.(chatKey, event.message_id) ? 'game-secret' : 'message'
    };
    const deferred = !round && !isSelf && needsEnrichment;
    const stored = isSelf ? store.appendSelf(chatKey, message) : store.appendIncoming(chatKey, message, {
      recordOnly,
      deferred
    });
    if (stored.duplicate) { reconnect.duplicate(); return; }
    notifyStored(chatKey);

    if (!deferred) {
      await dispatchStoredIncoming({ chatKey, kind, id, stored, segments, isSelf, recordOnly, backlog, round });
      return true;
    }

    const signal = ingestAbort.signal;
    const write = action => recordOnly ? archiveWrite(action) : action();
    let finished = false;
    let blocked = false;
    const placeholder = () => {
      if (finished) return null;
      const row = store.getMessage(chatKey, stored.id);
      return row?.state === 'deferred' && row.mid === stored.mid && row.eventKind !== 'recalled' ? row : null;
    };
    const finalizeDeferred = (reason) => {
      if (finished) return '';
      // 群游戏/管理员命令已经消费了这条：必须 ack，不能再放回 pending 让模型看到行动正文。
      const state = write(() => store.finalizeDeferred(chatKey, stored.id,
        reason === 'handled' ? { state: 'acked' } : undefined));
      if (!state) return '';
      finished = true;
      notifyStored(chatKey);
      return state;
    };
    // 只重试本行的同步收尾。提交后抛错、撤回或清扫都可能使占位失效。
    // 拦截删除失败时先抹掉正文，不能把仍含原文的占位直接放行。
    const archive = () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          if (!placeholder()) return;
          if (blocked && !write(() => store.updateDeferredMessage(chatKey, stored.id,
            { text: '[内容已拦截]', reply: null, media: [] }))) return;
          finalizeDeferred('handled');
          return;
        } catch (error) {
          // SQLITE_BUSY 已走完本次锁等待，不能叠加第二个 5 秒。
          if (attempt || error?.errcode === 5) {
            log('[ingest] 归档写入失败，留给清扫恢复');
            return;
          }
        }
      }
    };
    // 成功、降级和停服走同一个出口。沿用入库时的决定，不在查名后重判时间窗。
    const finishDeferred = () => {
      if (finished) return;
      if (recordOnly || blocked) return archive();
      const current = placeholder();
      if (!current) return;
      if (signal.aborted) return finalizeDeferred('wake');
      return dispatchStoredIncoming({ chatKey, kind, id, stored: current, isSelf: false, backlog, recordOnly,
        finalize: finalizeDeferred });
    };
    // 实时静默消息走单独队列，不让慢查名阻塞后续活跃消息。重连补拉已在入库前富化。
    enqueueDeferredIngest(recordOnly ? `${chatKey}#backlog` : chatKey, {
      run: async () => {
        // 排队期间可能已被兜底清扫按占位符放行：不要再花一次网络预算去覆盖已放行的正文。
        if (signal.aborted) return finishDeferred();
        if (!placeholder()) return;
        // 队列可能排了很久才轮到：把年龄从"真正开始富化"重新起算，避免刚出队就被清扫放行。
        if (!write(() => store.touchDeferred(chatKey, stored.id))) return;
        const budget = createTimeBudget(enrichTimeoutMs, { signal });
        let enriched;
        try {
          enriched = await enrichIncomingMessage({
            chatKey, kind, id, segments, replySegment, looksForward, autoExpand, forwardResId,
            event, media, budget, cfgNow, signal
          });
        } catch {
          log(`[ingest] 延迟富化异常，按占位符处理`);
          enriched = { text, reply: null, media };
        }
        if (signal.aborted) return finishDeferred();
        if (recordOnly && !placeholder()) return;
        const finalText = enriched.text || text;
        // 用当前配置而非到达时快照：富化可能等十几秒，期间管理员新增的规则也要生效。
        if (finalText && matchesBlacklistKeyword(finalText, getConfig().store?.blacklistKeywords)) {
          blocked = true;
          const dropped = write(() => store.dropDeferredMessage(chatKey, stored.id));
          if (dropped) {
            finished = true;
            notifyStored(chatKey);
            log(`[ingest] 富化后的正文命中消息关键词黑名单，已丢弃`);
          }
          return;
        }
        const changed = write(() => store.updateDeferredMessage(chatKey, stored.id, {
          text: finalText,
          reply: enriched.reply,
          media: enriched.media
        }));
        if (changed) return finishDeferred();
      },
      fallback: finishDeferred
    });
  }

  // 仅记录已消费命令的去重凭据。沿用账本及其清理期，不创建空白对话和正文。
  const receipts = new EffectLedger(store.db, { sweep: false });
  const receiptKind = 'private-command-consumed';
  function commandKey(chatKey, event) {
    if (event.message_id == null || !String(event.message_id).trim() || !chatKey.startsWith('private:')) return '';
    const account = String(event.self_id || onebot.selfId || '');
    return createHash('sha256').update(JSON.stringify([account, chatKey, String(event.message_id)])).digest('hex');
  }
  function rememberCommand(key) {
    if (!key) return;
    const receipt = receipts.begin({ kind: receiptKind, idemKey: key });
    if (receipt.action === 'proceed') receipts.settle(receipt.id, 'skipped');
  }
  function consumed(key) {
    return !!key && !!receipts.get(receiptKind, key);
  }

  const reconnect = createReconnect({
    onebot, tasks: deferredIngestTasks, delayMs: catchUpDelayMs,
    pull: round => catchUpMissedMessages({
      onebot, store, cfg: getConfig(), dataDir: DATA_DIR, log,
      ingestMessage
    }, round)
  });
  function scheduleCatchUp(status) {
    if (!ingestStopping) {
      atNameCache.clear();
      reconnect.schedule(status);
    }
  }

  async function handleFriendProposalAdminCommand(kind, id, text, quotedText = '') {
    const cfgNow = getConfig();
    const identity = cfgNow.identityPilot || {};
    const settings = identity.friendProposal || {};
    const incoming = identity.incomingFriendRequest || {};
    const ownerNow = adminOwnerUin(cfgNow) || String(settings.ownerUin || '');
    if (kind !== 'private' || !ownerNow || ownerNow !== String(id)) return false;

    if (incoming.enabled === true) {
      const pending = getIdentityPilot()?.listIncomingFriendRequests?.({ status: 'pending', limit: 50 }) || [];
      const parsed = parseNaturalFriendDecisionCommand(text, { pendingRequests: pending, quotedText });
      if (parsed) {
        let reply;
        if (parsed.kind === 'ambiguous') {
          reply = formatAmbiguousFriendPendingReply(parsed.pendingRequests);
        } else if (parsed.kind === 'not_found') {
          reply = `没找到 QQ ${parsed.uin} 的待处理好友申请呢（可能已经在手机 QQ 里处理过啦）。`;
        } else {
          try {
            const result = await getIdentityPilot()?.decideIncomingFriendRequest(
              parsed.requestId,
              parsed.decision,
              { decidedBy: String(id), remark: parsed.remark || '' }
            );
            if (!result) throw new Error('统一身份库当前不可用');
            reply = result.note;
            emit('identity-pilot-update', getIdentityPilot().status());
          } catch (error) {
            reply = `好友请求审批失败：${String(error?.message ?? error)}`;
          }
        }
        try { await sendIdentityAdminText(id, reply); } catch {
          log(`[identity-pilot] 入站好友请求审批结果通知失败`);
        }
        return true;
      }
    }
    if (settings.enabled !== true) return false;
    const match = /^\s*\/?(同意|拒绝)好友(?:申请)?\s+(fp_[a-f0-9]{12})\s*$/i.exec(String(text || ''));
    if (!match) return false;
    const decision = match[1] === '同意' ? 'approve' : 'reject';
    let reply;
    try {
      const result = await getIdentityPilot()?.decideFriendProposal(match[2], decision, {
        decidedBy: String(id)
      });
      if (!result) throw new Error('统一身份库当前不可用');
      const proposal = result.proposal;
      reply = decision === 'approve'
        ? `已批准 ${proposal.primaryName || proposal.userId}（${proposal.userId}）的好友候选。${result.note}`
        : `已拒绝 ${proposal.primaryName || proposal.userId}（${proposal.userId}）的好友候选。`;
      emit('identity-pilot-update', getIdentityPilot().status());
    } catch (error) {
      reply = `好友候选审批失败：${String(error?.message ?? error)}`;
    }
    try {
      await sendIdentityAdminText(id, reply);
    } catch {
      log(`[identity-pilot] 审批结果通知失败`);
    }
    return true;
  }

  async function handleSlangPilotAdminCommand(kind, id, text) {
    const settings = getConfig().slangPilot || {};
    if (
      kind !== 'private'
      || settings.enabled !== true
      || String(settings.ownerUin) !== String(id)
    ) return false;
    const raw = String(text || '');
    const researchMatch =
      /^\s*\/?(研究黑话|拒绝研究)\s+(sr_[a-f0-9]{12})\s*$/i.exec(raw);
    const admissionMatch =
      /^\s*\/?(收录黑话|拒绝收录)\s+(sr_[a-f0-9]{12})\s*$/i.exec(raw);
    const retryMatch = /^\s*\/?重试黑话\s+(sr_[a-f0-9]{12})\s*$/i.exec(raw);
    if (!researchMatch && !admissionMatch && !retryMatch) return false;
    let reply;
    try {
      if (researchMatch) {
        const decision = researchMatch[1] === '研究黑话' ? 'approve' : 'reject';
        const result = getSlangPilot()?.decideResearch(researchMatch[2], decision, {
          decidedBy: String(id)
        });
        if (!result) throw new Error('黑话语料库当前不可用');
        reply = decision === 'approve'
          ? `已批准研究“${result.discovery.displayTerm}”，任务已进入队列。`
          : `已拒绝研究“${result.discovery.displayTerm}”。`;
      } else if (admissionMatch) {
        const decision = admissionMatch[1] === '收录黑话' ? 'approve' : 'reject';
        const result = getSlangPilot()?.decideAdmission(admissionMatch[2], decision, {
          decidedBy: String(id)
        });
        if (!result) throw new Error('黑话语料库当前不可用');
        reply = decision === 'approve'
          ? `已将“${result.discovery.displayTerm}”加入黑话候选库。`
          : `已拒绝收录“${result.discovery.displayTerm}”。`;
      } else {
        const result = getSlangPilot()?.retryResearch(retryMatch[1], {
          decidedBy: String(id)
        });
        if (!result) throw new Error('黑话语料库当前不可用');
        reply = `已重新排队研究“${result.discovery.displayTerm}”。`;
      }
      emit('slang-pilot-update', getSlangPilot().status());
    } catch (error) {
      reply = `黑话审批失败：${String(error?.message ?? error)}`;
    }
    try {
      await sendIdentityAdminText(id, reply);
    } catch {
      log(`[slang-pilot] 审批结果通知失败`);
    }
    return true;
  }

  // 拍一拍/贴表情的去重表在 ./notice-dedup.js（notice 没有平台 mid，NULL 不参与唯一约束）。
  const noticeDedup = createNoticeDedup();

  async function ingestPoke(event, arrivedInactive, receivedSelfId) {
    // 只用协议身份判方向。缺失目标绝不能用操作人补齐，否则未知事件就变成了自拍。
    const isGroup = event.group_id != null;
    const operatorId = pokeId(event.user_id);
    if (!operatorId || [event.sender_id, event.operator_id].some(
      value => value != null && pokeId(value) !== operatorId
    )) return;
    const id = isGroup ? pokeId(event.group_id) : operatorId;
    const cfgNow = getConfig();
    if (!id || !allowed(isGroup ? 'group' : 'private', id, cfgNow)) return;
    if (isGroup && (cfgNow.blocklist?.[id] || []).map(String).includes(operatorId)) return;

    // 排队或查名期间可能已经换号。只认收件时的账号，绝不借后来的登录号反推方向。
    const declared = pokeId(event.self_id);
    if (event.self_id != null && (!declared || (receivedSelfId && declared !== receivedSelfId))) return;
    const selfId = declared || receivedSelfId;
    const stale = () => ingestAbort.signal.aborted || (onebot.selfId && onebot.selfId !== selfId)
      || (receivedSelfId && !onebot.selfId);
    if (stale() || operatorId === selfId) return;
    const targetId = selfId ? pokeId(event.target_id) : '';
    const direction = pokeDirection({ eventKind: 'poke', senderId: operatorId, targetUserId: targetId }, selfId);
    // 拍一拍也要记下真实群名片：原先这里硬编码"（拍一拍事件）"，
    // 会覆盖同一 QQ 在普通消息里的真实昵称 —— 记忆整理时取名字会拿到这个占位符，
    // 导致"<uin> 的名字叫（拍一拍事件）"这种脏数据。
    const chatKeyNow = `${isGroup ? 'group' : 'private'}:${id}`;
    if (noticeDedup.alreadySeen(selfId + '/' + pokeNoticeKey(chatKeyNow, operatorId, targetId, event))) return;
    // 拍一拍/贴表情也在同一条 ingress 串行链上：成员资料查询必须同样有预算，
    // 否则一个慢 get_group_member_info 会卡住这个群的后续消息（Issue #85）。
    const nameBudget = createTimeBudget(
      Math.max(200, Math.min(15000, Number(cfgNow.messageTypes?.enrichTimeoutMs) || 5000)),
      { signal: ingestAbort.signal }
    );
    let operatorName = isGroup ? ((await nameBudget.run(resolveAtName(id, operatorId), null)) || '') : '';
    if (!operatorName) {
      const prior = (store.recent(chatKeyNow, { limit: 500 }) || [])
        .find((m) => !m.self && String(m.senderId) === operatorId
          && String(m.senderName || '') && String(m.senderName) !== '（拍一拍事件）');
      operatorName = prior ? String(prior.senderName) : operatorId;
    }
    if (stale()) return;
    let text;
    if (direction === 'bot') text = '[拍一拍] ' + operatorName + ' 轻轻戳了你一下';
    else if (direction === 'self') text = '[拍一拍] ' + operatorName + ' 戳了自己';
    else if (direction === 'other') {
      const targetName = isGroup ? (await nameBudget.run(resolveAtName(id, targetId), null)) || targetId : targetId;
      if (stale()) return;
      text = '[拍一拍] ' + operatorName + ' 戳了 ' + targetName;
    } else text = '[拍一拍] ' + operatorName + ' 发起了拍一拍，目标未确认';

    // 旁人的互动和不明方向只记历史。拍到机器人时沿用普通入队，是否必回仍由配置决定。
    const recordOnly = direction !== 'bot' || arrivedInactive || !isTimeActive(chatKeyNow);
    store.appendIncoming(chatKeyNow, {
      mid: null,
      ts: oneBotEventTimeMs(event),
      senderId: operatorId,
      senderName: operatorName,
      text: sanitizeUserText(text),
      media: [],
      eventKind: 'poke',
      targetUserId: targetId
    }, { recordOnly });
    emit('chat-update', chatKeyNow);
    if (!recordOnly) orchestrator.onIncoming(chatKeyNow);
  }

  async function ingestEmojiLike(event, arrivedInactive = false) {
    // OneBot（SnowLuma / NapCat 命名）：notice_type=group_msg_emoji_like、
    // sub_type=add|remove、likes:[{emoji_id, count}]，message_id 是被贴的那条消息。
    // 设计取舍：贴的是**机器人自己发的消息**才唤醒本轮（那是对它发言的反馈）；
    // 群友之间互相贴只落一条记录（acked），进未来运行的上下文，不单独叫醒它 ——
    // 否则活跃群里每个表情回应都触发一次运行，太吵。
    const groupId = String(event.group_id ?? '');
    if (!groupId) return;
    const cfgNow = getConfig();
    if (!allowed('group', groupId, cfgNow)) return;
    const operatorId = String(event.user_id ?? '');
    if (operatorId && operatorId === onebot.selfId) return;   // 自己贴的自己在发送时不重复记
    if (operatorId && (cfgNow.blocklist?.[groupId] || []).map(String).includes(operatorId)) return;
    const chatKeyNow = `group:${groupId}`;
    if (noticeDedup.alreadySeen(emojiNoticeKey(chatKeyNow, operatorId, event))) return;
    const nameBudget = createTimeBudget(
      Math.max(200, Math.min(15000, Number(cfgNow.messageTypes?.enrichTimeoutMs) || 5000)),
      { signal: ingestAbort.signal }
    );
    let operatorName = (await nameBudget.run(resolveAtName(groupId, operatorId), null)) || '';
    if (!operatorName) {
      const prior = (store.recent(chatKeyNow, { limit: 500 }) || [])
        .find((m) => !m.self && String(m.senderId) === operatorId && String(m.senderName || ''));
      operatorName = prior ? String(prior.senderName) : operatorId;
    }
    const likes = Array.isArray(event.likes) ? event.likes : [];
    const parts = likes.map((like) => {
      const emojiId = String(like?.emoji_id ?? '');
      const name = faceNameOf(emojiId);
      const count = Number(like?.count) || 1;
      return `${name ? `「${name}」` : ''}${emojiId || '?'}${count > 1 ? `×${count}` : ''}`;
    }).filter(Boolean).join('、') || '一个表情';
    let toSelf = false;
    if (event.message_id != null) {
      try { toSelf = store.findByMid?.(chatKeyNow, event.message_id)?.self === true; } catch { toSelf = false; }
    }
    const verb = event.sub_type === 'remove' ? '撤回了表情回应' : '贴了表情';
    const text = sanitizeUserText(toSelf
      ? `[贴表情] ${operatorName} ${verb}：${parts}（贴的是你说的那条）`
      : `[贴表情] ${operatorName} ${verb}：${parts}`);
    // 只有"贴"才当唤醒源：撤回表情不是对发言的反馈，把它也当唤醒源会让"某人撤回一个表情"
    // 也叫醒一轮（2026-10-07 复审 P3）。撤回照旧落记录 —— 但必须 recordOnly：
    // 唤醒标记（pending）是"要跑一轮"的信号，只记不跑的行留在未读里会永远吊着，
    // 直到下一个无关事件把它顺手带进上下文。
    const wakeSelf = toSelf && event.sub_type !== 'remove';
    store.appendIncoming(chatKeyNow, {
      mid: null,
      ts: oneBotEventTimeMs(event),
      senderId: operatorId,
      senderName: operatorName,
      text,
      media: [],
      eventKind: 'emoji-like'
    }, { recordOnly: arrivedInactive || !isTimeActive(chatKeyNow) || !wakeSelf });
    emit('chat-update', chatKeyNow);
    if (wakeSelf) orchestrator.onIncoming(chatKeyNow);
  }

  const ingress = new Map();
  async function handleOneBotEvent(event) {
    if (ingestStopping) return Promise.resolve();
    // Block notices, private administrator commands and plugin observers too:
    // none may turn the owner's excluded account activity into new memory.
    if (historyExcludesOneBotEvent(DATA_DIR, event)) return Promise.resolve();
    const key = event?.group_id ? `group:${event.group_id}` : `private:${event?.user_id}`;
    // A withdrawn fact must stop authorizing generation immediately, even
    // when a previous message is blocked in an asynchronous command handler.
    if (event?.post_type === 'notice' && ['group_recall', 'friend_recall'].includes(event.notice_type)) {
      return ingestOneBotEvent(event, false);
    }
    const arrivedInactive = !isTimeActive(key);
    const receivedSelfId = onebot.selfId;
    const task = (ingress.get(key) || Promise.resolve()).then(() => ingestOneBotEvent(event, arrivedInactive, receivedSelfId));
    const tail = task.catch(() => log('[ingest] event failed')).finally(() => {
      if (ingress.get(key) === tail) ingress.delete(key);
    });
    ingress.set(key, tail);
    return task;
  }

  async function ingestOneBotEvent(event, arrivedInactive, receivedSelfId) {
    if (!event || typeof event !== 'object' || ingestAbort.signal.aborted) return;
    if (event.self_id != null && onebot.selfId && String(event.self_id) !== onebot.selfId) return;
    if (event.post_type === 'message' || event.post_type === 'message_sent') {
      // Echoes are deduplicated by message ID; shared-protocol observe mode also records old-instance replies.
      if (event.message_type === 'group' && event.group_id != null) return ingestMessage('group', String(event.group_id), event, arrivedInactive);
      if (event.message_type === 'private' && event.user_id != null) {
        // message_sent 回显：user_id 可能是「自己」（适配器差异），对端在 target_id。
        // 认错就会多出一个 private:<机器人自己的号> 的幽灵会话（2026-11-13 实测 308 条）。
        const selfId = String(event.self_id || '');
        const peerId = event.post_type === 'message_sent'
          ? String(event.target_id ?? event.user_id ?? '')
          : String(event.user_id);
        if (!peerId || (selfId && peerId === selfId)) return;
        // 管理员私聊回「同意/拒绝」＝ 批准插件的写操作：这类消息不该再进模型
        //（模型只会把它当普通聊天内容，批了也白批）。
        // 只认**真实收到的消息**：message_sent 是机器人自己发出的回显，user_id 恰好是接收方
        //（管理员），机器人发一句"同意"就会被当成 owner 批准（2026-10-24 审查 P2）。
        if (event.post_type === 'message') {
          const chat = 'private:' + peerId;
          const key = allowed('private', peerId, getConfig()) ? commandKey(chat, event) : '';
          if (consumed(key) || (key && store.findByMid(chat, event.message_id))) {
            reconnect.duplicate();
            return;
          }
          if (await adminServices.handlePrivateMessage(event)) return rememberCommand(key);
          const replySeg = Array.isArray(event.message) ? event.message.find((s) => s?.type === 'reply') : null;
          const replyMid = replySeg?.data?.id != null ? String(replySeg.data.id) : (/\[CQ:reply,id=(-?\d+)\]/.exec(String(event.raw_message || ''))?.[1] || '');
          const quotedText = replyMid ? (store.findByMid(`private:${peerId}`, replyMid)?.text || '') : '';
          const msgText = Array.isArray(event.message)
            ? event.message.filter((s) => s?.type === 'text').map((s) => String(s?.data?.text || '')).join('')
            : String(event.raw_message || '');
          if (await handleFriendProposalAdminCommand('private', peerId, msgText, quotedText)) return rememberCommand(key);
          const approval = pluginRegistry?.handleOwnerApprovalText?.(String(event.raw_message || ''), String(event.user_id));
          if (approval?.handled) {
            rememberCommand(key);
            if (approval.reply) {
              void sender.sendTextBatch(`private:${event.user_id}`, [approval.reply], {}).catch(() => {});
            }
            return;
          }
        }
        return ingestMessage('private', peerId, event, arrivedInactive);
      }
      return;
    }
    if (event.post_type === 'notice' && (event.notice_type === 'group_recall' || event.notice_type === 'friend_recall')) {
      const kind = event.notice_type === 'group_recall' ? 'group' : 'private';
      const id = String((kind === 'group' ? event.group_id : event.user_id) ?? '');
      const chat = kind + ':' + id;
      const cfg = getConfig();
      // 断线重放中，撤回可能早于原消息。复用已读撤回行，原文/媒体/发送者均不保存。
      if (cfg.conversation?.recallSyncEnabled !== false && /^\d+$/.test(id) && allowed(kind, id, cfg)
          && String(event.message_id ?? '').trim() && !store.findByMid(chat, event.message_id)) {
        store.appendIncoming(chat, {
          mid: event.message_id, ts: oneBotEventTimeMs(event), text: '[消息已撤回]', eventKind: 'recalled'
        }, { recordOnly: true });
      }
      return handleRecallNotice(event, { store, emit, dedup: noticeDedup });
    }
    if (event.post_type === 'notice' && event.notice_type === 'notify' && event.sub_type === 'poke') {
      return ingestPoke(event, arrivedInactive, pokeId(receivedSelfId));
    }
    if (event.post_type === 'notice' && event.notice_type === 'group_msg_emoji_like' && event.group_id != null) {
      return ingestEmojiLike(event, arrivedInactive);
    }
    if (
      event.post_type === 'request'
      && event.request_type === 'friend'
      && event.user_id != null
      && event.flag
    ) {
      const result = await getIdentityPilot()?.receiveIncomingFriendRequest({
        userId: String(event.user_id),
        flag: String(event.flag),
        comment: String(event.comment || '')
      });
      if (result && !result.ignored) emit('identity-pilot-update', getIdentityPilot().status());
      return;
    }
    if (event.post_type === 'notice' && event.notice_type === 'friend_add' && event.user_id != null) {
      const changed = await getIdentityPilot()?.markFriendAdded(String(event.user_id)) || 0;
      if (changed) emit('identity-pilot-update', getIdentityPilot().status());
      return;
    }
    // meta/心跳等事件忽略
  }

  function resumeIngress() {
    if (ingestAbort.signal.aborted) ingestAbort = new AbortController();
    ingestStopping = false;
  }

  function stopIngress() {
    // 先关闭入站入口，再 abort：否则停服过程中到达的事件会在等待快照之后
    // 再入队，store.close() 时撞上已关闭的数据库。
    ingestStopping = true;
    reconnect.clear();
  }

  function abortIngress() {
    stopIngress();
    ingestAbort.abort();
  }

  function clearCatchUp() {
    reconnect.clear();
  }

  const isStopping = () => ingestStopping;

  return {
    deferredIngestTasks, ingress, scheduleCatchUp, handleOneBotEvent, resumeIngress, stopIngress,
    clearCatchUp, abortIngress, isStopping, getReconnectStats: reconnect.stats
  };
}

export {
  createIngress
};
