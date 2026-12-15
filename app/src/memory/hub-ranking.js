// 先做可见性裁剪，再给本次候选建一个临时索引。FTS 的词频也不会受其他会话影响。
import { openDatabase } from '../core/sqlite.js';
import { impressionClaim } from './hub-claims.js';
import { tokenizeText } from './memory-search.js';

const clamp = (n) => Math.min(1, Math.max(0, n));
const rounded = (n) => Math.round(n * 10000) / 10000;
const clean = (text) => String(text || '').normalize('NFKC').toLowerCase().trim();
const sourceWeights = { people: 1, identity: 0.88, living: 0.95, messages: 0.68, social: 0.65 };
const moods = [
  ['positive', /喜欢|开心|高兴|快乐|期待|幸福|好棒|positive|happy|😊|🥰/u],
  ['negative', /不喜欢|讨厌|伤心|难过|烦恼|焦虑|难受|negative|sad|😢|😭/u]
];
function moodOf(text) {
  return moods.findLast(([, re]) => re.test(text))?.[0] || '';
}

function bm25(candidates, terms) {
  const db = openDatabase(':memory:');
  try {
    db.exec('CREATE VIRTUAL TABLE docs USING fts5(words); BEGIN');
    const insert = db.prepare('INSERT INTO docs(rowid, words) VALUES (?, ?)');
    candidates.forEach((c, index) => insert.run(index + 1, c.words.join(' ')));
    db.exec('COMMIT');
    const query = terms.map((t) => '"' + t.replaceAll('"', '""') + '"').join(' OR ');
    const rows = db.prepare('SELECT rowid, bm25(docs) AS rank FROM docs WHERE docs MATCH ?').all(query);
    const best = Math.max(0, ...rows.map((r) => -r.rank));
    for (const row of rows) candidates[Number(row.rowid) - 1].bm25 = best ? -row.rank / best : 0;
  } finally { db.close(); }
}

export function rankMemories(documents, query, { now = Date.now(), limit = 8, fts = true } = {}) {
  const phrase = clean(query).slice(0, 120);
  const allTerms = tokenizeText(phrase);
  // 多字查询只共用一个汉字时不算命中，如“开黑”与“新开的面馆”。
  const compound = allTerms.filter((t) => t.length > 1);
  const terms = (compound.length ? compound : allTerms).slice(0, 64);
  const mood = moodOf(phrase);
  // 只有完整陈述才参与判断，普通关键词、问句和其他数据源保持原有检索方式。
  const intent = impressionClaim(String(query || ''));
  const candidates = [];
  if (!phrase) return { results: [], total: 0, mode: 'empty' };
  for (const doc of documents) {
    const text = clean([doc.target, doc.content, doc.keywords].filter(Boolean).join(' '));
    const fact = intent && doc.source === 'people' ? impressionClaim(String(doc.content)) : null;
    const sameSlot = fact && intent.slot === fact.slot;
    const relation = sameSlot ? (intent.value === fact.value ? 'same' : 'different') : '';
    const exact = relation !== 'different' && text.includes(phrase);
    const words = tokenizeText(text);
    const tokens = new Set(words);
    const hits = terms.filter((t) => tokens.has(t)).length;
    if (!hits && !exact && relation !== 'same' && !(sameSlot && intent.object)) continue;
    const coverage = hits / Math.max(1, terms.length);
    candidates.push({ doc, words, exact, coverage, bm25: coverage, relation });
  }
  // 精确短语优先进入精排，避免高频单字挤走长句。故障时仍保留词覆盖率。
  candidates.sort((a, b) => Number(b.relation === 'same') - Number(a.relation === 'same')
    || Number(b.exact) - Number(a.exact) || b.coverage - a.coverage || b.doc.at - a.doc.at);
  const total = candidates.length;
  candidates.length = Math.min(1200, total);
  let mode = 'coverage';
  if (fts && terms.length && candidates.length) {
    try { bm25(candidates, terms); mode = 'fts5'; } catch { /* SQLite 构建未启用 FTS5 */ }
  }
  const ranked = candidates.map(({ doc, exact, coverage, bm25: relevance, relation }) => {
    const similarity = 0.42 * relevance + 0.38 * coverage + (exact ? 0.20 : 0);
    // 保留反例供核对。“喜欢咖啡”不应因字面包含而把“不喜欢咖啡”排在“爱喝咖啡”前。
    const lexical = relation === 'same' ? Math.max(0.92, similarity)
      : relation === 'different' ? Math.max(0.16, 0.3 * similarity) : similarity;
    const days = doc.at ? Math.max(0, now - doc.at) / 86400000 : Infinity;
    const freshness = 0.6 + 0.4 * Math.pow(0.5, days / 90);
    const affinity = 1 + 0.18 * clamp(Math.log1p(doc.interactions || 0) / Math.log(101));
    const channel = sourceWeights[doc.source] || 0.6;
    const sentiment = mood && moodOf(doc.mood || doc.content) === mood ? 1.08 : 1;
    const score = rounded(lexical * freshness * affinity * channel * sentiment);
    return {
      source: doc.source, userId: doc.userId, target: doc.target, content: doc.content,
      at: doc.at, score, copies: doc.copies || 1,
      ...(relation ? { relation } : {}),
      factors: { lexical: rounded(lexical), freshness: rounded(freshness), affinity: rounded(affinity), channel, sentiment }
    };
  });
  ranked.sort((a, b) => b.score - a.score || b.at - a.at || a.content.localeCompare(b.content, 'zh-CN'));
  return { mode, total, results: ranked.slice(0, Math.min(20, Math.max(1, Math.trunc(limit) || 8))) };
}
