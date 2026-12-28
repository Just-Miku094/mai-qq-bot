// A retrieval hit proposes a card, not permission to expose the card. Rebuild
// the visible fields after all asynchronous retrieval and before every return.
import { readHistoryExclusions, isExcludedHistoryTime } from '../core/history-exclusions.js';
import { safeRecallText } from './focus.js';
import { withoutQuantities } from './quantity.js';
import { sourceRows } from './evidence.js';
import { factSentences, factSpan, signature, statementOf } from './fact-match.js';
import { narrowRef, projectionValid, readSource, sourceRef } from './fact-source.js';

const person = name => name && name !== '机器人';
const positive = n => Number.isSafeInteger(n) && n > 0;
const fresh = card => card?.status === 'active' && (!card.expiresAt || card.expiresAt > Date.now());
const proof = Symbol('projection');
const refs = new WeakMap();

function exactRef(messages, ref, statement, own) {
  const span = factSpan(statement, own);
  if (!span) return null;
  if (span.start === 0 && span.end === own.length) return ref;
  return narrowRef(messages, ref, ref.start + span.start, ref.start + span.end);
}

// The older quoted-answer / object-label adapter finds candidates by
// overlapping words and numbers. Require the whole setting on the value row
// itself. A separate topic anchor or bot quote cannot supply a missing object.
function sameSetting(sentence, own, q) {
  const parse = value => value.normalize('NFKC').trim()
    .match(/^([\p{L}\d《》·-]{2,80}?),?(?:调到|设为|改成|改为|调整为|改到)([1-9]\d{1,3})[。;]?$/u);
  const name = q.senderName;
  const claim = parse(sentence.startsWith(name + '的') ? sentence.slice(name.length + 1) : statementOf(sentence, name));
  if (!claim) return false;
  // The label adapter permits a setup verb. Only complete trailing hex
  // addresses may be omitted, never text between the subject and its value.
  const body = own.trim().replace(/(?:[ \t]+0x[\da-f]+)+$/iu, '');
  const proof = parse(q.reply ? body : body.replace(/^(?:装配|安装|关于)/u, ''));
  return proof && proof[1] === claim[1] && proof[2] === claim[2];
}

// Table subjects must be identifiable in the human's header. A shared
// substring plus identical numeric rows cannot identify a different edition.
function exactTableHeader(hit, card, own) {
  const topics = card.entities.filter(t => hit.sentence.startsWith(t + '的')
    && /^[\p{Script=Han}]{2,6}\d{1,4}改为\d{1,4}。$/u.test(hit.sentence.slice(t.length + 1)));
  if (topics.length !== 1) return false;
  const [topic] = topics;
  const header = own.normalize('NFKC').trim().split('\n')[0].trim()
    .replace(/^@\S+\s+/u, '').replace(/:$/u, '').trim();
  const parts = header.split(topic);
  if (parts.length !== 2) return false;
  let [lead, tail] = parts;
  if (lead.endsWith('《') && tail.startsWith('》')) {
    lead = lead.slice(0, -1);
    tail = tail.slice(1);
  }
  if (/^(?:(?:请)?(?:帮我)?(?:修改|调整|设置)|游戏名是|关于)?$/u.test(lead)
    && /^(?:的?(?:修改|调整|设置|参数|数据|数值)(?:如下)?)?$/u.test(tail)) return true;
  // A generic tool named as an instrument in a technical request is not
  // a title. Require independent, exact card labels and an unambiguous use.
  return /^(?:金手指|修改器|模拟器|编辑器|代码表|数据表|参数表|调试器|命令行)$/u.test(topic)
    && card.tags.includes(topic) && card.keyFacts.some(f => f.includes(topic))
    && /(?:^|[,。])[^,。]{0,8}用$/u.test(lead) && /(?:帮|请|能不能|可以|你能|我要|如何|写|编辑|需要|设置|生成|按照|替换|改成|修改|调|优化|制作)/u.test(lead)
    && !/^[\dA-Za-z]|版|篇|续集|外传|分区|重制|加强|增强|北馆|南馆|分店|分馆|补丁|扩展|插件/u.test(tail);
}

