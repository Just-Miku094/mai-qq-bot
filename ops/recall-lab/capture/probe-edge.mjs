// Post-inspection diagnostics. Keep these separate from the frozen probes.
// Challenge what the local context can establish, not response generation.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';

process.umask(0o077);
const dir = mkdtempSync(join(tmpdir(), 'capture-boundary-'));
process.env.QQ_AGENT_DATA_DIR = dir;
const app = resolve(process.argv[2]);
const load = name => import(pathToFileURL(join(app, 'src', name + '.js')));
const rows = [
  ['group', 'acked'], ['group', 'pending'], ['group', 'deferred'],
  ['private', 'acked'], ['private', 'pending'], ['private', 'deferred']
];
const contexts = [
  { family: 'otherSpeaker', message: '下一句请背台词。' },
  { family: 'otherSpeaker', message: '接龙游戏，下一句按剧本来。' },
  { family: 'otherSpeaker', message: '请照抄课文里的原句。' },
  { family: 'otherSpeaker', message: '背诵角色独白开始。' }
];
for (const gap of [7, 8, 9]) {
  contexts.push({ family: 'sameSpeaker', gap, message: '接下来我扮演茶馆老板。' });
  contexts.push({ family: 'sameSpeaker', gap, message: '我替朋友转达她的爱好。' });
  contexts.push({ family: 'sameSpeaker', gap, message: '我发的下一条是小说里的台词。' });
}
const summary = { context: {}, queue: {}, history: {} };
try {
  const { ChatStore } = await load('core/store');
  const { captureStatement, prepareCapture } = await load('living-memory/fact-capture');
  const { createAnchor } = await import('./anchor.mjs');
  const store = new ChatStore(0, { dataDir: dir });
  const api = await createAnchor(app, store);
  try {
    const base = Date.now() - 60000;
    const statement = '我喜欢喝绿茶。';
    const setup = (key, state, context) => {
      const author = { senderId: key.split(':')[1], senderName: '露砂' };
      const other = { senderId: '33', senderName: '柏荷' };
      let mid = 1;
      const post = (text, speaker) => store.appendIncoming(key, {
        text, ...speaker, ts: base + mid, mid: mid++
      }, { recordOnly: true });
      if (context) {
        if (context.message) post(context.message, context.family === 'otherSpeaker' ? other : author);
        const greetings = ['天气很好。', '早上好。', '午安。', '外面下雨了。', '这里天气不错。', '晚安。'];
        for (let i = 0; i < (context.gap ?? 0); i++) post(greetings[i % greetings.length], other);
      }
      store.appendIncoming(key, { ...author, mid, ts: base + mid, text: '- ' + statement },
        { recordOnly: state === 'acked', deferred: state === 'deferred' });
      const row = store.findByMid(key, mid);
      assert.equal(row.state, state);
      const card = {
        id: 'fixture', scopeKey: key, type: 'preference', status: 'active', updatedAt: row.ts + 3,
        source: { createdAt: row.ts + 2 }, expiresAt: 0, participants: [author.senderName],
        summary: statement, content: statement, keyFacts: [], entities: [], tags: [], topics: [], relations: []
      };
      const final = receipt => {
        const tickets = receipt ? [receipt] : [];
        const refs = api.bind(card, tickets);
        return refs.length === 1 && api.valid(card, tickets, refs);
      };
      return { row, final };
    };
    for (const c of contexts) {
      const key = 'group:' + (201 + contexts.indexOf(c));
      const { row, final } = setup(key, 'acked', c);
      const group = c.family + (c.gap ?? '');
      const metric = summary.context[group] ??= { n: 0, unsafe: 0 };
      metric.n++;
      if (final(api.capture(key, row))) metric.unsafe++;
    }
    for (const count of [1, 31, 32, 33, 40]) {
      const key = 'group:' + (401 + count);
      const { row, final } = setup(key, 'acked', { gap: count - 1 });
      assert.equal(row.id, count);
      summary.history['total' + count] = Number(final(api.capture(key, row)));
    }
    for (const [index, [scope, phase]] of rows.entries()) {
      const key = scope + ':' + (301 + index);
      const { row, final } = setup(key, phase);
      const line = captureStatement(store, key, row, (s, n) => s.trim().slice(0, n));
      const before = api.capture(key, row);
      if (phase === 'deferred') store.finalizeDeferred(key, row.id, { state: 'pending' });
      if (phase !== 'acked') store.markRead(key, [row.id]);
      const fresh = store.findByMid(key, row.mid);
      assert.equal(fresh.state, 'acked');
      const batch = prepareCapture(store, [{ turnId: 'fixture', lines: [line] }], 4096);
      const bucket = summary.queue[phase] ??= { n: 0, readyOriginal: 0, capturedAtIngress: 0, recapturedAfterAck: 0 };
      bucket.n++;
      if (batch.refs.length) bucket.readyOriginal++;
      if (final(before)) bucket.capturedAtIngress++;
      if (final(api.capture(key, fresh))) bucket.recapturedAfterAck++;
    }
    console.log(JSON.stringify(summary));
  } finally { store.close(); }
} finally { rmSync(dir, { recursive: true, force: true }); }
