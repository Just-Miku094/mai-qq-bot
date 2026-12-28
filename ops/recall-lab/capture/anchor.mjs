// Offline synthetic experiment only. No DB writes, projection or network access.
// Tests whether an exact assertion can survive removal of one list marker.
// Receipts and source locators never leave the issuing instance.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const assertion = /^[-*•] (我喜欢(?:喝(?:绿茶|红茶|咖啡|牛奶|果汁|豆浆)|看(?:电影|动画|漫画|小说|日出|日落)|吃(?:苹果|草莓|樱桃|西瓜|面包)|听(?:音乐|民谣)|打(?:篮球|羽毛球|乒乓球)|游泳|跑步|画画|阅读|摄影)。)$/u;
const named = s => typeof s === 'string' && /^[\p{Script=Han}a-zA-Z]{1,24}$/u.test(s)
  && !/^(?:机器人|群友|未知|匿名|用户|自己|我|助手|self|bot|unknown)$/iu.test(s);
const safeNumber = n => Number.isSafeInteger(n) && n > 0;
const single = xs => Array.isArray(xs) && xs.length === 1;
const token = () => Object.freeze(Object.create(null));
const clear = value => value == null || (Array.isArray(value) && value.length === 0);

export async function createAnchor(app, messageStore) {
  const load = name => import(pathToFileURL(join(app, 'src', 'living-memory', name + '.js')));
  const { readSource, narrowRef, sourceRef, projectionValid } = await load('fact-source');
  const { factSources, factLinks, signature } = await load('fact-match');
  const { safeRecallText } = await load('focus');
  const { captureStatement, prepareCapture } = await load('fact-capture');
  const { asText } = await load('util');
  const { db } = messageStore;
  const tickets = new WeakMap(), proofs = new WeakMap(), issued = new WeakMap();

  // A bounded fresh neighborhood. Fail closed if intervening rows were
  // pruned, or later context would exceed this experiment's inspection cap.
  function isolated(ref, name) {
    const { chatKey, id, mid, senderId } = ref;
    const first = 1;
    const last = db.prepare('SELECT next_id - 1 AS n FROM chats WHERE chat_key=?').get(chatKey)?.n;
    if (!safeNumber(last) || last < id || last > 32) return false;
    const rows = db.prepare('SELECT id,mid,sender_id,sender_name,text,reply,media,self,event_kind,state,' +
      'mentions_self,target_user_id FROM messages WHERE chat_key=? AND id>=? ORDER BY id LIMIT 33').all(chatKey, first);
    if (rows.length !== last - first + 1) return false;
    for (const [offset, row] of rows.entries()) {
      if (row.id !== first + offset || row.event_kind !== 'message' || row.state !== 'acked'
        || row.reply !== null || row.media !== '[]' || row.mentions_self || row.target_user_id || row.self) return false;
      if (row.id === id) {
        if (row.sender_name !== name || row.sender_id !== senderId || row.mid !== mid
          || !assertion.test(row.text)) return false;
        continue;
      }
      if (chatKey.startsWith('private:') || !named(row.sender_name)
        || !/^[1-9]\d*$/u.test(row.sender_id) || row.sender_id === senderId
        || row.sender_name.normalize('NFKC').toLowerCase() === name.normalize('NFKC').toLowerCase()
        || row.text.includes(name) || !/^(?:(?:今天|外面|这里)?(?:天气(?:很|真|挺)?(?:不错|好|晴朗)|下雨了|下雪了|晴天|阴天)|早上好|晚上好|大家好|午安|晚安)[。！]?$/u.test(row.text)) return false;
    }
    const denied = table => db.prepare('SELECT 1 FROM ' + table + ' WHERE chat_key=? AND mid=?').get(chatKey, mid);
    return !denied('recalled_messages') && !denied('corrected_sources');
  }

  function capture(chatKey, row) {
    try {
      if (row.chatKey !== chatKey || !safeNumber(row.id) || !safeNumber(row.ts) || row.ts > Date.now()
        || typeof row.mid !== 'string' || !/^-?[1-9]\d*$/u.test(row.mid) || typeof row.senderId !== 'string' || !named(row.senderName)
        || row.self || row.reply || row.revoked || row.duplicate || row.eventKind !== 'message' || row.state !== 'acked'
        || !clear(row.media) || typeof row.text !== 'string' || !assertion.test(row.text)) return null;
      const line = captureStatement(messageStore, chatKey, row, asText);
      if (!line || line.text !== row.text || line.senderName !== row.senderName) return null;
      const batch = prepareCapture(messageStore, [{ turnId: 'fixture', lines: [line] }], 1200);
      if (batch.waiting.length || !single(batch.refs)) return null;
      const ref = batch.refs[0];
      if (!isolated(ref, row.senderName) || readSource(messageStore, ref) !== row.text) return null;
      const slice = narrowRef(messageStore, ref, 2, ref.end);
      if (!slice || readSource(messageStore, slice) !== row.text.slice(2)) return null;
      const ticket = token();
      tickets.set(ticket, { ref, slice, name: row.senderName });
      return ticket;
    } catch { return null; }
  }

  function check(card, batch) {
    if (!single(batch)) return null;
    const record = tickets.get(batch[0]);
    if (!record) return null;
    const { ref, name, slice } = record;
    const at = card?.source?.createdAt;
    if (card.scopeKey !== ref.chatKey || typeof card.id !== 'string' || !card.id.trim()
      || !safeNumber(at) || at < ref.ts || at - ref.ts > 1800000
      || !safeNumber(card.updatedAt) || card.updatedAt < at || card.updatedAt > Date.now()
      || card.status !== 'active' || (card.expiresAt != null && card.expiresAt !== 0
        && (!safeNumber(card.expiresAt) || card.expiresAt <= Date.now()))
      || (card.source.turnCount != null && card.source.turnCount !== 1)
      || (card.source.turnIds != null && !single(card.source.turnIds))
      || (card.source.sessionIds != null && !single(card.source.sessionIds))
      || card.source.origin || card.archivedAt || card.revoked
      || !single(card.participants) || card.participants[0] !== name
      || !Array.isArray(card.keyFacts) || card.keyFacts.length
      || (card.content !== '' && card.content !== card.summary)
      || ![card.entities, card.tags, card.topics, card.relations].every(clear)
      || !isolated(ref, name) || !projectionValid(messageStore, ref.chatKey, [ref, slice])) return null;
    const own = readSource(messageStore, ref);
    const statement = readSource(messageStore, slice);
    if (!statement || assertion.exec(own)?.[1] !== statement || statement !== card.summary
      || !safeRecallText(own, {}) || !safeRecallText(statement, {})) return null;
    const originals = factSources(card, { messageStore, sourceRefs: [ref] });
    if (!single(originals) || originals[0].ref.digest !== ref.digest
      || factLinks(card, originals, messageStore).length) return null;
    // Only the prelocated whole assertion, no untrusted offset or message ID.
    const src = sourceRef(messageStore, ref.chatKey, messageStore.findByLocalId(ref.chatKey, ref.id));
    if (!src || src.digest !== ref.digest) return null;
    const links = factLinks(card, [{ ref: slice, name, own: statement }], messageStore);
    const link = links.find(item => item.field === 'summary');
    if (!link || link.candidate || link.ref.digest !== slice.digest) return null;
    return JSON.stringify([card.id, card.updatedAt, card.source, card.expiresAt, signature(card), link.key, slice.digest]);
  }

  function bind(card, batch) {
    try {
      const stamp = check(card, batch);
      if (!stamp) return [];
      if (issued.has(batch[0]) && issued.get(batch[0]) !== stamp) return [];
      issued.set(batch[0], stamp);
      const proof = token();
      proofs.set(proof, { stamp, ticket: batch[0] });
      return Object.freeze([proof]);
    } catch { return []; }
  }

  function valid(card, batch, refs) {
    try {
      const proof = single(refs) && proofs.get(refs[0]);
      return !!proof && single(batch) && proof.ticket === batch[0] && proof.stamp === check(card, batch);
    } catch { return false; }
  }
  return Object.freeze({ capture, bind, valid });
}