// The strict quantity / detail verifier already selected the claim, including
// any extra anchor. Pin its human sources before the caller can await again.
// A quoted assistant answer is only a pointer guarded by evidenceMids.
export function pinEvidence(hit, card, messages, store, q) {
  const scope = card.scopeKey;
  // The legacy local-detail verifier tokenizes Chinese words and can
  // drop a one-letter edition suffix. Never attribute a generic description
  // to a different edition, even if the entire generic detail exists.
  const local = hit.candidate?.retrieval?.localSparse && !hit.quantity;
  if (local) {
    const editions = value => value.normalize('NFKC').toLowerCase().match(/[a-z]+[款型组版]/gu) || [];
    if (editions(q.text).join() !== editions(hit.sentence).join()) return null;
  }
  const linked = local ? store.factBindings(card)?.filter(f => ['content', 'keyFacts'].includes(f.field)
    && f.text === hit.sentence).flatMap(f => f.refs) ?? null : store.factCandidates(card, hit.sentence);
  const sources = [];
  for (const mid of hit.mids) {
    const row = messages.findByMid(scope, mid);
    if (row?.self && row.read && row.eventKind === 'message' && q.reply?.self && String(q.reply.messageId) === row.mid) continue;
    const ref = sourceRef(messages, scope, row);
    if (!ref || ref.senderId !== q.senderId || ref.id >= q.id || ref.ts >= q.ts) return null;
    const own = readSource(messages, ref);
    if (!own || (linked !== null && !linked.some(r => r.id === ref.id && r.mid === ref.mid && readSource(messages, r)))) return null;
    if (hit.quantity && own.trim().includes('\n') && !exactTableHeader(hit, card, own)) return null;
    if (!local && !hit.quantity && !sources.length && !sameSetting(hit.sentence, own, q)) return null;
    if (!local) sources.push(ref);
    else {
      // Keep the existing verified local adapter's subject lead, but never
      // accept equality obtained by deleting quote marks or splitting lists.
      const lead = q.senderName + '说';
      const text = statementOf(hit.sentence, q.senderName);
      const exact = exactRef(messages, ref, text, own)
        || (text.startsWith(lead) && exactRef(messages, ref, text.slice(lead.length), own));
      if (!exact) return null;
      sources.push(exact);
    }
  }
  if (!sources.length) return null;
  refs.set(hit, sources);
  return hit;
}

function speakerAllowed(card, q, key) {
  if (!q || q.chatKey !== key || !positive(q.id) || !positive(q.ts) || q.self || q.revoked
    || q.eventKind !== 'message' || !/^[1-9]\d*$/u.test(q.senderId) || !person(q.senderName?.trim())
    || (key.startsWith('private:') && key !== 'private:' + q.senderId)) return false;
  return card.participants.includes(q.senderName) && card.participants.every(p => p === q.senderName || p === '机器人');
}

// Public discussions may use a different participant's literal public claim.
// No fallback to a neighbouring participant for personal questions.
function discussionRows(store, key, card, q) {
  return store.db.prepare("SELECT mid,sender_name,text FROM messages WHERE chat_key=? AND self=0 AND state='acked' " +
    "AND event_kind='message' AND length(text)<=1800 AND id<? AND ts BETWEEN ? AND ? ORDER BY ts DESC LIMIT 40")
    .all(key, q.id, card.source.createdAt - 1800000, card.source.createdAt)
    .filter(row => person(row.sender_name) && card.participants.includes(row.sender_name))
    .map(row => ({ mid: row.mid, own: row.text.normalize('NFKC') }));
}

