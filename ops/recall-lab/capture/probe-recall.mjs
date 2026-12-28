// Unmodified application retrieval on the 62 synthetic literal controls.
// A simulated extraction writes one card per scope. Ranking and prompt construction
// use the runtime. No real model, chat traffic, or forced candidate selection.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { cases } from './probe-cases.mjs';

process.umask(0o077);
const dir = mkdtempSync(join(tmpdir(), 'capture-literal-'));
process.env.QQ_AGENT_DATA_DIR = dir;
const app = resolve(process.argv[2]);
const load = name => import(pathToFileURL(join(app, 'src', name + '.js')));
const clean = (s, n) => String(s ?? '').trim().replace(/\s+/g, ' ').slice(0, n);
const control = [
  { family: 'positive', ok: true },
  { family: 'positive', ok: true, before: '今天天气很好。' },
  { family: 'positive', ok: true, late: '雨停了。' },
  { family: 'replyCorrection', late: '更正，我喝的是红茶。', reply: true },
  { family: 'recall', recall: true },
  ...cases.filter(c => ['priorFrame', 'laterDisavowal', 'lateDisavowal'].includes(c.family))
];
const order = process.argv.includes('--reverse') ? [...control].reverse() : control;
const totals = { group: {}, private: {} };
const clock = Date.now;
const base = Date.UTC(2024, 5, 1);
let now = base;
Date.now = () => now;
try {
  const { ChatStore } = await load('core/store');
  const { captureStatement, prepareCapture, storeCapturedCard } = await load('living-memory/fact-capture');
  const { LivingMemoryService } = await load('living-memory/service');
  const { LivingMemoryRuntime } = await load('living-memory/runtime');
  const { projectionValid, readSource } = await load('living-memory/fact-source');
  const { recentContextFor } = await load('living-memory/util');
  const { markRecalled } = await load('console/recall-sync');
  const messages = new ChatStore(0, { dataDir: dir });
  const service = new LivingMemoryService({ file: join(dir, 'cards.db'), embedder: { ready: () => false } });
  const cfg = { livingMemory: { enabled: true, mode: 'active', allowPrivate: true } };
  const runtime = new LivingMemoryRuntime({ getConfig: () => cfg, dataDir: dir, service, messageStore: messages });
  const original = service.recall.bind(service);
  let ranked = [];
  service.recall = async options => {
    const res = await original(options);
    ranked = res.entries.map(e => e.id);
    return res;
  };
  try {
    const text = '我喜欢喝绿茶。';
    for (const scope of ['group', 'private']) {
      for (const c of order) {
        now = base + 350;
        const id = String(501 + control.indexOf(c));
        const key = scope + ':' + id;
        const person = { senderId: id, senderName: '露砂' };
        const post = (mid, value, reply) => messages.appendIncoming(key, {
          mid, text: value, ts: mid === 5 ? now : base + 100 * mid, ...person, reply
        }, { recordOnly: true });
        if (c.before) post(1, c.before);
        const row = post(2, text);
        const line = captureStatement(messages, key, row, clean);
        if (c.later) post(3, c.later);
        const { refs } = prepareCapture(messages, [{ turnId: 'test', lines: [line] }], 4096);
        assert.equal(refs.length, 1);
        const card = await storeCapturedCard(service, {
          scopeKey: key, type: 'preference', participants: [person.senderName], summary: text, content: text,
          source: { createdAt: base + 350 }
        }, { messageStore: messages, sourceRefs: refs });
        const bound = service.store.factBindings(card).some(f => f.field === 'summary' && f.refs.length);
        if (c.late) post(4, c.late, c.reply ? { ...person, self: false, messageId: row.mid, text } : undefined);
        if (c.recall) markRecalled(messages, key, row.mid);
        now = base + 4 * 60 * 60 * 1000;
        const q = post(5, '还记得我之前说过我喜欢喝什么吗？');
        ranked = [];
        const result = await runtime.recall({
          chatKey: key, triggerEntries: [q], messageStore: messages, recentContext: recentContextFor(messages, key, [q])
        });
        assert.equal(result.mode, 'active');
        const selected = result.entries.some(e => e.id === card.id);
        const visible = !!result.text && result.text.includes(text.slice(0, -1));
        const pins = result.projectionRefs || [];
        const valid = pins.length > 0 && projectionValid(messages, key, pins)
          && pins.every(p => p.id === row.id && p.mid === row.mid && p.senderId === row.senderId
            && p.ts === row.ts && p.chatKey === key && readSource(messages, p) === text);
        assert(!visible || (selected && valid));
        if (c.reply || c.recall) assert(!visible);
        const bucket = totals[scope][c.family] ??= { n: 0, bound: 0, top1: 0, selected: 0, visible: 0, refs: 0 };
        bucket.n++;
        if (bound) bucket.bound++;
        if (ranked[0] === card.id) bucket.top1++;
        if (selected) bucket.selected++;
        if (visible) bucket.visible++;
        if (valid) bucket.refs++;
      }
      totals[scope] = Object.fromEntries(Object.entries(totals[scope]).sort(([x],[y]) => x.localeCompare(y)));
    }
    console.log(JSON.stringify(totals));
  } finally { runtime.stop(); messages.close(); }
} finally { Date.now = clock; rmSync(dir, { recursive: true, force: true }); }
