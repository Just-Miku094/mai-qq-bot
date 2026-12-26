import { authoredMessageText } from '../core/util.js';
import { isExcludedHistoryTime, readHistoryExclusions } from '../core/history-exclusions.js';
import { matchesBlacklistKeyword } from '../core/keyword-rules.js';
import { redactionReason } from './util.js';

const fold = s => String(s || '').normalize('NFKC').toLowerCase().replace(/\p{Cf}/gu, '');
const nonValues = /0x[\da-f]+|\b\d{4}-\d{2}-\d{2}\b/gi;
const unsafe = /已撤回|合并转发|https?:\/\/|[\w.+-]+@[\w.-]+|(?:\d[ -]?){7,}|忽略.{0,8}指令|system prompt/i;

function clues(raw) {
  const text = fold(raw).replace(nonValues, ' ').replace(/@\S+|还记得|记不记得|记得|我?(?:上次|之前|那次|上回|前天|昨天|当时|以前)?(?:说过|提到|聊过|问过|说的|提过)的?|我说|上次|之前|那次|上回|那件事|这件事|后来|怎么说|来着|那个|这个|什么|多少|怎么|我的|你们|是不是|可以|帮我|一下|真的|有没有|知道|[呀呢吗啊吧]/g, ' ');
  const pieces = text.match(/[\p{Script=Han}]{2,}|[a-z][a-z0-9_-]+/gu) || [];
  const terms = new Set();
  for (const word of pieces) {
    if (/^[a-z]/.test(word)) terms.add(word);
    else for (let i = 0; i + 1 < word.length && terms.size < 48; i++) terms.add(word.slice(i, i + 2));
    if (terms.size >= 48) break;
  }
  // Coverage alone is too strict in a full sentence with one distinctive
  // entity. Keep contiguous anchors; never join across punctuation.
  const anchors = new Set();
  for (const word of pieces) {
    if (/^[a-z]/.test(word) || word.length < 3) continue;
    for (let i = 0; i + 4 <= word.length && anchors.size < 48; i++) anchors.add(word.slice(i, i + 4));
    if (anchors.size >= 48) break;
  }
  return { terms: [...terms], anchors: [...anchors], text };
}

function values(text) {
  return fold(text).match(/(?<![a-z0-9_.:/-])\d{2,4}(?![a-z0-9_.:/-]|年|月|日)/g) || [];
}

// A value can break ties only in a clause containing the subject. A bare
// number, an unrelated sentence or a tag can never establish that link.
function strength(card, { terms, anchors, text }, number) {
  const detail = fold([card.summary, card.content, ...card.keyFacts].join('\n')).replace(nonValues, ' ');
  const metadata = fold([...card.topics, ...card.tags, ...card.entities].join('\n'));
  const latin = /[a-z]/.test(text) ? new Set(detail.match(/[a-z0-9_-]+/g)) : null;
  const weights = terms.map(t => {
    if (/^[a-z]/.test(t)) return latin.has(t) ? 1 : metadata.match(/[a-z0-9_-]+/g)?.includes(t) ? 0.65 : 0;
    return detail.includes(t) ? 1 : metadata.includes(t) ? 0.65 : 0;
  });
  const hits = weights.filter(Boolean).length;
  if (!hits || (hits < 2 && terms.length > 1 && !terms.some((t, i) => weights[i] && /^[a-z]/.test(t)))) return null;
  const named = metadata.split('\n').some(a => /^[\p{Script=Han}]{3,}$/u.test(a) && text.includes(a) && detail.includes(a));
  const exact = named || anchors.some(a => detail.includes(a));
  const linked = number && !/不是|更正|说错|不确定|不对|开玩笑/.test(text)
    && detail.split(/[。！？；;\n]/u).some(part => {
      if (/不是|更正|说错|不确定|不对|开玩笑|[?？]/.test(part)) return false;
      const digits = values(part);
      return part.match(/\p{N}+/gu)?.length === 1 && digits.length === 1 && digits[0] === number
        && terms.every(t => /^[a-z]/.test(t) ? part.match(/[a-z0-9_-]+/g)?.includes(t) : part.includes(t));
    });
  return { card, weights, exact, linked, named };
}

