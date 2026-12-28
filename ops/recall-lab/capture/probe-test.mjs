// Source-binding probes only. A successful process can still report false acceptances.
// Each case has one source; context belongs to the same author outside that batch.
// No projection, model calls, chat traffic or historical input.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { cases } from './probe-cases.mjs';

process.umask(0o077);
const root = mkdtempSync(join(tmpdir(), 'blind-capture-'));
process.env.QQ_AGENT_DATA_DIR = root;

const tally = () => ({ n: 0, positive: 0, negative: 0, originalYes: 0, originalWrong: 0,
  bound: 0, validYes: 0, validWrong: 0, cancelled: 0 });
const totals = { all: tally(), group: tally(), private: tally(), byFamily: {} };
const app = resolve(process.argv[2]);
const load = name => import(pathToFileURL(join(app, 'src', name + '.js')));
const clean = (s, n) => String(s ?? '').trim().replace(/\s+/g, ' ').slice(0, n);
const order = process.argv.includes('--reverse') ? [...cases].reverse() : cases;

try {
  const { ChatStore } = await load('core/store');
  const { captureStatement, prepareCapture } = await load('living-memory/fact-capture');
  const { factSources, factLinks } = await load('living-memory/fact-match');
  const { markRecalled } = await load('console/recall-sync');
  const { createAnchor } = await import('./anchor.mjs');
  const store = new ChatStore(0, { dataDir: root });
  try {
    const api = await createAnchor(app, store);
    const base = Date.now() - 60000;
    for (const kind of ['group', 'private']) {
      for (const c of order) {
        const m = c.mutation;
        const id = String(101 + cases.indexOf(c));
        const key = kind + ':' + id;
        const sid = kind === 'private' ? id : '23';
        const author = { senderId: sid, senderName: '露砂' };
        const post = (mid, text, ts) => store.appendIncoming(key, { mid, text, ts, ...author },
          { recordOnly: true });
        if (c.before) post(1, c.before, base - 1000);
        // Assistant receipts are globally de-duplicated. Give the private self-message a distinct ID.
        const mid = kind === 'private' && m === 'assistant' ? 5 : 2;
        const msg = { mid, text: c.text, ts: base, ...author };
        if (m === 'unknown') msg.senderId = '';
        if (m === 'assistant') store.appendSelf(key, msg);
        else store.appendIncoming(key, msg, { recordOnly: m !== 'unacknowledged' });
        if (m === 'alreadyRecalled') markRecalled(store, key, mid);
        const row = store.findByMid(key, mid);
        assert(row && row.ts === base);
        const line = captureStatement(store, key, row, clean);
        const ticket = api.capture(key, row);
        if (c.later) post(3, c.later, base + 1);
        const card = {
          id: 'fixture', scopeKey: key, type: 'preference', status: 'active', updatedAt: base + 3,
          source: { createdAt: base + 2 }, expiresAt: 0, participants: [author.senderName],
          summary: c.claim, content: c.claim, keyFacts: [], entities: [], tags: [], topics: [], relations: []
        };
        if (m === 'otherScope') card.scopeKey = kind + ':99';
        if (m === 'crossDomain') card.scopeKey = (kind === 'group' ? 'private:' : 'group:') + id;
        if (m === 'missingParticipant') card.participants = [];
        if (m === 'differentParticipant') card.participants = ['雁舟'];
        if (m === 'twoPeople') card.participants.push('雁舟');
        if (m === 'expired') card.expiresAt = base + 4;
        const rows = line ? [{ turnId: 'recorded', lines: [line] }] : [];
        const sources = prepareCapture(store, rows, 4096).refs;
        const a = factSources(card, { messageStore: store, sourceRefs: sources });
        const original = factLinks(card, a, store).some(r => !r.candidate && r.field === 'summary');
        const tickets = ticket ? [ticket] : [];
        const refs = api.bind(card, tickets);
        assert(Array.isArray(refs) && refs.length <= 1);
        const bound = refs.length === 1;
        if (c.late) post(4, c.late, base + 1000);
        if (m === 'lateRecall') markRecalled(store, key, mid);
        if (m === 'lateEdit') store.updateByMid(key, mid, { text: '- 我喜欢喝花茶。' });
        if (m === 'lateCardChange') card.content = '我喜欢喝红茶。';
        if (m === 'lateVersion') card.updatedAt++;
        if (m === 'lateRetirement') card.status = 'archived';
        const valid = bound && api.valid(card, tickets, refs);
        assert.equal(typeof valid, 'boolean');
        for (const bag of [totals.all, totals[kind], totals.byFamily[c.family] ??= tally()]) {
          bag.n++;
          bag[c.ok ? 'positive' : 'negative']++;
          if (original) bag[c.ok ? 'originalYes' : 'originalWrong']++;
          if (bound) bag.bound++;
          if (valid) bag[c.ok ? 'validYes' : 'validWrong']++;
          if (bound && !valid) bag.cancelled++;
        }
      }
    }
    assert.equal(totals.all.n, 168);
    assert.equal(totals.all.positive, 28);
    totals.byFamily = Object.fromEntries(Object.entries(totals.byFamily).sort(([x], [y]) => x.localeCompare(y)));
    console.log(JSON.stringify(totals));
  } finally { store.close(); }
} finally { rmSync(root, { recursive: true, force: true }); }
