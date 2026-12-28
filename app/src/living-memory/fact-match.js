// Only match complete, independently attributable sentences. Separators inside
// clauses (commas, semicolons, decimal points) are never evidence boundaries.
import { createHash } from 'node:crypto';
import { sourceRef, readSource, narrowRef } from './fact-source.js';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const reported = /[“”「」『』‘’"＂]|(?:^|\n)\s*>|(?:转述|原话是|据说|听说|引用|转发|复述)|(?:他说|她说|别人说|对方说|有人说)|(?:说过?|表示|告诉我|写道|回复)\s*[:：]/u;
const delimiter = /[。！？?!\r\n]+/gu;
const comparable = s => s.replace(/[。！!]+$/u, '').trim();
const digits = s => s.normalize('NFKC').match(/\d+(?:\.\d+)?/gu) || [];

function spans(input) {
  // A later disavowal inside the same post also qualifies the first sentence.
  if (typeof input !== 'string' || reported.test(input)
    || /说错了|记错了|搞错了|开玩笑|别当真|是假的|刚才.*不算|作废|口误|不属实/u.test(input)) return [];
  const out = [];
  let begin = 0;
  function add(stop) {
    const part = input.slice(begin, stop);
    const text = part.trim();
    if (text && comparable(text) && !/[？?]/u.test(text)) {
      const start = begin + part.length - part.trimStart().length;
      out.push({ text, start, end: start + text.length });
    }
    begin = stop;
  }
  for (const match of input.matchAll(delimiter)) add(match.index + match[0].length);
  add(input.length);
  return out;
}

// Only a card may carry a generated attribution. Never remove a prefix
// from an authored source, or trust a nickname without its stable ID.
function attribution(text, name) {
  if (!name || !text?.startsWith?.(name)) return '';
  const marker = text.slice(name.length).match(/^(?:说)?[:：]\s*/u)?.[0];
  return marker ? name + marker : '';
}

export function statementOf(text, name) {
  return text.slice(attribution(text, name).length);
}

export function factSentences(input, name = '') {
  const prefix = attribution(input, name);
  const body = prefix ? input.slice(prefix.length) : input;
  return spans(body).map(s => s.start === 0 ? prefix + s.text : s.text);
}

export function factSpan(text, own) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const value = comparable(text.trim());
  const match = spans(own).find(s => comparable(s.text) === value);
  return match ? { start: match.start, end: match.end } : null;
}

export function matchesFact(text, own) {
  return Boolean(factSpan(text, own));
}

export function signature(card) {
  return digest([card.scopeKey, card.type, card.summary, card.content, card.keyFacts, card.participants, card.entities, card.tags]);
}

export function factsOf(card) {
  const fields = new Map();
  const names = (Array.isArray(card.participants) ? card.participants : []).filter(n => n && n !== '机器人');
  // A standalone label can keep the current question's name unmasked.
  // It never authorizes a summary, descriptive clause or numeric proof.
  if (Array.isArray(card.entities) && Array.isArray(card.tags)) {
    for (const text of card.entities.slice(0, 32)) {
      if (typeof text !== 'string' || !/^[\p{Script=Han}]{1,6}(?:十[一二三四五六七八九]|[二三四五六七八九]十)$/u.test(text)
        || !card.tags.includes(text)) continue;
      const key = digest(['label', text]);
      fields.set(key, { field: 'label', text, key });
    }
  }
  for (const field of ['summary', 'content', 'keyFacts']) {
    for (const value of [card[field]].flat()) {
      for (const text of factSentences(value, names.length === 1 ? names[0] : '')) {
        const key = digest([field, text]);
        fields.set(key, { field, text, key });
        if (fields.size >= 96) return fields;
      }
    }
  }
  return fields;
}

export function containsNumbers(text, sentence) {
  const needed = digits(sentence || '');
  if (!needed.length) return true;
  const available = new Set(digits(text));
  return needed.every(n => available.has(n));
}

// Build candidates only from caller-held, pre-extraction message references.
// Reading chat data is complete BEFORE the memory writer acquires its lock.
export function factSources(card, { messageStore, sourceRefs } = {}) {
  if (!messageStore?.db || !Array.isArray(sourceRefs)) return [];
  const participants = Array.isArray(card.participants) ? card.participants : [];
  const people = [...new Set(participants.filter(n => n && n !== '机器人'))];
  if (people.length > 1) return [];
  const seen = new Set();
  const sources = [];
  for (const ref of sourceRefs.slice(0, 128)) {
    if (!ref || ref.chatKey !== card.scopeKey || seen.has(ref.id) || ref.start !== 0) continue;
    const own = readSource(messageStore, ref);
    if (!own || reported.test(own)) continue;
    const row = messageStore.findByLocalId(ref.chatKey, ref.id);
    const name = row?.senderName?.trim();
    if (!name || name === '机器人' || (people.length && name !== people[0])) continue;
    const canonical = sourceRef(messageStore, ref.chatKey, row);
    if (!canonical || canonical.digest !== ref.digest) continue;
    seen.add(ref.id);
    sources.push({ ref: canonical, own, name });
  }
  if (new Set(sources.map(s => s.ref.senderId)).size > 1) return [];
  return sources;
}

export function factLinks(card, sources, messageStore) {
  const links = [];
  const facts = factsOf(card);
  const candidates = new Map();
  for (const { ref, name, own } of sources) {
    const numbers = new Set(digits(own));
    for (const { text, field, key } of facts.values()) {
      if (field === 'label' && own !== text) continue;
      const statement = card.participants?.includes(name) ? statementOf(text, name) : text;
      const span = factSpan(statement, own);
      if (span) {
        const source = span.start === 0 && span.end === own.length ? ref
          : narrowRef(messageStore, ref, span.start, span.end);
        if (source) links.push({ key, field, ref: source, candidate: 0 });
      } else if (numbers.size && digits(text).some(n => numbers.has(n))) {
        // A number overlap only constrains the independent quantity verifier's
        // search domain. Never authorize ordinary text with this weaker link.
        const count = candidates.get(key) || 0;
        if (count < 8) links.push({ key, field, ref, candidate: 1 });
        candidates.set(key, count + 1);
      }
    }
  }
  return links;
}
