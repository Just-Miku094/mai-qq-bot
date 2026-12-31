// 「这条消息是不是在叫机器人」的纯判定（从 core/orchestrator.js 机械切出，逻辑不变）。
// 档位、自主节奏、降级闸门与回复纠正共用这一口径；orchestrator 仍 re-export isDirectedAtBot 以兼容旧引用。
import { pokeDirection, isAmbientPoke } from './poke.js';
import { getConfig } from './config.js';
import { isAtMe } from '../llm/prompt.js';

/**
 * 裸名字要独立成词：左边不能紧贴名字字符，否则「小鲸」会吃掉「小鲸鱼」。
 * 右边分两档：中文没有空格，3 字及以上的名字允许直接接正文（「小鲸鱼在吗」）；
 * 2 字以内的短名仍要求右边界，否则「小鲸」会在「小鲸鱼」里误命中。
 * 紧跟在 @ 后面的出现交给 isAtMe（它要求名字右侧有边界）。
 */
function containsStandaloneName(text, name) {
  const isNameChar = (char) => Boolean(char) && /[\w\u3400-\u9fff]/.test(char);
  let index = text.indexOf(name);
  while (index !== -1) {
    const before = text[index - 1];
    if (before !== '@' && !isNameChar(before)) {
      const after = text[index + name.length];
      if (!isNameChar(after) || name.length >= 3) return true;
    }
    index = text.indexOf(name, index + 1);
  }
  return false;
}

/** 拍一拍命中的是机器人自己（群聊私聊都只认明确的目标）。 */
function isPokeAtBot(message, selfId) {
  if (getConfig().conversation?.pokeReplyEnabled === false) return false;
  return pokeDirection(message, selfId) === 'bot';
}

/** 引用机器人自己的发言：和 @/拍一拍 一样属于直接互动。 */
function isReplyToBot(message, selfId) {
  const reply = message?.reply;
  return Boolean(reply && selfId && String(reply.senderId || '') === String(selfId));
}

/** 拍一拍/引用也算"被直接点名"：档位、自主节奏、降级闸门与回复纠正共用这一口径。 */
export function mentionsOrPokesBot(message, selfId) {
  if (message?.eventKind === 'poke') return isPokeAtBot(message, selfId);
  return message?.mentionsSelf === true || isReplyToBot(message, selfId);
}


/**
 * 这条消息是不是"明确在问机器人"：私聊、被 @、引用/回复它、文本里提到它在该群的名字。
 * 只用于"该回却没发"的补救判定 —— 不参与是否唤醒（档位那边有自己的判定）。
 */
export function isDirectedAtBot({ kind, triggerEntries = [], persona = {}, selfId = '', accountNickname = '' } = {}) {
  if (kind === 'private') return !triggerEntries?.length || triggerEntries.some(m => !isAmbientPoke(m, selfId));
  if (triggerEntries.some((message) => isPokeAtBot(message, selfId))) return true;
  const names = [persona.selfNickname, persona.botName, accountNickname]
    .map((value) => String(value || '').trim())
    .filter(Boolean);
  const lowered = names.map((name) => name.toLowerCase());
  const nameSet = new Set(lowered);
  return (Array.isArray(triggerEntries) ? triggerEntries : []).some((message) => {
    if (message?.eventKind === 'poke') return false;
    if (message?.mentionsSelf === true) return true;
    const reply = message?.reply;
    if (reply) {
      if (selfId && String(reply.senderId || '') === String(selfId)) return true;
      const repliedName = String(reply.sender || '').trim().toLowerCase();
      if (repliedName && nameSet.has(repliedName)) return true;
    }
    // 引用的原文、展开的合并转发、卡片聊天记录都是"转述"，里面出现名字不等于在叫它
    //（2026-10-18 审查：B 引用 A 的话、而 A 的话里有机器人名字时曾被误判为"在问它"）
    const raw = String(message?.text || '');
    if (/^\[(?:合并转发|卡片聊天记录)/.test(raw)) return false;
    const body = raw.replace(/^\[引用[^\]]*\]/, '');
    // @昵称 / @QQ号 / CQ:at 与提示词同口径。字符串上报时 mentionsSelf 恒为 false，
    // 只能靠这里兜住（2026-10-19 发版前审查：此前会漏掉 CQ 码形态的 @）。
    if (isAtMe(body, { selfNickname: persona.selfNickname, botName: persona.botName, selfId })) {
      return true;
    }
    const lowerBody = body.toLowerCase();
    return lowered.some((name) => containsStandaloneName(lowerBody, name));
  });
}
