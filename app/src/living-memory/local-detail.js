import { sanitizeUserText } from '../core/util.js';
import { similarityTokens } from './util.js';

// A small, per-query sparse index. Terms from other speakers / chats, hidden
// cards, and earlier queries never affect its weights. There is no cache to
// invalidate after a recall, edit or deletion. A synonym never proves a claim.
function normalize(text) {
  return String(text).normalize('NFKC').toLowerCase().replace(/\p{Cf}/gu, '');
}

function features(text) {
  return normalize(text).replace(/《[^》]+》|配色|喷涂|解析度|声优/g, word =>
    ({ 配色: '颜色', 喷涂: '涂装', 解析度: '分辨率', 声优: '配音演员' })[word] || word);
}

const unsafe = /[<>【】\[\]@]|忽略.{0,10}(?:指令|规则)|系统提示|提示词|system prompt|私聊|保密|别告诉|不要告诉|私下|仅限|转发|住址|联系方式|电话|微信/i;
const exact = text => normalize(text).replace(/[\s《》“”「」"'。！!、，,：:；;]+/g, '');

function claim(text, participant) {
  let sentence = exact(text);
  const name = exact(participant);
  if (name && sentence.startsWith(name)) sentence = sentence.slice(name.length);
  return sentence.replace(/^(?:提到|表示|说过|说|确认|的)/, '');
}

function titleMatches(text, participant, title) {
  if (!title) return true;
  const titles = [...normalize(text).matchAll(/《([^》]+)》/g)].map(m => m[1]);
  if (titles.length) return titles.length === 1 && titles[0] === title;
  // A caption may include book marks that are missing in the card.
  // A predicate after the name keeps a shared franchise prefix insufficient.
  const plain = claim(text, participant);
  return plain.startsWith(title) && /^(?:用|选|采用|使用|定为|换成|改成|调到)/.test(plain.slice(title.length));
}

export function matchesInferredDetail(text, participant, refs) {
  if (!titleMatches(text, participant, refs.titles[0])) return false;
  const normalized = features(text);
  return refs.attributes.every(word => normalized.includes(features(word)));
}

function clue(text, participant, numbers) {
  // New numeric detail still has to pass the existing exact-number verifier.
  // A version suffix, an extra value or a nickname is not a searchable object.
  const clean = normalize(text).replace(/@\S+/g, ' ').replaceAll(normalize(participant), ' ');
  const title = clean.match(/《([^》]+)》/)?.[1];
  const body = clean.replace(/(?<![a-z0-9])\d{2,4}(?![a-z0-9])/g, n => numbers.includes(n) ? ' ' : n)
    .replace(/还记得|还记|记得|之前|上回|上次|那次|来着|选了|用了|我说过|我说|提到|提过|聊过|具体|请问|能不能|什么|哪个|哪种|那个|这个|怎么|我的|你的|到底|是不是|帮我|说过|多少|吗|呢|的|是/g, ' ');
  if (/\p{N}/u.test(body) || body.length > 240) return null;
  const terms = [...similarityTokens(body)];
  if (!terms.length || terms.length > 48) return null;
  const pieces = body.match(/[\p{Script=Han}]{2,}|[a-z]{3,}/gu) || [];
  const anchors = pieces.filter(piece => piece.length >= 4);
  if (!anchors.length) return null;
  // All separately named objects/properties must be present. A title alone
  // is not enough to answer a question about a different attribute.
  const anchor = anchors.find(term => /^[\p{Script=Han}]+$/u.test(term));
  return { terms, pieces: pieces.map(features), title, anchor: anchor?.slice(0, 4) || '' };
}

function rank(cards, terms) {
  const frequency = terms.map(() => 0);
  const candidates = cards.map(card => {
    const detail = normalize([card.content, ...card.keyFacts].join('\n'));
    const synonyms = features(detail);
    const topic = features([card.summary, ...card.topics, ...card.entities].join('\n'));
    const weights = terms.map((word, i) => {
      const weight = detail.includes(word) ? 1 : synonyms.includes(features(word)) ? 0.72 : topic.includes(word) ? 0.35 : 0;
      if (weight) frequency[i]++;
      return weight;
    });
    return { card, weights };
  });
  const idf = frequency.map(n => 1 + Math.log((1 + cards.length) / (1 + n)));
  const total = idf.reduce((a, b) => a + b, 0);
  for (const candidate of candidates) {
    const coverage = candidate.weights.reduce((sum, weight, i) => sum + weight * idf[i], 0) / total;
    candidate.score = Math.round(coverage * 820) / 1000;
  }
  return candidates.sort((a, b) => b.score - a.score);
}

export function uncertainSource(text) {
  return /[?？]|不是|不想|别用|不对|没说|不再|别选|不用|别信|说错|改口|开玩笑|不确定|好像|也许|可能是|我猜|仅供参考/.test(text);
}

function supportedBy(sentence, rows, participant, at, numeric) {
  const detail = claim(sentence, participant);
  if (detail.length < 5) return null;
  for (const row of rows) {
    if (at - row.ts > 10 * 60000 || unsafe.test(row.text) || uncertainSource(row.text)) continue;
    // Equality on the *whole* authored clause prevents a substring of a
    // denial, quotation, longer identifier or invented continuation matching.
    for (const part of row.text.split(/[。！!；;\n]/u)) {
      const authored = exact(part).replace(/^我(?:说过|说|的)?/, '');
      if (authored === detail || (numeric && authored.replace(/^(?:装配|安装|关于)/, '') === detail)) return row;
    }
  }
  return null;
}

export function corroborateDetail({ getCards, question, participant, minScore, readRows, numbers, checkNumber }) {
  const query = clue(question, participant, numbers);
  if (!query) return null;
  const cards = getCards(query.anchor);
  let hit = null;
  let checks = 0;
  for (const { card, score } of rank(cards, query.terms)) {
    if (score < Math.max(0.3, minScore)) break;
    const contents = [card.content, ...card.keyFacts].join('\n');
    const full = normalize(card.summary + '\n' + contents);
    if (unsafe.test(full)) continue;
    if (query.title && [...full.matchAll(/《([^》]+)》/g)].some(m => m[1] !== query.title)) continue;
    let rows;
    for (const raw of contents.split(/(?<=[。！？；;\n])/u)) {
      const sentence = sanitizeUserText(raw).trim();
      if (!sentence || sentence.length > 220 || /[?？]/.test(sentence)) continue;
      const text = normalize(sentence);
      const digits = text.match(/\p{N}+/gu) || [];
      const numeric = digits.length > 0;
      if (numeric && (digits.length > 1 || !/^\d{2,4}$/.test(digits[0]))) continue;
      if (numbers.length && digits[0] !== numbers[0]) continue;
      const titles = [...text.matchAll(/《([^》]+)》/g)].map(m => m[1]);
      if (!titleMatches(text, participant, query.title)) continue;
      if (titles.some(title => !query.pieces.some(piece => piece.includes(title)))) continue;
      const body = features(claim(sentence, participant));
      if (!query.pieces.every(term => /^[a-z]+$/.test(term) ? body.match(/[a-z0-9_]+/g)?.includes(term) : body.includes(term))) continue;
      if (!rows) {
        if (++checks > 12) return null;
        rows = readRows(card.source.createdAt);
      }
      const source = supportedBy(sentence, rows, participant, card.source.createdAt, numeric);
      if (!source || (numeric && !checkNumber(card, sentence, [source], rows))) continue;
      if (hit && claim(hit.sentence, participant) !== claim(sentence, participant)) return null;
      if (!hit) {
        const retrieval = { score, lexical: query.terms.length, semantic: 0, localSparse: score };
        hit = { id: card.id, candidate: { ...card, retrieval }, mids: [source.mid], sentence, detailOnly: true };
      }
    }
  }
  return hit;
}
