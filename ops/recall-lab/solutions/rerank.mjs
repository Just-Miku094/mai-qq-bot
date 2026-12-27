// Optional, offline-only second stage. Keep the original gate, scores and card objects.
const canon = s => s.normalize('NFKC').toLowerCase();
const compact = s => canon(s).replace(/[\t \u3000·・_‐‑–—-]+/g, '');
const invalid = /不对|不是|不确定|撤回|没说|没去|没有|开玩笑|说错|纠正|更正|传闻|也许|假如|可能|改成|记错|搞错|否认|换成|纠错|群友|大家/;
const digits = /\p{N}|[〇零一二三四五六七八九十百千万亿两廿卅]/u;

function tokens(raw) {
  const terms = [];
  for (const word of canon(raw).match(/[\p{Script=Han}]{2,}|[a-z][a-z_-]+/gu) || []) {
    if (/^[a-z]/.test(word)) terms.push(word);
    else {
      const chars = [...word];
      for (let i = 1; i < chars.length; i++) terms.push(chars[i - 1] + chars[i]);
    }
  }
  return terms;
}

function entityBonus(doc, query) {
  // Only use an abbreviation explicitly paired with the name in the author's
  // own source, never generate an abbreviation from a nickname or initials.
  for (const raw of doc.card.entities.slice(0, 24)) {
    if (typeof raw !== 'string' || raw.length > 48) continue;
    const entity = compact(raw);
    if (!/^(?:[\p{Script=Han}]{3,16}|[a-z]{4,24})$/u.test(entity)) continue;
    const pattern = word => /^[a-z]/.test(word)
      ? new RegExp('(?<![a-z0-9])' + word + '(?![a-z0-9])')
      : new RegExp(word);
    const named = pattern(entity);
    if (!doc.fields.some(line => named.test(compact(line)))) continue;
    for (const line of doc.sources) {
      const norm = compact(line);
      if (!named.test(norm)) continue;
      if (named.test(query)) return 0.14;
      const alias = new RegExp(entity + '[(,]?(?:也叫|又称|简称|缩写为)[:]?([\\p{Script=Han}]{2,6}|[a-z]{2,12})(?=[,。)！？!?；;]|$)', 'u').exec(norm)?.[1];
      if (alias && pattern(alias).test(query)) return 0.12;
    }
  }
  return 0;
}

function bm25Bonuses(docs, terms) {
  // BM25F with short summary and key-fact fields, k1=1.2 and b=0.7.
  // Scope the term statistics to this speaker's qualified shortlist.
  const fields = docs.map(doc => doc.fields.map(tokens));
  const averages = [0, 1, 2].map(f =>
    Math.max(1, fields.reduce((s, d) => s + d[f].length, 0) / docs.length));
  const scores = docs.map(() => 0);
  for (const term of terms) {
    const weights = fields.map(parts => parts.reduce((sum, list, i) => {
      const count = list.reduce((n, t) => n + Number(t === term), 0);
      return sum + [2, 1.5, 1][i] * count / (0.3 + 0.7 * list.length / averages[i]);
    }, 0));
    const df = weights.filter(Boolean).length;
    const idf = Math.log1p((docs.length - df + 0.5) / (df + 0.5));
    weights.forEach((tf, index) => {
      if (docs[index].own.has(term)) scores[index] += idf * 2.2 * tf / (1.2 + tf);
    });
  }
  const max = Math.max(1, ...scores);
  return scores.map(score => 0.12 * score / max);
}

export function rerank(cards, { mode, speakerRows, personal, groupTopic, query, text, minScore }) {
  if (!personal || groupTopic || cards.length < 2 || !['entity', 'bm25'].includes(mode)
    || invalid.test(text) || digits.test(text)) return cards;
  const floor = Number.isFinite(minScore) ? Math.max(0, Math.min(minScore, 1)) : 0.3;
  const slots = [];
  const docs = [];
  for (const [idx, card] of cards.entries()) {
    const meta = card.retrieval;
    if (!meta || !(meta.score >= floor) || meta.summaryOnly || meta.valueMatch || meta.corroborated) continue;
    const fields = [card.summary, card.keyFacts.slice(0, 10).join('\n'), card.content];
    if (!fields[0] || fields.some(s => typeof s !== 'string' || s.length > 2400 || invalid.test(s) || digits.test(s))) continue;
    const sources = speakerRows(card).filter(row => !row.quoted && !invalid.test(row.text))
      .slice(0, 8).map(row => row.text.slice(0, 600));
    if (!sources.length) continue;
    const own = new Set(sources.flatMap(tokens));
    if (!query.terms.some(t => own.has(t))) continue;
    docs.push({ card, fields, sources, own, idx });
    slots.push(idx);
  }
  if (docs.length < 2) return cards;
  const boosts = mode === 'entity'
    ? docs.map(doc => entityBonus(doc, compact(query.text)))
    : bm25Bonuses(docs, query.terms);
  const order = docs.map((doc, i) => ({ ...doc, metric: doc.card.retrieval.score + boosts[i] }))
    .sort((a, b) => b.metric - a.metric || a.idx - b.idx);
  const result = cards.slice();
  slots.forEach((slot, index) => { result[slot] = order[index].card; });
  return result;
}
