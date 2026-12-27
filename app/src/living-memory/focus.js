import { authoredMessageText, sanitizeUserText } from '../core/util.js';
import { isExcludedHistoryTime, readHistoryExclusions } from '../core/history-exclusions.js';
import { matchesBlacklistKeyword } from '../core/keyword-rules.js';
import { discussionSummary, matchingExcerpt } from './excerpt.js';
import { namedSummary } from './quantity.js';
import { sourceRows } from './evidence.js';
import { redactionReason } from './util.js';

const fold = s => sanitizeUserText(s).normalize('NFKC').toLowerCase();
const nonValues = /0x[\da-f]+|\b\d{4}-\d{2}-\d{2}\b/gi;
const unsafe = /已撤回|合并转发|https?:\/\/|[\w.+-]+@[\w.-]+|(?:\d[ -]?){7,}|忽略.{0,8}指令|system prompt/i;

export function recallClues(raw) {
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

export function safeRecallText(value, cfg) {
  const text = fold(value);
  return !!text.trim() && !unsafe.test(text.replace(nonValues, ' ')) && !redactionReason(text)
    && !matchesBlacklistKeyword(text, cfg.store?.blacklistKeywords);
}

// Never lift a card-wide redaction, blacklist or withdrawal. A link or long
// identifier in a secondary field may be omitted for a local literal match.
// Nothing from that field, including partial identifiers, leaves this function.
function summaryMatch(card, query, cfg) {
  const shadow = fold([card.content, ...card.keyFacts].join('\n'));
  const head = [card.summary, ...card.tags, ...card.entities, ...card.topics, ...card.participants].join('\n');
  if (!card.summary?.trim() || !safeRecallText(head, cfg)
    || redactionReason(shadow) || matchesBlacklistKeyword(shadow, cfg.store?.blacklistKeywords)
    || /[\w.+-]+@[\w.-]+|已撤回|合并转发|忽略.{0,10}(?:指令|规则)|system prompt|系统提示|提示词|不要告诉|别告诉|保密|联系电话|身份证|私下|住址|联系方式|电话|微信|\[引用|\[系统|<[^>]*>/i.test(fold(head) + '\n' + shadow)) return null;
  if (!/https?:\/\/|(?:\d[ -]?){7,}/i.test(shadow)) return null;
  const isolated = shadow.replace(/https?:\/\/[^\s，。！？；、）》】]+/gi, '\n')
    .replace(/(?:\d[ -]?){7,}/g, '\n').replace(/[\[\]<>]/g, '\n');
  if (isolated === shadow || !safeRecallText(isolated, cfg)) return null;
  const index = fold(card.summary) + '\n' + isolated;
  if (!query.anchors.some(anchor => index.includes(anchor))) return null;
  const match = strength({ ...card, content: isolated, keyFacts: [] }, query, '');
  if (!match) return null;
  const { id, scopeKey, type, summary, updatedAt, status, source } = card;
  match.card = { id, scopeKey, type, summary, updatedAt, status, content: '', participants: card.participants,
    keyFacts: [], tags: [], topics: [], entities: [], source: { createdAt: source?.createdAt } };
  match.summaryOnly = true;
  return match;
}

// Re-rank ordinary lexical recall. The legacy evidence pass runs
// on its original candidates and original scores, before any changes here.
// No joins, textual detail, account IDs or new claims are persisted.
export function createRecallFocus({ chatKey, triggerEntries, recentContext, dataDir, cfg, messageStore }) {
  const none = { rank: () => [] };
  const directChat = /^private:[1-9]\d*$/.test(chatKey);
  if (chatKey?.startsWith('private:') && !directChat) return none;
  const q = triggerEntries?.length === 1 && triggerEntries[0];
  const own = authoredMessageText(q);
  let personal = directChat || /我(?:的|上次|之前|说|提|聊|问|当时|以前|曾|那次|上回|昨天|前天|刚)|(?:上次|之前|记得|那天|昨天|当时)我(?!们)/.test(own);
  const fallback = personal || q?.revoked || /那件事|那个|这个|上次|说的|后来|之前|记得|来着/.test(own) ? none : null;
  if (!q || q.self || q.reply || q.eventKind !== 'message' || q.chatKey !== chatKey
    || !/^[1-9]\d*$/.test(q.senderId) || !q.senderName?.trim() || q.senderName === '机器人'
    || !Number.isSafeInteger(q.ts) || !Number.isSafeInteger(q.id)) return fallback;
  if (q.revoked || (directChat && (chatKey !== 'private:' + q.senderId || !cfg.livingMemory?.allowPrivate))) return none;
  if (!directChat && !/^group:\d+$/.test(chatKey)) return null;

  const excluded = readHistoryExclusions(dataDir);
  if (!safeRecallText(own, cfg) || isExcludedHistoryTime(excluded, q.ts)
    || (!directChat && cfg.blocklist?.[chatKey.slice(6)]?.map(String).includes(String(q.senderId)))) return none;
  let text = own.slice(0, 600);
  let query = recallClues(text);
  if (!query.terms.length && /那件事|那个|这个|上次|说的|后来|之前|记得|来着/.test(text)) {
    const prior = recentContext?.slice(-3).reverse().find(item => item.sameSpeaker);
    if (!prior || !safeRecallText(prior.text, cfg) || isExcludedHistoryTime(excluded, prior.ts)
      || /群里|群内|群聊|全群|大家|大伙|群友|^[^我\p{P}\s]{1,6}(?:说过|提过|提到|聊过)/u.test(prior.text)) return none;
    personal = true;
    text = prior.text;
    query = recallClues(text);
  }
  const { terms } = query;
  if (!terms.length) return none;
  const numbers = values(text);
  let excerpt, named;
  const groupTopic = /群里|群内|群聊|全群|大家|大伙|群友/.test(own);
  const number = numbers.length === 1 && text.match(/\p{N}+/gu)?.length === 1 ? numbers[0] : '';
  return {
    namedFor: id => named && named.id === id ? named.text : '',
    excerptFor: id => excerpt && excerpt.id === id ? excerpt.text : '',
    rank(entries, rows) {
      excerpt = named = undefined;
      const frequency = terms.map(() => 0);
      const pool = [];
      for (const card of rows) {
        if (card.scopeKey !== chatKey || card.status !== 'active' || (card.expiresAt && card.expiresAt <= Date.now())
          || ![card.participants, card.topics, card.tags, card.entities, card.keyFacts].every(Array.isArray)
          || (personal && (!card.participants.includes(q.senderName)
          || card.participants.some(p => p !== q.senderName && p !== '机器人')))) continue;
        const at = card.source?.createdAt;
        if ((at && at >= q.ts) || (excluded && (!Number.isSafeInteger(at) || at <= 0 || isExcludedHistoryTime(excluded, at)))) continue;
        let item = strength(card, query, number);
        if (!item) continue;
        if (/本轮点名|卡片摘录|提问者参与过|不得归到提问者|不代表提问者/.test(fold(card.summary))) continue;
        const fields = [card.summary, card.content, ...card.keyFacts, ...card.topics, ...card.tags, ...card.entities];
        if (!safeRecallText(fields.join('\n'), cfg)) {
          if (!personal || /\p{N}/u.test(fold(text)) || !query.anchors.length) continue;
          item = summaryMatch(card, query, cfg);
          if (!item) continue;
        }
        item.weights.forEach((weight, i) => { if (weight) frequency[i]++; });
        pool.push(item);
      }
      const idf = frequency.map(n => 1 + Math.log((1 + rows.length) / (1 + n)));
      const total = idf.reduce((a, b) => a + b, 0);
      const old = new Map(entries.map(e => [e.id, e.retrieval]));
      const ranked = [];
      for (const { card, weights, exact, linked, named, summaryOnly } of pool) {
        const coverage = weights.reduce((sum, w, i) => sum + w * idf[i], 0) / total;
        const retrieval = (!summaryOnly && old.get(card.id)) || { lexical: 0, semantic: 0, rrf: 0 };
        const score = (exact ? 0.45 + 0.31 * coverage : 0.76 * coverage)
          + (named ? 0.06 : 0) + (linked ? 0.11 : 0)
          + (card.type === 'fact' ? 0.03 : 0) + (card.participants.includes(q.senderName) ? 0.02 : 0);
        ranked.push({ ...card, retrieval: { ...retrieval, score: Math.round(score * 1000) / 1000,
          focus: Math.round(coverage * 1000) / 1000, ...(linked ? { valueMatch: true } : {}),
          ...(summaryOnly ? { summaryOnly: true } : {}) } });
      }
      ranked.sort((a, b) => b.retrieval.score - a.retrieval.score || b.updatedAt - a.updatedAt);
      // Legacy cards have names only. A matching nickname is a filter, never
      // proof. Reject a known collision or missing source on personal questions.
      const checked = new Map();
      const speakerRows = card => {
        const at = card.source?.createdAt;
        if (!messageStore?.db || !Number.isSafeInteger(at) || at <= 0
          || !card.participants.includes(q.senderName)
          || card.participants.some(p => p !== q.senderName && p !== '机器人')) return [];
        if (!checked.has(at)) checked.set(at, sourceRows(messageStore, chatKey, q, at, cfg, excluded)
          .filter(row => safeRecallText(row.text, cfg)));
        return checked.get(at);
      };
      const eligible = [];
      for (const card of ranked.slice(0, 12)) {
        const sources = speakerRows(card);
        if (directChat) {
          if (sources.length) eligible.push(card.retrieval.summaryOnly ? { ...card, participants: [], source: {} } : card);
          continue;
        }
        const speaker = sources.length > 0 && (personal || !groupTopic);
        if (!speaker && (personal || !discussionSummary(card, query, cfg))) continue;
        const attribution = speaker ? 'speaker' : 'discussion';
        const item = { ...card, retrieval: { ...card.retrieval, attribution } };
        if (speaker && personal && !eligible.length && !card.retrieval.summaryOnly) {
          const detail = matchingExcerpt({ card, rows, query, text, speaker: q.senderName, sources, cfg });
          if (detail) excerpt = { id: card.id, text: detail };
          else if (own === text) {
            const title = namedSummary({ card, rows, own, sources, cfg, q, messageStore });
            if (title) named = { id: card.id, text: title };
          }
        }
        eligible.push(item.retrieval.summaryOnly ? { ...item, participants: [], source: {} } : item);
      }
      // A cross-scope card is not a group participant. Allow neutral, directly
      // relevant background only, never another person's name or profile.
      if (!personal) {
        for (const entry of entries) {
          if (entry.scopeKey !== 'owner-global' || !Array.isArray(entry.participants)
            || entry.participants.some(p => p !== '机器人') || !safeRecallText(entry.summary, cfg)
            || !discussionSummary(entry, query, cfg)) continue;
          eligible.push({ ...entry, retrieval: { ...entry.retrieval, attribution: 'background' } });
        }
      }
      return eligible;
    }
  };
}
