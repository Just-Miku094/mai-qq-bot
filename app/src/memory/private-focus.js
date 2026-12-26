import { sanitizeUserText } from '../core/util.js';
import { isExcludedHistoryTime, readHistoryExclusions } from '../core/history-exclusions.js';
import { recallClues, safeRecallText } from '../living-memory/focus.js';

const lookingBack = /还记|记得|上次|那次|上回|之前|以前|来着|我(?:聊过|说过|提过|问过|说的|当时)/;
const unsafe = /[<>【】\[\]@]|忽略.{0,10}(?:规则|指令)|系统提示|提示词|不要告诉|别告诉|保密|联系方式|(?:微信|电话|住址)|(?:已撤回|合并转发)|\[引用/i;
const eligible = (text, cfg) => typeof text === 'string' && text.length <= 600
  && !unsafe.test(text) && !unsafe.test(sanitizeUserText(text).normalize('NFKC')) && safeRecallText(text, cfg);

function anchors(text) {
  const query = recallClues(text.replace(/具体(?:是多少|是)?|到底(?:是多少|是)?/g, ' '));
  const words = query.text.match(/[\p{Script=Han}]{3,}|[a-z][a-z0-9_-]{2,}/gu) || [];
  return [...new Set([...query.anchors, ...words])].filter(word =>
    !/^(?:你还记|我之前|说过的|我当时|到底是|具体是|记不记|刚刚说|怎么样|怎么样了|没记错|还记得|有没有)$/.test(word));
}

// Only a verified peer can supply a reference. Never retrieve extra messages
// when the current context budget or continuation mode omitted them.
export function privatePromptClue(ctx, past, cfg, dataDir) {
  const { chatKey, triggerEntries: batch } = ctx;
  if (!/^private:[1-9]\d*$/.test(chatKey) || ctx.manual || ctx.proactive || ctx.paced
    || !batch?.length || batch.length > 3) return '';
  const q = batch.at(-1);
  const same = entry => entry?.chatKey === chatKey && chatKey === 'private:' + entry.senderId
    && !entry.self && !entry.revoked && !entry.reply && entry.eventKind === 'message'
    && !!entry.senderName?.trim() && entry.senderName === q.senderName && entry.senderName !== '机器人'
    && Number.isSafeInteger(entry.id) && Number.isSafeInteger(entry.ts) && entry.ts > 0
    && entry.ts <= q.ts && entry.id <= q.id && q.ts - entry.ts <= 90000 && eligible(entry.text, cfg);
  if (!batch.every(same)) return '';
  const text = batch.map(entry => entry.text).join('\n');
  if (!lookingBack.test(text) || !eligible(text, cfg)) return '';
  try {
    const excluded = readHistoryExclusions(dataDir);
    if (batch.some(entry => isExcludedHistoryTime(excluded, entry.ts))) return '';
    if (anchors(text).length) return text;
    if (batch.length > 1 || !/那个|那件事|这个|说的|后来|之前/.test(text)) return '';
    const prior = (past || []).slice(-3).reverse().find(entry => !entry.self);
    if (!same(prior) || prior.id >= q.id || !prior.read || isExcludedHistoryTime(excluded, prior.ts)) return '';
    return text + '\n' + prior.text;
  } catch { return ''; }
}

// Reuse only entries already projected by visibility, retention, history
// exclusions and operator choices. Keep the two newest and one topical item.
export function privateImpressions(chatKey, uid, recent, clue, cfg) {
  const ordinary = recent.slice(0, 3);
  if (chatKey !== 'private:' + uid || !/^[1-9]\d*$/.test(uid) || recent.length <= 3
    || !eligible(clue, cfg) || !lookingBack.test(clue)) return ordinary;
  // A short shared stem cannot identify a revision, explicit number or correction.
  const clean = sanitizeUserText(clue).normalize('NFKC');
  if (/\p{N}|不是|改成|更正|纠正|记错|说错|不确定/u.test(clean)) return ordinary;
  const versions = clean.match(/[零一二三四五六七八九十两]+(?:代|号|型|版|款|季|部)/g) || [];
  const topics = anchors(clean);
  if (!topics.length) return ordinary;
  const matches = entry => {
    const text = String(entry.content || '').normalize('NFKC').toLowerCase().replace(/\p{Cf}/gu, '');
    return topics.some(term => /^[a-z]/.test(term)
      ? text.match(/[a-z0-9_-]+/g)?.includes(term) : text.includes(term));
  };
  if (ordinary.some(matches)) return ordinary;
  const candidates = recent.slice(3).filter(entry => Array.isArray(entry.sourceChatKeys) && entry.sourceChatKeys.length === 1
    && entry.sourceChatKeys[0] === chatKey && matches(entry));
  if (candidates.length !== 1 || !eligible(candidates[0].content, cfg)) return ordinary;
  const selected = sanitizeUserText(candidates[0].content).normalize('NFKC');
  if (versions.some(v => !selected.includes(v)) || /不是|更正|说错|记错|不确定/.test(selected)) return ordinary;
  return [...ordinary.slice(0, 2), candidates[0]];
}
