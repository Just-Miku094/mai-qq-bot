// 只使用已完成可见性裁剪的快照。时间是观察时间，不推断事件的实际发生日或原因。
import { impressionClaim } from './hub-claims.js';

const normalized = (text) => String(text || '').normalize('NFKC').toLowerCase().trim();
const summary = (doc) => ({ source: doc.source, at: doc.at, content: doc.content });

function preferenceChanges(items) {
  const last = new Map();
  for (const item of items) {
    const { doc, claim } = item;
    if (!claim?.object || claim.subject || !doc.userId) continue;
    const key = doc.userId + '/' + claim.slot;
    const previous = last.get(key);
    if (claim.previous) {
      item.change = { kind: 'explicit', topic: claim.object, from: claim.previous, to: claim.value };
    }
    if (!doc.at) continue;
    if (previous?.at === doc.at) {
      // 同时刻的冲突不按输入顺序定先后，也不能作为下一次变化的起点。
      if (previous.value && previous.value !== claim.value) {
        previous.value = '';
        for (const entry of previous.items) if (entry.change?.kind === 'observed') delete entry.change;
      }
      previous.items.push(item);
      continue;
    }
    if (!item.change && previous?.value && previous.value !== claim.value) {
      item.change = { kind: 'observed', topic: claim.object, from: previous.value, to: claim.value, earlierAt: previous.at };
    }
    last.set(key, { value: claim.value, at: doc.at, items: [item] });
  }
}

function relatedEvents(item, siblings, query) {
  const { doc, claim } = item;
  if (!doc.userId || !doc.at || claim?.subject) return [];
  const topic = normalized(claim?.object) || query;
  if (topic.length < 2 || !item.body.includes(topic) || normalized(doc.target) === topic || topic === doc.userId) return [];
  const related = [];
  for (const other of siblings) {
    if (other === item || !other.doc.at || other.doc.at >= doc.at || other.doc.content === doc.content) continue;
    if (other.claim?.subject || !other.body.includes(topic)) continue;
    related.push({ ...summary(other.doc), topic });
    if (related.length === 2) break;
  }
  return related;
}

export function buildTimeline(documents, { query, offset, limit, changesOnly, now }) {
  const needle = normalized(query);
  const items = documents.filter((doc) => doc.at <= now).map((doc) => ({
    doc, claim: doc.source === 'people' ? impressionClaim(doc.content) : null,
    body: normalized(doc.content + ' ' + (doc.keywords || ''))
  })).sort((a, b) => a.doc.at - b.doc.at);
  preferenceChanges(items);
  items.reverse();
  const byUser = new Map();
  const matches = [];
  for (const item of items) {
    const { doc, body } = item;
    if (doc.userId) {
      if (!byUser.has(doc.userId)) byUser.set(doc.userId, []);
      byUser.get(doc.userId).push(item);
    }
    if (changesOnly && !item.change) continue;
    if (!needle || body.includes(needle) || normalized(doc.target).includes(needle) || doc.userId === needle) matches.push(item);
  }
  const results = matches.slice(offset, offset + limit).map((item) => {
    const { doc, change } = item;
    const related = relatedEvents(item, byUser.get(doc.userId) || [], needle);
    return {
      ...summary(doc), userId: doc.userId, target: doc.target,
      ...(doc.firstAt && doc.firstAt < doc.at ? { firstAt: doc.firstAt } : {}),
      ...(change ? { change } : {}), ...(related.length ? { related } : {})
    };
  });
  return { results, total: matches.length, offset, limit, hasMore: offset + results.length < matches.length };
}
