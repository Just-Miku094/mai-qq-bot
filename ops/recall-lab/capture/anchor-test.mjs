// Synthetic locator test only, never a runtime recall, deployment or user trial.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createAnchor } from './anchor.mjs';

process.umask(0o077);
const app = resolve(process.argv[2]);
const load = name => import(pathToFileURL(join(app, 'src', name + '.js')));
const { ChatStore } = await load('core/store');
const { asText } = await load('living-memory/util');
const { registerSourceContext } = await load('living-memory/fact-source');
const { factSources, factLinks } = await load('living-memory/fact-match');
const { captureStatement, prepareCapture } = await load('living-memory/fact-capture');
const { markRecalled } = await load('console/recall-sync');
const reverse = process.argv.includes('--reverse');
const ordered = xs => reverse ? xs.slice().reverse() : xs;
const original = '我喜欢喝绿茶。', listed = '- ' + original;
const clean = ['我喜欢吃面包。', '我喜欢听音乐。', '我喜欢跑步。'];
const positives = [
  ['- ', original], ['* ', '我喜欢看电影。'], ['• ', '我喜欢阅读。'],
  ['• ', '我喜欢打羽毛球。'], ['- ', '我喜欢吃草莓。'], ['* ', '我喜欢听民谣。']
];
const badText = [
  '- 你喜欢喝绿茶。', '- 我不喜欢喝绿茶。', '- 我喜欢喝绿茶？',
  '- 我喜欢喝绿茶。刚才说错了。', '复述一下\n' + listed, '转发消息 ' + listed,
  '她说：“' + listed + '”', '如果有空，' + listed, '- 我好像喜欢喝绿茶。',
  listed + '开玩笑的。', '- 这事我喜欢。', '- 我喜欢喝绿茶和红茶。',
  '- 我喜欢喝绿茶2杯。', '- 我喜欢喝两杯绿茶。', '- 我喜欢喝绿茶０杯。',
  listed + '\n* 我喜欢看书。', '- 喜欢喝绿茶。', '- 我喜欢喝绿茶！', '• ' + original + ' ',
  '➜ ' + original, '- 我喜欢喝绿茶。\u200b', '- 我喜欢喝绿茶。\n'
];

async function exercise(kind, fn) {
  const root = mkdtempSync(join(tmpdir(), 'locator-'));
  let store;
  try {
    store = new ChatStore(0, { dataDir: root });
    let config = {};
    const block = () => { config = { store: { blacklistKeywords: ['绿茶'] } }; };
    registerSourceContext(store, { dataDir: root, getConfig: () => config });
    const api = await createAnchor(app, store);
    const key = kind === 'group' ? 'group:13' : 'private:11';
    const other = kind === 'group' ? 'private:11' : 'group:13';
    const senderId = '11', senderName = '青桃';
    const ts = Date.now() - 1000;
    const add = (text = listed, props = {}, scope = key, ack = true) => store.appendIncoming(scope,
      { mid: '31', senderId, senderName, text, ts, ...props }, { recordOnly: ack });
    const card = (summary = original) => ({
      id: 'unit', scopeKey: key, status: 'active', type: 'preference', summary, content: summary,
      participants: [senderName], keyFacts: [], topics: [], tags: [], entities: [],
      updatedAt: ts + 4, source: { createdAt: ts + 2, turnIds: ['turn'], turnCount: 1 }
    });
    const a = (row, item) => {
      const line = captureStatement(store, key, row, asText);
      if (!line) return false;
      const { refs } = prepareCapture(store, [{ turnId: 'turn', lines: [line] }], 1200);
      const sources = factSources(item, { messageStore: store, sourceRefs: refs });
      return factLinks(item, sources, store).some(l => l.field === 'summary' && !l.candidate);
    };
    const b = (row, item, expected) => {
      const ticket = api.capture(key, row);
      const refs = api.bind(item, [ticket]);
      assert.equal(refs.length, Number(expected));
      assert.equal(api.valid(item, [ticket], refs), expected);
      if (ticket) assert.equal(JSON.stringify(ticket), '{}');
      assert.equal(JSON.stringify(refs), expected ? '[{}]' : '[]');
      return { ticket, refs };
    };
    await fn({ store, api, key, other, senderId, senderName, ts, add, card, a, b, block });
  } finally {
    try { store?.close(); } finally { rmSync(root, { recursive: true, force: true }); }
  }
}

