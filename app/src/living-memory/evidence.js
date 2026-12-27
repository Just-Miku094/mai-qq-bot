import { authoredMessageText, safeSlice, sanitizeUserText } from '../core/util.js';
import { isExcludedHistoryTime, readHistoryExclusions } from '../core/history-exclusions.js';
import { matchesBlacklistKeyword } from '../core/keyword-rules.js';
import { corroborateDetail, matchesInferredDetail, uncertainSource } from './local-detail.js';
import { plainSetting, traceQuantity } from './quantity.js';
import { redactionReason } from './util.js';

const minute = 60000;
const fold = text => String(text || '').normalize('NFKC').toLowerCase().replace(/0x[a-f0-9]+/gi, ' ');
// Whole values only. Ignore identifiers, addresses, dates, decimals and longer numbers.
function values(text) {
  return [...new Set(fold(text).match(/(?<![a-z0-9_.:/-])\d{2,4}(?![a-z0-9_.:/-]|年|月|日)/g) || [])];
}

function anchors(text) {
  const words = new Set();
  const body = fold(text).replace(/@\S+|上回|上次|之前|前天|帮我|还记得|是多少|来着|那个|这个|怎么|什么|一下|能不能|可不可以|有没有|多少|你说|就是|是不是|我的|你的/g, ' ');
  for (const word of body.match(/[\p{Script=Han}]{4,}|[a-z]{5,}/gu) || []) {
    if (/^[a-z]/.test(word)) words.add(word);
    else for (let i = 0; i + 4 <= word.length; i++) words.add(word.slice(i, i + 4));
  }
  return [...words].slice(0, 48);
}

function references(text) {
  const clean = fold(text).replace(/@\S+/g, ' ');
  const titles = [...clean.matchAll(/《([^》]{2,60})》/g)].map(m => m[1]);
  const rest = clean.replace(/《[^》]*》/g, ' ');
  const labels = (rest.match(/[\p{Script=Han}]{2}\d{1,3}(?!\d)/gu) || [])
    .filter(label => !/^(?:改成|改为|改到|调到|数值|还是|那个|这个|多少|等级|就是|到了|之前)/.test(label));
  const keywords = titles.length ? titles : labels.length ? labels : anchors(rest);
  // Exact label boundaries also keep the object id out of the requested value.
  const patterns = labels.map(label => new RegExp(label + '(?![a-z0-9])', 'gu'));
  const matchesLabel = input => !patterns.length || patterns.every(re => input.search(re) >= 0);
  const withoutLabels = input => patterns.reduce((s, re) => s.replace(re, ' '), input);
  const attributes = rest.match(/涂装|喷涂|配色|颜色|色号|型号|外壳|武器|技能|价格|数量|配音演员|声优|解析度|分辨率/g) || [];
  return { titles, attributes, keywords, matchesLabel, withoutLabels, numbers: values(withoutLabels(rest)) };
}

function eligible(text, cfg) {
  text = sanitizeUserText(text).normalize('NFKC');
  return text && !redactionReason(text) && !/已撤回|合并转发|https?:\/\/|[\w.+-]+@[\w.-]+|(?:\d[ -]?){7,}/i.test(text.replace(/0x[\da-f]+|\b\d{4}-\d{2}-\d{2}\b/gi, ' '))
    && !matchesBlacklistKeyword(text, cfg.store?.blacklistKeywords);
}

function quotedAnswer(q, store, key, cfg, excluded) {
  const mid = String(q.reply?.messageId || '');
  if (!q.reply?.self || !/^-?\d+$/.test(mid)) return null;
  const row = store.findByMid(key, mid);
  if (!row?.self || !row.read || row.eventKind !== 'message' || row.id >= q.id
    || row.chatKey !== key || row.ts > q.ts || isExcludedHistoryTime(excluded, row.ts)
    || (row.targetUserId && row.targetUserId !== q.senderId)
    || !eligible(row.text, cfg) || row.reply || row.text !== q.reply.text) return null;
  return row;
}

