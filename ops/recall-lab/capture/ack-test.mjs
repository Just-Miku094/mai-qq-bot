// Offline queue experiment. All data are synthetic. No runtime changes or delivery.
// Compare direct locator capture while still pending with one post-ACK attempt.
// This test observes versions at checkpoints, not intervening changes undone
// before the next read. No durable version log or application timer is added.
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { createAnchor } from './anchor.mjs';

process.umask(0o077);
const app = resolve(process.argv[2]);
const load = name => import(pathToFileURL(join(app, 'src', name + '.js')));
const { ChatStore } = await load('core/store');
const { asText } = await load('living-memory/util');
const { captureStatement, prepareCapture } = await load('living-memory/fact-capture');
const { readSource, sourceRef, projectionValid, registerSourceContext } = await load('living-memory/fact-source');
const { markRecalled } = await load('console/recall-sync');
const reverse = process.argv.includes('--reverse');
const order = xs => reverse ? xs.slice().reverse() : xs;
const interval = 60000;
const one = list => Array.isArray(list) && list.length === 1;
const token = () => Object.freeze(Object.create(null));

function bridge(store, locator, now) {
  const waiting = new WeakMap(), bound = new WeakMap();
  const seen = new Set();
  const current = store.db.prepare(
    'SELECT id,chat_key,mid,ts,sender_id,sender_name,text,reply,media,self,event_kind,mentions_self,target_user_id ' +
    'FROM messages WHERE chat_key=? AND id=?');
  function begin(key, row) {
    try {
      if (key !== row.chatKey || !['pending', 'deferred', 'leased'].includes(row.state)
        || row.self || row.duplicate || row.eventKind !== 'message') return null;
      const base = current.get(key, row.id);
      if (!base || base.reply !== null || base.media !== '[]' || base.mentions_self || base.target_user_id
        || base.sender_name !== row.senderName || base.text !== row.text) return null;
      const ref = sourceRef(store, key, row);
      if (!ref || seen.has(ref.digest) || readSource(store, ref, { acked: false }) !== row.text) return null;
      const line = captureStatement(store, key, row, asText);
      if (!line || line.text !== row.text || line.senderName !== row.senderName) return null;
      const prepare = prepareCapture(store, [{ turnId: 'fixture', lines: [line] }], 1200);
      if (!one(prepare.waiting) || !prepare.waiting[0].waited || prepare.refs.length || prepare.visible.length) return null;
      const ticket = token();
      waiting.set(ticket, { base, ref, turns: prepare.waiting, line, at: now() });
      seen.add(ref.digest);
      return ticket;
    } catch { return null; }
  }

  function fresh(record) {
    const { base, ref } = record;
    return projectionValid(store, ref.chatKey, [ref])
      && readSource(store, ref) === base.text
      && isDeepStrictEqual(current.get(ref.chatKey, ref.id), base);
  }

  function settle(ticket, card) {
    try {
      const record = waiting.get(ticket);
      if (!record) return null;
      waiting.delete(ticket);
      const { ref, turns, at, line } = record;
      const elapsed = now() - at;
      if (!Number.isSafeInteger(elapsed) || elapsed < 0 || elapsed > interval || card.scopeKey !== ref.chatKey) return null;
      const { visible, refs, waiting: again } = prepareCapture(store, turns, 1200);
      if (again.length || !one(visible) || !one(visible[0].lines) || visible[0].lines[0] !== line
        || !one(refs) || !isDeepStrictEqual(refs[0], ref) || !fresh(record)) return null;
      const row = store.findByLocalId(ref.chatKey, ref.id);
      if (!row || row.state !== 'acked' || !isDeepStrictEqual(sourceRef(store, ref.chatKey, row), ref)) return null;
      const item = locator.capture(ref.chatKey, row);
      if (!item) return null;
      const proof = locator.bind(card, [item]);
      if (!one(proof) || !locator.valid(card, [item], proof) || !fresh(record)) return null;
      const result = token();
      bound.set(result, { item, proof, record });
      return result;
    } catch { return null; }
  }

  function valid(result, card) {
    try {
      const entry = bound.get(result);
      if (!entry) return false;
      const ok = fresh(entry.record) && locator.valid(card, [entry.item], entry.proof);
      if (!ok) bound.delete(result);
      return ok;
    } catch {
      bound.delete(result);
      return false;
    }
  }
  return { begin, settle, valid };
}

