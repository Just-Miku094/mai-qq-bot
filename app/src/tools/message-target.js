// send_message / 点名类工具的「目标解析」（引用 replyToMessageId、@ atUserId、成员校验）。
// 从 tools/tools-core.js 机械切出，逻辑不变；normalizeMid 仍由 tools-core re-export 以兼容旧引用。
import { pokeDirection } from '../core/poke.js';
import { displayNameOf } from '../core/display-name.js';
import { modelVisible, visibleEntry, midHint } from './message-visibility.js';

// 消息 id 归一化：模型常把聊天记录里的 "#123" 连 # 一起传进来，而 OneBot 只认纯数字 id。
// store.js 里有一份同名函数但没导出，所以这里保留 tools 层自用的一份。
// **导出**：orchestrator 记录"续接线索参与者"时读的是工具调用的原始参数，
// 不归一化就会把 '#42' 当成参与者 id 永久存进线程（2026-09-29 审查）。
export function normalizeMid(value) {
  return String(value ?? '').trim().replace(/^(?:#+|collected_)+/, '').trim();
}

// 需要数字 QQ 号但模型传了名字时，把当前会话真实可见的成员列出来，让它选一个。
export function memberHint(ctx) {
  const members = ctx.store.activeMembers(ctx.chatKey, 8);
  if (!members.length) return '当前没有可用的成员列表，请先等有群友发言后再试';
  // 昵称入库时未清洗（ingest 只清洗 text），工具结果会回传给模型 —— 显示名口径统一走
  // displayNameOf（备注优先 + 段头弱化）
  const lines = members.map((m) => `- ${displayNameOf(m.userId, m.name)}：${m.userId}`).join('\n');
  return `请从当前会话成员里选一个 QQ 号填进去：\n${lines}`;
}

export function hasParticipant(ctx, userId) {
  if (typeof ctx.store?.hasParticipant === 'function') {
    return ctx.store.hasParticipant(ctx.chatKey, userId);
  }
  return (ctx.store?.activeMembers?.(ctx.chatKey, 1000) || [])
    .some((member) => String(member.userId) === String(userId));
}

export function messageTargetError(ctx, { replyToMessageId, atUserId }) {
  const reply = normalizeMid(replyToMessageId);
  const at = normalizeMid(atUserId);
  if (reply && at) return 'replyToMessageId 和 atUserId 只能选择一个';
  if (reply) {
    if (!/^-?[1-9]\d*$/.test(reply)) {
      return `replyToMessageId 必须是聊天记录中的消息 id。${midHint(ctx)}`;
    }
    if (!visibleEntry(ctx, reply)) {
      return `当前会话找不到要引用的消息 ${reply}。${midHint(ctx)}`;
    }
  }
  if (at) {
    if (ctx.kind !== 'group') return '私聊不需要 atUserId';
    if (!/^\d{1,15}$/.test(at)) {
      return `atUserId 必须是当前群成员的数字 QQ 号。${memberHint(ctx)}`;
    }
    if (!hasParticipant(ctx, at)) {
      const looksLikeMessageId = visibleEntry(ctx, at);
      return `${at} 不是当前群中已出现的成员 QQ 号`
        + `${looksLikeMessageId ? '，它是消息 id；如需引用请改用 replyToMessageId' : ''}。${memberHint(ctx)}`;
    }
  }
  return '';
}

/**
 * send_message 的降级版目标解析：正文永远优先，非法引用/@ 只丢掉目标，不丢整条回复。
 * 同时给引用和 @ 时保留引用（引用更能表达"回的是哪条"），@ 目标不在历史发言者里时
 * 仍按数字 QQ 号发送 —— 比让模型整条重写更接近真实用户的行为。
 */
export function resolveMessageTarget(ctx, { replyToMessageId, atUserId } = {}) {
  const notes = [];
  let reply = normalizeMid(replyToMessageId);
  // 模型没有显式选旧消息时，明确直接互动默认引用当前用户消息；普通群聊不强制引用。
  // 被引用的旧消息只是上下文，当前触发消息才是 QQ 气泡应指向的对象。
  if (!reply) {
    const entries = Array.isArray(ctx?.triggerEntries) ? ctx.triggerEntries : [];
    const lastHuman = [...entries].reverse().find((m) => !m?.self && normalizeMid(m?.id));
    const direct = ctx?.kind === 'private' || entries.some((m) => (
      m?.eventKind === 'poke' ? pokeDirection(m, ctx?.selfId) === 'bot'
        : m?.mentionsSelf === true || (ctx?.selfId && m?.reply && String(m.reply.senderId || '') === String(ctx.selfId))
    ));
    if (direct && lastHuman) {
      reply = normalizeMid(lastHuman.id);
      notes.push('明确直接互动，已自动引用当前触发消息');
    }
  }
  let at = normalizeMid(atUserId);
  if (reply && at) {
    at = null;
    notes.push('同时给了引用和 @，已保留引用、忽略 @');
  }
  if (reply) {
    const valid = /^-?[1-9]\d*$/.test(reply) && modelVisible(ctx.store?.findByMid?.(ctx.chatKey, reply));
    if (!valid) {
      reply = null;
      notes.push('引用目标无效，已按普通消息发送');
    }
  }
  if (at) {
    if (ctx.kind !== 'group') {
      at = null;
      notes.push('私聊不需要 @，已忽略');
    } else if (!/^\d{1,15}$/.test(at)) {
      at = null;
      notes.push('@ 目标不是 QQ 号，已忽略');
    } else if (!hasParticipant(ctx, at)) {
      const looksLikeMessageId = modelVisible(ctx.store?.findByMid?.(ctx.chatKey, at));
      if (looksLikeMessageId) {
        at = null;
        notes.push('@ 目标像消息 id，已忽略；如需引用请用 replyToMessageId');
      } else {
        notes.push('@ 目标不在最近发言者里，仍按 QQ 号发送');
      }
    }
  }
  return { replyToMessageId: reply, atUserId: at, note: notes.join('；') };
}