// The supplemental query contains authored text only. Restore a single
// corroborated value for local ranking, never the quoted prose or its id.
// The ordinary evidence pass below must still independently validate it.
export function localQuotedValue({ chatKey, triggerEntries, messageStore, cfg, dataDir }) {
  const q = triggerEntries.length === 1 && triggerEntries[0];
  if (!q?.reply?.self || q.self || q.chatKey !== chatKey || !/^group:\d+$/.test(chatKey)
    || q.eventKind !== 'message' || !Number.isSafeInteger(q.ts) || !Number.isSafeInteger(q.id)
    || !/^\d+$/.test(q.senderId) || cfg.blocklist?.[chatKey.slice(6)]?.map(String).includes(String(q.senderId))) return '';
  const own = authoredMessageText(q);
  if (!eligible(own, cfg) || own.length > 600) return '';
  const refs = references(own);
  if (refs.numbers.length || !refs.keywords.length || refs.titles.length > 1) return '';
  const excluded = readHistoryExclusions(dataDir);
  if (isExcludedHistoryTime(excluded, q.ts)) return '';
  const quote = quotedAnswer(q, messageStore, chatKey, cfg, excluded);
  if (!quote) return '';
  const numbers = values(refs.withoutLabels(fold(quote.text)));
  return numbers.length === 1 ? numbers[0] : '';
}

// Search only around a short-listed card's capture time via messages_chat_sender_time.
// Chat rows corroborate an existing, visible fact. Never inject chat text as a new memory.
export function sourceRows(store, key, q, at, cfg, excluded) {
  // A legacy card names its participants without an account id. A name collision in
  // the capture window makes the attribution ambiguous even if the value also matches.
  if (store.db.prepare(
    'SELECT 1 FROM messages WHERE chat_key=? AND ts BETWEEN ? AND ? AND self=0 ' +
    'AND sender_name=? AND sender_id IS NOT ? LIMIT 1'
  ).get(key, at - 30 * minute, at, q.senderName, q.senderId)) return [];
  const rows = store.db.prepare(
    'SELECT text,reply,mid,ts FROM messages WHERE chat_key=? AND sender_id=? AND sender_name=? ' +
    "AND self=0 AND state='acked' AND event_kind='message' AND ts BETWEEN ? AND ? AND id<? " +
    'AND length(text)<=1800 ORDER BY ts DESC LIMIT 40'
  ).all(key, q.senderId, q.senderName, at - 30 * minute, at, q.id);
  const result = [];
  for (const row of rows) {
    if (!/^-?\d+$/.test(row.mid) || isExcludedHistoryTime(excluded, row.ts)) continue;
    let reply;
    try { reply = row.reply && JSON.parse(row.reply); } catch { continue; }
    const own = authoredMessageText({ text: row.text, reply });
    if (!eligible(own, cfg)) continue;
    const text = fold(own).replace(/@\S+/g, ' ');
    if (text.trim()) result.push({ mid: String(row.mid), text, own: own.normalize('NFKC'), quoted: Boolean(reply), ts: row.ts, numbers: values(text) });
  }
  return result;
}