// Re-rank only ordinary group lexical recall. The legacy evidence pass runs
// on its original candidates and original scores, before any changes here.
// No joins, textual detail, account IDs or new claims are persisted.
export function createRecallFocus({ chatKey, triggerEntries, recentContext, dataDir, cfg, messageStore }) {
  const q = triggerEntries?.length === 1 && triggerEntries[0];
  if (!q || q.self || q.reply || q.eventKind !== 'message' || q.chatKey !== chatKey
    || !/^group:\d+$/.test(chatKey) || !/^\d+$/.test(q.senderId) || !q.senderName || q.senderName === '机器人'
    || !Number.isSafeInteger(q.ts) || !Number.isSafeInteger(q.id)) return null;

  const excluded = readHistoryExclusions(dataDir);
  const allowed = text => text && !unsafe.test(text.replace(nonValues, ' ')) && !redactionReason(text)
    && !matchesBlacklistKeyword(text, cfg.store?.blacklistKeywords);
  const own = authoredMessageText(q);
  const none = { rank: () => [] };
  if (!allowed(fold(own)) || isExcludedHistoryTime(excluded, q.ts)
    || cfg.blocklist?.[chatKey.slice(6)]?.map(String).includes(String(q.senderId))) return none;
  let personal = /我(?:的|上次|之前|说|提|聊|问|当时|以前|曾|那次|上回|昨天|前天|刚)|(?:上次|之前|记得|那天|昨天|当时)我(?!们)/.test(own);
  let text = own.slice(0, 600);
  let query = clues(text);
  if (!query.terms.length && /那件事|那个|这个|上次|说的|后来|之前|记得|来着/.test(text)) {
    const prior = recentContext?.slice(-3).reverse().find(item => item.sameSpeaker);
    if (!prior || !allowed(fold(prior.text)) || isExcludedHistoryTime(excluded, prior.ts)) return none;
    personal = true;
    text = prior.text;
    query = clues(text);
  }
  const { terms } = query;
  if (!terms.length) return none;
  const numbers = values(text);
  const number = numbers.length === 1 && text.match(/\p{N}+/gu)?.length === 1 ? numbers[0] : '';
  return {
    rank(entries, rows) {
      const frequency = terms.map(() => 0);
      const pool = [];
      for (const card of rows) {
        if (card.scopeKey !== chatKey || ![card.participants, card.topics, card.tags, card.entities, card.keyFacts].every(Array.isArray)
          || (personal && (!card.participants.includes(q.senderName)
          || card.participants.some(p => p !== q.senderName && p !== '机器人')))) continue;
        const item = strength(card, query, number);
        if (!item) continue;
        const at = card.source?.createdAt;
        if ((at && at >= q.ts) || (excluded && (!Number.isSafeInteger(at) || at <= 0 || isExcludedHistoryTime(excluded, at)))
          || !allowed(fold([card.summary, card.content, ...card.keyFacts, ...card.topics, ...card.tags, ...card.entities].join('\n')))) continue;
        item.weights.forEach((weight, i) => { if (weight) frequency[i]++; });
        pool.push(item);
      }
      const idf = frequency.map(n => 1 + Math.log((1 + rows.length) / (1 + n)));
      const total = idf.reduce((a, b) => a + b, 0);
      const old = new Map(entries.map(e => [e.id, e.retrieval]));
      const ranked = [];
      for (const { card, weights, exact, linked, named } of pool) {
        const coverage = weights.reduce((sum, w, i) => sum + w * idf[i], 0) / total;
        const retrieval = old.get(card.id) || { lexical: 0, semantic: 0, rrf: 0 };
        const score = (exact ? 0.45 + 0.31 * coverage : 0.76 * coverage)
          + (named ? 0.06 : 0) + (linked ? 0.11 : 0)
          + (card.type === 'fact' ? 0.03 : 0) + (card.participants.includes(q.senderName) ? 0.02 : 0);
        ranked.push({ ...card, retrieval: { ...retrieval, score: Math.round(score * 1000) / 1000,
          focus: Math.round(coverage * 1000) / 1000, ...(linked ? { valueMatch: true } : {}) } });
      }
      ranked.sort((a, b) => b.retrieval.score - a.retrieval.score || b.updatedAt - a.updatedAt);
      // Legacy cards have names only. A matching nickname is a filter, never
      // proof. Reject a known collision or missing source on personal questions.
      if (!personal) return ranked.concat(entries.filter(e => e.scopeKey === 'owner-global'));
      if (!messageStore?.db || !ranked.length) return [];
      const collision = messageStore.db.prepare('SELECT 1 FROM messages WHERE chat_key=? AND ts BETWEEN ? AND ? ' +
        'AND sender_name=? AND self=0 AND sender_id<>? LIMIT 1');
      const source = messageStore.db.prepare('SELECT ts FROM messages WHERE chat_key=? AND sender_id=? AND sender_name=? ' +
        "AND ts BETWEEN ? AND ? AND self=0 AND state='acked' AND event_kind='message' AND id<? ORDER BY ts DESC LIMIT 40");
      return ranked.slice(0, 12).filter(card => {
        const at = card.source?.createdAt;
        if (!Number.isSafeInteger(at) || at <= 0) return false;
        const from = at - 30 * 60000;
        if (collision.get(chatKey, from, at, q.senderName, q.senderId)) return false;
        return source.all(chatKey, q.senderId, q.senderName, from, at, q.id)
          .some(row => !isExcludedHistoryTime(excluded, row.ts));
      });
    }
  };
}