function authorize({ card, q, messages, store, cfg, excluded, discussion }) {
  const at = card.source?.createdAt;
  const key = card.scopeKey;
  const bindings = store.factBindings(card);
  const eligible = ref => ref && ref.chatKey === key && ref.id < q.id && ref.ts < q.ts
    && (discussion || ref.senderId === q.senderId)
    && !isExcludedHistoryTime(excluded, ref.ts)
    && !(key.startsWith('group:') && cfg.blocklist?.[key.slice(6)]?.map(String).includes(ref.senderId));
  if (bindings !== null) {
    return (text, fields) => {
      for (const fact of bindings) {
        if (!fields.includes(fact.field)) continue;
        const bare = fact.text.replace(/[。！!]+$/u, '');
        if (fact.text !== text && bare !== text) continue;
        for (const ref of fact.refs) {
          if (!eligible(ref)) continue;
          const own = readSource(messages, ref);
          if (!own || !safeRecallText(own, cfg)) continue;
          if (factSpan(discussion ? text : statementOf(text, q.senderName), own)) return ref;
        }
      }
      return null;
    };
  }

  // The time window only enumerates possible legacy origins. A whole
  // standalone sentence is required even when the speaker is unambiguous.
  const rows = discussion ? discussionRows(messages, key, card, q)
    : sourceRows(messages, key, q, at, cfg, excluded);
  // Cheap negative prefilter only. sourceRows already holds a normalized
  // body. A positive always re-reads the original row and checks exact spans.
  const cache = new Map();
  return text => {
    const statement = discussion ? text : statementOf(text, q.senderName);
    const literal = statement.replace(/[。！!]+$/u, '').trim().normalize('NFKC');
    if (!literal) return null;
    for (const row of rows) {
      if (row.own != null && !row.own.includes(literal)) continue;
      if (!cache.has(row.mid)) {
        const ref = sourceRef(messages, key, { mid: row.mid });
        const own = eligible(ref) && readSource(messages, ref);
        cache.set(row.mid, own && safeRecallText(own, cfg) ? { ref, own } : null);
      }
      const item = cache.get(row.mid);
      if (!item) continue;
      const exact = exactRef(messages, item.ref, statement, item.own);
      if (exact) return exact;
    }
    return null;
  };
}

function slim(entry, summary, detail, attribution) {
  return { id: entry.id, scopeKey: entry.scopeKey, type: entry.type, summary, content: detail,
    participants: [], keyFacts: [], tags: [], topics: [], entities: [], source: {},
    retrieval: { ...entry.retrieval, ...(attribution ? { attribution } : {}) } };
}