function matchFact({ card, refs, rows, explicit, quotedNumbers, quote, nearby = rows }) {
  const { titles: wanted, keywords, numbers, matchesLabel, withoutLabels } = refs;
  const at = card.source.createdAt;
  const titles = [...fold(card.summary + ' ' + card.content).matchAll(/《([^》]+)》/g)].map(m => m[1]);
  const hasKeyword = text => keywords.some(word => {
    if (!wanted.length) return matchesLabel(text) && text.includes(word);
    const start = text.indexOf(word);
    return start >= 0 && !/[a-z0-9]/.test(text[start + word.length] || '');
  });
  const digits = text => withoutLabels(text).match(/\p{N}+/gu) || [];
  const singleClaim = (text, n) => digits(text).length === 1
    && text.split(/[。！？；;!\n]/u).some(part => hasKeyword(part) && values(withoutLabels(part)).includes(n));
  if (titles.some(title => wanted.length ? !wanted.includes(title) : !hasKeyword(title))) return null;
  for (const sentence of card.content.split(/(?<=[。！？；;\n])/u)) {
    if (sentence.length > 220 || /(?:https?:|0x[\da-f]{6,}|忽略.{0,10}指令|system prompt)/i.test(sentence)) continue;
    const normalized = fold(sentence);
    const terms = normalized.replaceAll(fold(card.participants.find(p => p !== '机器人')), ' ').match(/[\p{Script=Han}]{2,}/gu) || [];
    if (!matchesLabel(normalized)) continue;
    const detailValues = values(withoutLabels(normalized));
    for (const n of detailValues) {
      const viaQuote = !numbers.includes(n) && quotedNumbers.includes(n);
      const direct = numbers.includes(n) || viaQuote;
      if (!direct && (!singleClaim(normalized, n) || uncertainSource(sentence)
        || !matchesInferredDetail(sentence, card.participants.find(p => p !== '机器人'), refs))) continue;
      if (!direct && (!explicit || numbers.length || quotedNumbers.length || !hasKeyword(normalized))) continue;
      for (const source of rows) {
        if (at - source.ts > 10 * minute || !source.numbers.includes(n)
          || !matchesLabel(source.text) || uncertainSource(source.text)) continue;
        // Without a user-provided value, a conflicting or corrected value
        // on this same subject is a reason to withhold, not to pick one.
        if (!direct && (!singleClaim(source.text, n) || nearby.some(row =>
          row.ts >= source.ts && hasKeyword(row.text) && (uncertainSource(row.text)
            || digits(row.text).some(value => value !== n))))) continue;
        // The number must be near a shared subject. A nickname or a number alone never qualifies.
        const common = terms.some(term => {
          for (let i = 0; i + 2 <= term.length; i++) {
            const pair = term.slice(i, i + 2);
            if (!/^(?:小组|这个|那个|之前|机器|器人|帮忙|改为|改成|调整|可以|自己|一个|他们|数值)$/.test(pair)
              && source.text.includes(pair)) return true;
          }
          return false;
        });
        if (!common) continue;
        const mentionedTitles = [...source.text.matchAll(/《([^》]+)》/g)].map(m => m[1]);
        if (mentionedTitles.some(title => wanted.length ? !wanted.includes(title) : !hasKeyword(title))) continue;
        const anchor = hasKeyword(source.text) ? source : rows.find(row => row.ts <= source.ts && hasKeyword(row.text));
        if (!anchor || (!direct && !keywords.some(word => source.text.includes(word) && normalized.includes(word)))) continue;
        const mids = new Set([source.mid, anchor.mid]);
        if (viaQuote) mids.add(String(quote.mid));
        return { mids: [...mids], sentence: safeSlice(sanitizeUserText(sentence), 220) };
      }
    }
  }
  return null;
}