const yes = ['pending', 'deferred', 'leased', 'deferredThenPending', 'sameMidOtherScope', 'unrelated', 'atDeadline'];
const no = ['noAck', 'notReleased', 'leasedNoAck', 'lateAck', 'clockWentBack', 'recalled', 'leasedRecall',
  'recallPrunedReplay', 'droppedReplaced', 'senderSwap', 'senderRename', 'versionChanged', 'deferredRewrite',
  'headerAdded', 'mediaAdded', 'scopeSwap', 'moved', 'denied', 'newCorrection', 'policyChanged'];
const after = ['postRecall', 'postCorrection', 'postEdit', 'postVersion'];

async function scenario(kind, name, expected) {
  const root = mkdtempSync(join(tmpdir(), 'locator-ack-'));
  let store;
  try {
    store = new ChatStore(0, { dataDir: root });
    let cfg = {};
    registerSourceContext(store, { dataDir: root, getConfig: () => cfg });
    const locator = await createAnchor(app, store);
    let elapsed = 0;
    const gate = bridge(store, locator, () => elapsed);
    const key = kind === 'group' ? 'group:14' : 'private:21';
    const other = kind === 'group' ? 'private:21' : 'group:14';
    const ts = Date.now() - 2000;
    const sentence = '我喜欢喝绿茶。';
    const input = { mid: '41', senderName: '沐雪', senderId: '21', text: '- ' + sentence, ts };
    const card = { id: 'candidate', type: 'preference', scopeKey: key, summary: sentence, content: sentence,
      participants: [input.senderName], keyFacts: [], status: 'active', updatedAt: ts + 10, source: { createdAt: ts + 5 } };
    const deferred = ['deferred', 'notReleased', 'deferredThenPending', 'deferredRewrite', 'droppedReplaced',
      'headerAdded', 'mediaAdded', 'denied'].includes(name);
    store.appendIncoming(key, input, { deferred, recordOnly: deferred && name !== 'deferredThenPending' });
    const leased = ['leased', 'leasedNoAck', 'leasedRecall'].includes(name);
    const lease = leased ? store.claimUnread(key) : null;
    if (leased) assert(lease?.id);
    const row = store.findByMid(key, input.mid);
    assert.equal(row.state, deferred ? 'deferred' : leased ? 'leased' : 'pending');
    assert.equal(locator.capture(key, row), null);
    const ticket = gate.begin(key, row);
    assert(ticket);
    assert.equal(JSON.stringify(ticket), '{}');
    assert.equal(gate.begin(key, row), null);
    assert.equal(gate.settle({ ...ticket }, card), null);

    const recall = () => markRecalled(store, key, input.mid);
    const correction = () => store.appendIncoming(key, { ...input, mid: '42', ts: ts + 1,
      text: '更正，我不喝绿茶。' }, { recordOnly: true });
    const update = statement => assert.equal(store.db.prepare(
      'UPDATE messages SET ' + statement + ' WHERE chat_key=? AND id=?').run(key, row.id).changes, 1);
    const edit = () => update("text='- 我喜欢喝红茶。'");
    const rewrite = () => { card.content = card.summary = '我喜欢喝红茶。'; };
    elapsed = 25;
    switch (name) {
      case 'lateAck': elapsed = interval + 1; break;
      case 'atDeadline': elapsed = interval; break;
      case 'clockWentBack': elapsed = -1; break;
      case 'recalled':
      case 'leasedRecall': recall(); break;
      case 'recallPrunedReplay':
        recall();
        store.db.exec("DELETE FROM messages WHERE event_kind='recalled'");
        assert(store.appendIncoming(key, input, { recordOnly: true }).duplicate);
        break;
      case 'droppedReplaced':
        assert(store.dropDeferredMessage(key, row.id));
        assert.notEqual(store.appendIncoming(key, input, { recordOnly: true }).id, row.id);
        break;
      case 'senderSwap': update("sender_id='22'"); break;
      case 'senderRename': update("sender_name='平秋'"); card.participants = ['平秋']; break;
      case 'versionChanged': update('ts=ts+1'); break;
      case 'deferredRewrite':
        assert(store.updateDeferredMessage(key, row.id, { text: '- 我喜欢喝红茶。' }));
        rewrite();
        break;
      case 'headerAdded':
        assert(store.updateDeferredMessage(key, row.id, { text: input.text, reply: { messageId: '77' } }));
        break;
      case 'mediaAdded':
        assert(store.updateDeferredMessage(key, row.id, { text: input.text, media: [{ type: 'image' }] }));
        break;
      case 'scopeSwap':
        store.appendIncoming(other, input, { recordOnly: true });
        card.scopeKey = other;
        break;
      case 'moved':
        store.db.prepare('DELETE FROM messages WHERE chat_key=?').run(key);
        store.appendIncoming(other, input, { recordOnly: true });
        break;
      case 'denied': assert(store.dropDeferredMessage(key, row.id)); break;
      case 'policyChanged': cfg = { store: { blacklistKeywords: ['绿茶'] } }; break;
      case 'newCorrection': correction(); break;
      case 'sameMidOtherScope':
        store.appendIncoming(other, input, { recordOnly: true });
        markRecalled(store, other, input.mid);
        break;
      case 'unrelated':
        store.appendIncoming(kind === 'group' ? key : 'private:22',
          { ...input, mid: '42', senderName: '晓林', senderId: '22', text: '今天下雨了。' }, { recordOnly: true });
        break;
    }

    if (!['noAck', 'leasedNoAck', 'notReleased'].includes(name)) {
      if (deferred && !['droppedReplaced', 'denied'].includes(name)) {
        assert.equal(store.finalizeDeferred(key, row.id), name === 'deferredThenPending' ? 'pending' : 'acked');
      }
      if (lease) store.ackLease(lease.id);
      if (store.findByLocalId(key, row.id)?.state === 'pending') store.ackLease(store.claimUnread(key).id);
    }
    const result = gate.settle(ticket, card);
    if (name === 'notReleased') store.finalizeDeferred(key, row.id);
    if (name === 'noAck') store.ackLease(store.claimUnread(key).id);
    if (name === 'leasedNoAck') store.ackLease(lease.id);
    assert.equal(gate.settle(ticket, card), null);
    assert.equal(!!result, expected);
    assert.equal(gate.valid(result, card), expected);
    if (result) assert.equal(JSON.stringify(result), '{}');
    if (after.includes(name)) {
      if (name === 'postRecall') recall();
      if (name === 'postCorrection') correction();
      if (name === 'postEdit') { edit(); rewrite(); }
      if (name === 'postVersion') card.updatedAt++;
      assert(!gate.valid(result, card));
    }
  } finally {
    try { store?.close(); } finally { rmSync(root, { recursive: true, force: true }); }
  }
}

const totals = {};
for (const scope of order(['group', 'private'])) {
  const score = { cases: 0, earlyDenied: 0, confirmed: 0, denied: 0, invalidated: 0, replayDenied: 0 };
  for (const name of order([...yes, ...no, ...after])) {
    await scenario(scope, name, !no.includes(name));
    score.cases++;
    score.earlyDenied++;
    score.replayDenied++;
    if (yes.includes(name)) score.confirmed++;
    if (no.includes(name)) score.denied++;
    if (after.includes(name)) score.invalidated++;
  }
  totals[scope] = score;
}
console.log(JSON.stringify({ group: totals.group, private: totals.private }));