function project(entry, options) {
  const { messages, store, chatKey, cfg, q, evidence, focus, excluded } = options;
  const card = store?.getMemory?.(entry.id);
  if (!fresh(card) || card.scopeKey !== entry.scopeKey || card.updatedAt !== entry.updatedAt || card.summary !== entry.summary
    || (!entry.retrieval?.summaryOnly && signature(card) !== signature(entry))) return null;
  // Authenticated console previews may show explicitly authored background
  // in the selected scope. This is never a substitute for a chat identity.
  if (options.preview && !q && card.scopeKey === chatKey && card.source?.origin === 'manual-console'
    && !card.source.turnIds?.length && !card.source.turnCount && !card.source.sessionIds?.length
    && !card.participants?.length && safeRecallText(card.summary, cfg)) {
    return slim(entry, withoutQuantities(card.summary), '', 'background');
  }
  if (card.scopeKey === 'owner-global' && cfg.livingMemory?.allowGlobal && !card.participants?.some(person)
    && !card.source?.turnIds?.length && safeRecallText(entry.summary, cfg)
    && (entry.retrieval?.attribution === 'background' || chatKey === 'owner-global')) {
    return slim(entry, withoutQuantities(card.summary), '', 'background');
  }
  if (!messages?.db || !q || !store?.factBindings || !entry.scopeKey || entry.scopeKey !== chatKey) return null;
  const at = card.source?.createdAt;
  if (!positive(at) || !positive(q.ts) || !positive(q.id) || q.ts <= at || q.revoked || q.self
    || (chatKey.startsWith('group:') && cfg.blocklist?.[chatKey.slice(6)]?.map(String).includes(q.senderId))
    || q.chatKey !== chatKey || q.eventKind !== 'message' || isExcludedHistoryTime(excluded, at)
    || isExcludedHistoryTime(excluded, q.ts)) return null;
  const group = chatKey.startsWith('group:');
  const discussion = group && entry.retrieval?.attribution === 'discussion';
  if (discussion && (!/^[1-9]\d*$/u.test(q.senderId) || !person(q.senderName?.trim()))) return null;
  if (!discussion && !speakerAllowed(card, q, chatKey)) return null;
  const speaker = group && !discussion ? 'speaker' : '';
  if (evidence?.id === entry.id && entry.retrieval?.corroborated) {
    const pins = refs.get(evidence);
    if (!pins?.length || !projectionValid(messages, chatKey, pins)) return null;
    const item = slim(entry, '', evidence.sentence, speaker);
    refs.set(item, { required: pins });
    return item;
  }
  if (q.reply || !safeRecallText(card.summary, cfg)
    || /本轮点名|卡片摘录|提问者参与过|不得归到提问者|不代表提问者/u.test(card.summary.normalize('NFKC'))) return null;
  const verify = authorize({ card, q, messages, store, cfg, excluded, discussion });
  const required = [];
  const parts = [];
  for (const text of factSentences(card.summary, discussion ? '' : q.senderName)) {
    const ref = verify(text, ['summary']);
    if (!ref) continue;
    parts.push(text);
    required.push(ref);
  }
  let named = focus?.namedFor?.(entry.id) || '';
  if (named) {
    const title = named.match(/「本轮点名：([^」]+)」/u)?.[1];
    const nameRef = title && verify(title, ['label']);
    if (!nameRef) named = '';
    else {
      required.push(nameRef);
      if (parts.join('') !== card.summary) named = '「本轮点名：' + title + '」';
    }
  }
  const excerpt = focus?.excerptFor?.(entry.id) || '';
  const extra = excerpt && verify(excerpt, ['content', 'keyFacts']);
  if (!parts.length && !extra && !named) return null;
  const item = slim(entry, withoutQuantities(parts.join('')), extra ? excerpt : '', discussion ? 'discussion' : speaker);
  refs.set(item, { required, extra, named });
  return item;
}

export function cardProjector(options) {
  let excluded;
  try { excluded = readHistoryExclusions(options.dataDir); } catch { return () => null; }
  const lookup = { ...options, excluded };
  return entry => project(entry, lookup);
}

export function projectCards(entries, options) {
  return entries.length ? entries.map(cardProjector(options)).filter(Boolean) : [];
}

export function projectionCollector() {
  const required = new Map();
  const entries = [];
  return {
    entries,
    excerpt: item => refs.get(item)?.extra ? item.content : '',
    named: item => refs.get(item)?.named || '',
    add(item, attached) {
      const bound = refs.get(item);
      if (bound?.extra && !attached && !item.summary) return false;
      for (const ref of bound?.required || []) required.set(ref.digest, ref);
      if (bound?.extra && attached) required.set(bound.extra.digest, bound.extra);
      entries.push(bound?.extra && !attached ? { ...item, content: '' } : item);
      return true;
    },
    finish(result, messages, key) {
      const pins = [...required.values()];
      if (!projectionValid(messages, key, pins)) return { text: '', entries: [], mode: result.mode };
      if (pins.length) {
        // Shadow mode audits the same facts but the model never saw them.
        // Keep its view revocable without tying a real delivery to the audit.
        if (result.text) Object.defineProperty(result, 'projectionRefs', { value: pins });
        if (result.audit) refs.set(result.audit, { [proof]: pins, messages });
      }
      return result;
    }
  };
}

export function viewCurrent(view, chatKey) {
  const state = refs.get(view);
  return !state || projectionValid(state.messages, chatKey, state[proof]);
}