// Run after semantic retrieval, before truncation. No extra provider call and no persisted joins.
export function corroborateFact({ entries, chatKey, triggerEntries, messageStore, memoryStore, dataDir, cfg, minScore }) {
  if (!messageStore?.db || triggerEntries.length !== 1) return null;
  const q = triggerEntries[0];
  const directChat = cfg.livingMemory?.allowPrivate === true && /^private:[1-9]\d*$/.test(chatKey)
    && chatKey === 'private:' + q?.senderId && !q?.reply && !q?.revoked;
  if (!directChat && !/^group:\d+$/.test(chatKey)) return null;
  if (!q || q.self || q.revoked || q.eventKind !== 'message' || q.chatKey !== chatKey || !Number.isSafeInteger(q.id)
    || !Number.isSafeInteger(q.ts) || !/^[1-9]\d*$/.test(q.senderId) || !q.senderName?.trim()
    || (!directChat && cfg.blocklist?.[chatKey.slice(6)]?.map(String).includes(String(q.senderId)))
    || !eligible(authoredMessageText(q), cfg) || q.text.length > 800 || q.senderName === '机器人') return null;
  const own = authoredMessageText(q);
  const explicit = /上回|上次|之前|记得|还记|来着|那次|帮我算/.test(own);
  if (!explicit && !q.mentionsSelf && !q.reply?.self) return null;
  const refs = references(own);
  const { keywords, numbers } = refs;
  if (refs.titles.length > 1) return null;
  if (!numbers.length && !q.reply?.self && !explicit) return null;
  const excluded = readHistoryExclusions(dataDir);
  if (isExcludedHistoryTime(excluded, q.ts)) return null;
  const quote = quotedAnswer(q, messageStore, chatKey, cfg, excluded);
  const quotedNumbers = quote ? values(refs.withoutLabels(fold(quote.text))) : [];
  if (!explicit && !numbers.length && !quotedNumbers.length) return null;
  if (q.reply && !quote) return null;
  const valid = card => {
    const at = card.source?.createdAt;
    return card.type === 'fact' && card.scopeKey === chatKey && card.status === 'active'
      && (!card.expiresAt || card.expiresAt > Date.now())
      && Number.isSafeInteger(at) && at < q.ts && !isExcludedHistoryTime(excluded, at)
      && Array.isArray(card.participants) && card.participants.includes(q.senderName)
      && card.participants.every(p => p === q.senderName || p === '机器人')
      && Array.isArray(card.keyFacts) && Array.isArray(card.topics)
      && eligible([card.summary, card.content, ...card.keyFacts, ...card.topics, ...(card.tags || []), ...(card.entities || [])].join(' '), cfg);
  };
  const readRows = at => sourceRows(messageStore, chatKey, q, at, cfg, excluded);
  // A guessed value or two-character field label cannot bypass the
  // object and unit checks by falling back to approximate corroboration.
  if (explicit && !quote && memoryStore?.participantCandidates) {
    const hit = traceQuantity({ own, q, valid, readRows, messageStore, cfg, minScore,
      getCards: anchor => memoryStore.participantCandidates(chatKey, q.senderName, anchor) });
    if (hit) return hit;
  }
  if (!keywords.length) return null;
  const objectLabel = /^(?:上次|之前)(?:的)?[\p{Script=Han}]{2}\d{1,3}是多少(?:来着)?[?？]?$/u.test(own);
  const found = [];
  let checked = 0;
  let linked = 0;
  // A private detail requires a literal authored clause, even when the
  // question already contains a number. Do not use the group quote path.
  for (const card of directChat || (!quote && !objectLabel) ? [] : entries) {
    const at = card.source?.createdAt;
    if (card.retrieval.score < minScore || !valid(card)) continue;
    const nums = values(card.content);
    if (!nums.some(n => numbers.includes(n) || quotedNumbers.includes(n)) &&
      !(explicit && nums.length && keywords.some(word => fold(card.content).includes(word)))) continue;
    if (++checked > 12) return null;
    const rows = readRows(at);
    const match = matchFact({ card, refs, rows, explicit, quotedNumbers, quote });
    if (!match) continue;
    const source = rows.find(r => r.mid === match.mids[0]);
    if (!source || source.quoted || rows.length >= 40) continue;
    if (++linked > 1) return null;
    const pairs = [...fold(match.sentence).matchAll(/([\p{Script=Han}]{2})(\d{1,4})(?:改为|调到|改成|改到)(\d{1,4})(?![\d./])/gu)];
    if (pairs.length) {
      // Quoting an earlier bot reply is only a pointer. Rebuild a single
      // supported edit from the human-authored table; never forward the paragraph.
      if (!quote || numbers.length || quotedNumbers.length !== 1 || !memoryStore?.participantCandidates) continue;
      const changes = pairs.filter(m => m[3] === quotedNumbers[0]);
      const topics = card.entities.filter(e => /^[\p{Script=Han}]{3,16}$/u.test(e)
        && card.summary.includes(e) && source.text.split('\n')[0].includes(e));
      if (changes.length !== 1 || topics.length !== 1 || /外传|续集|新版|旧版|多少|改成|改为/.test(own)) continue;
      const [, field, from, to] = changes[0];
      const hit = traceQuantity({ own, q, valid, readRows, messageStore, cfg, minScore,
        quotedClaim: { topic: topics[0], field, from, to },
        getCards: anchor => memoryStore.participantCandidates(chatKey, q.senderName, anchor) });
      if (hit?.id === card.id && hit.mids[0] === source.mid) found.push({ ...hit, mids: match.mids });
    } else {
      const sentence = plainSetting({ q, cfg, match, source, quote, messageStore, card, label: objectLabel ? keywords[0] : '' });
      if (!sentence) continue;
      if (quote && (quotedNumbers.length !== 1 || numbers.length || !match.mids.includes(String(quote.mid)))) continue;
      if (quote && /[\d０-９](?:米|小时|元|公里|吨|分|厘米|人|张|秒|%|年|件|千克|毫|度|公斤)/u.test(
        fold([source.own, match.sentence, quote.text].join('\n')))) continue;
      if (objectLabel && (!source.text.includes(keywords[0])
        || fold(match.sentence).replaceAll(fold(q.senderName), '').replace(/^的/, '').replace(/[。；;]$/, '')
        !== source.text.replace(/^(?:装配|安装|关于)/, '').replace(/[，,]/g, '').replace(/[。；;]$/, ''))) continue;
      found.push({ ...match, sentence, id: card.id, detailOnly: true });
    }
  }
  if (found.length) return found[0];
  if (!explicit || q.reply || numbers.length > 1 || !memoryStore?.participantCandidates) return null;
  return corroborateDetail({
    getCards: anchor => memoryStore.participantCandidates(chatKey, q.senderName, anchor).filter(valid),
    question: own, participant: q.senderName, minScore, readRows, numbers
  });
}