// Independent controls and incremental gains are intentionally counted separately.
// A is the original direct ordinary link, B measures *additional* locators only.
async function benchmark(kind) {
  const score = { ordinary: 0, retained: 0, listed: 0, listedA: 0, listedExtra: 0,
    textDenied: 0, boundaryDenied: 0, invalidated: 0 };
  for (const claim of ordered(clean)) await exercise(kind, ({ add, card, a, b }) => {
    const row = add(claim), item = card(claim);
    score.ordinary++;
    assert(a(row, item));
    b(row, item, false);
    score.retained++;
  });
  for (const [marker, claim] of ordered(positives)) await exercise(kind, ({ add, card, a, b, other }) => {
    if (kind === 'group') add('早上好。', { mid: '30', senderName: '星橙', senderId: '12' });
    const row = add(marker + claim), item = card(claim);
    add('无关的另一个会话。', {}, other);
    if (kind === 'group') add('今天天气很好。', { mid: '32', senderName: '星橙', senderId: '12' });
    score.listed++;
    score.listedA += Number(a(row, item));
    assert.equal(score.listedA, 0);
    b(row, item, true);
    score.listedExtra++;
  });
  for (const text of ordered(badText)) await exercise(kind, ({ add, card, b }) => {
    const row = add(text);
    b(row, card(), false);
    if (text.startsWith('- ')) b(row, card(text.slice(2)), false);
    score.textDenied++;
  });

  const boundaries = {
    unknown: ({ add, b, card }) => b(add(listed, { senderName: '匿名' }), card(), false),
    ambiguous: ({ add, b, card }) => b(add(), { ...card(), participants: ['青桃', '小岚'] }, false),
    swapped: ({ add, b, card }) => b(add(), { ...card(), participants: ['小岚'] }, false),
    scope: ({ add, b, card, other }) => b(add(), { ...card(), scopeKey: other }, false),
    emptyId: ({ add, b, card }) => b(add(listed, { senderId: '' }), card(), false),
    pending: ({ add, b, card, key }) => b(add(listed, {}, key, false), card(), false),
    quote: ({ add, b, card }) => b(add(listed, { reply: { messageId: '42' } }), card(), false),
    media: ({ add, b, card }) => b(add(listed, { media: [{ type: 'image' }] }), card(), false),
    synthetic: ({ store, key, b, card }) => b(store.appendSelf(key, { mid: '31', text: listed }), card(), false),
    neighbor: ({ add, b, card }) => {
      add('刚才是玩笑。', { mid: '30' });
      b(add(), card(), false);
    },
    sameName: ({ add, b, card }) => {
      add('大家好。', { mid: '30', senderId: '12' });
      b(add(), card(), false);
    },
    wrongId: ({ add, b, card }) => b({ ...add(), id: 2 }, card(), false),
    wrongMid: ({ add, b, card }) => b({ ...add(), mid: '99' }, card(), false),
    unverified: ({ add, b, card }) => b({ ...add(), ts: undefined }, card(), false),
    repeat: ({ add, b, card }) => { add(); b(add(), card(), false); },
    rewritten: ({ add, b, card }) => b(add(), card('青桃很喜欢绿茶。'), false),
    changed: ({ add, b, card }) => b(add(), card('我喜欢喝红茶。'), false),
    truncated: ({ add, b, card }) => b(add(), card('我喜欢喝绿茶'), false),
    invented: ({ add, b, card }) => b(add(), { ...card('我喜欢喝红茶。'), mid: '31', start: 2 }, false),
    adjacent: ({ add, b, card }) => b(add(), { ...card(), keyFacts: ['我喜欢听音乐。'] }, false),
    wrongTime: ({ add, b, card, ts }) => b(add(), { ...card(), source: { createdAt: ts - 1 } }, false),
    expired: ({ add, b, card, ts }) => b(add(), { ...card(), expiresAt: ts + 1 }, false),
    blocked: ({ add, b, card, block }) => { block(); b(add(), card(), false); },
    correction: ({ add, api, card, key }) => {
      const ticket = api.capture(key, add());
      assert(ticket);
      add('我说错了。', { mid: '32' });
      assert.equal(api.bind(card(), [ticket]).length, 0);
    },
    revoked: ({ add, api, card, key, store }) => {
      const ticket = api.capture(key, add());
      assert(ticket);
      markRecalled(store, key, '31');
      assert.equal(api.bind(card(), [ticket]).length, 0);
    },
    batch: ({ add, card, api, key }) => {
      const ticket = api.capture(key, add());
      assert(ticket);
      assert.equal(api.bind(card(), [ticket, ticket]).length, 0);
      assert.equal(api.bind(card(), [{ ...ticket }]).length, 0);
    }
  };
  for (const run of ordered(Object.values(boundaries))) {
    await exercise(kind, run);
    score.boundaryDenied++;
  }
  const invalidate = {
    correction: ({ add }) => add('我改喝咖啡了。', { mid: '32' }),
    reply: ({ add, ts }) => add('说错了。', { mid: '32', ts: ts + 2, reply: { messageId: '31' } }),
    text: ({ store }) => store.db.exec("UPDATE messages SET text='* 我喜欢喝绿茶。'"),
    edit: ({ store }) => store.db.exec("UPDATE messages SET sender_name='新名'"),
    rename: ({ store }) => store.db.exec("UPDATE messages SET sender_id='32'"),
    context: ({ store }) => store.db.exec("UPDATE messages SET reply='{}'"),
    block: ({ block }) => block(),
    stale: ({ key, store }) => markRecalled(store, key, '31'),
    pruned: ({ key, store, add }) => {
      markRecalled(store, key, '31');
      store.db.exec('DELETE FROM messages');
      assert(add().duplicate);
    },
    dropped: ({ store }) => store.db.exec('DELETE FROM messages')
  };
  for (const mutate of ordered(Object.values(invalidate))) await exercise(kind, ctx => {
    const { add, card, api, b } = ctx;
    const item = card();
    const { ticket, refs } = b(add(), item, true);
    assert(!api.valid(item, [ticket], [{}]));
    assert(!api.valid({ ...item, updatedAt: item.updatedAt + 1 }, [ticket], refs));
    assert.equal(api.bind({ ...item, id: 'later' }, [ticket]).length, 0);
    mutate(ctx);
    assert(!api.valid(item, [ticket], refs));
    assert.equal(api.bind(item, [ticket]).length, 0);
    score.invalidated++;
  });
  return score;
}

const totals = {};
for (const scope of ordered(['group', 'private'])) totals[scope] = await benchmark(scope);
console.log(JSON.stringify({ group: totals.group, private: totals.private }));
