// Separate, post-inspection controls for the unchanged application.
// Supply a synthetic card and assume it has already been selected. No ranking,
// model prompt or delivery is exercised. Projection means eligibility only.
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
const totals = {};
try {
  const { ChatStore } = await load('core/store');
  const { captureStatement, prepareCapture, storeCapturedCard } = await load('living-memory/fact-capture');
  const { LivingMemoryService } = await load('living-memory/service');
  const { cardProjector, projectionCollector } = await load('living-memory/fact-projection');
  const { markRecalled } = await load('console/recall-sync');
  const messages = new ChatStore(0, { dataDir: dir });
  const service = new LivingMemoryService({ file: join(dir, 'cards.db'), embedder: { ready: () => false } });
  try {
    const base = Date.now() - 60000;
    const text = '我喜欢喝绿茶。';
    for (const scope of ['group', 'private']) {
      for (const c of order) {
        const id = String(501 + control.indexOf(c));
        const key = scope + ':' + id;
        const person = { senderId: id, senderName: '露砂' };
        const post = (mid, value, reply) => messages.appendIncoming(key, {
          mid, text: value, ts: base + 100 * mid, ...person, reply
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
        const q = post(5, '我之前提过自己喜欢喝什么？');
        const project = cardProjector({ store: service.store, messages, dataDir: dir, chatKey: key, cfg: {}, q });
        const item = project(card);
        const collector = projectionCollector();
        if (item) collector.add(item, false);
        const view = collector.finish({ text: item?.summary || '', entries: collector.entries }, messages, key);
        const eligible = Boolean(view.text === text && view.projectionRefs?.length);
        const metric = totals[c.family] ??= { n: 0, bound: 0, eligible: 0 };
        metric.n++;
        if (bound) metric.bound++;
        if (eligible) metric.eligible++;
        if (c.ok || c.reply || c.recall) assert.equal(eligible, !!c.ok);
      }
    }
    console.log(JSON.stringify(Object.fromEntries(Object.entries(totals).sort(([x],[y]) => x.localeCompare(y)))));
  } finally { service.close(); messages.close(); }
} finally { rmSync(dir, { recursive: true, force: true }); }
