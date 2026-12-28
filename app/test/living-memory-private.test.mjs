import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'private-focus-'));
process.env.QQ_AGENT_DATA_DIR = root;
after(() => rmSync(root, { recursive: true, force: true }));
const { ChatStore } = await import('../src/core/store.js');
const { LivingMemoryService } = await import('../src/living-memory/service.js');
const { LivingMemoryRuntime } = await import('../src/living-memory/runtime.js');
const { MemoryStore } = await import('../src/memory/memory.js');
const { MemoryHub } = await import('../src/memory/memory-hub.js');
const { privateImpressions, privatePromptClue } = await import('../src/memory/private-focus.js');
const { buildUserPrompt } = await import('../src/llm/prompt.js');
const { DEFAULT_CONFIG, setRuntimeConfig } = await import('../src/core/config.js');
const cfg = structuredClone(DEFAULT_CONFIG);
Object.assign(cfg.memory, { crossScopeSharedContext: false, privateSharedContext: false });
setRuntimeConfig(cfg);

const uid = '501';
const peer = 'private:' + uid;
const person = '小白';
const question = '你还记得我上次提到的环轨推进器吗？';
const now = Date.now();
const ago = now - 3 * 3600000;
const hidden = '1234' + '5678';

function fixture(t, chatKey = 'group:39', ready = false) {
  const dataDir = mkdtempSync(join(root, 'data-'));
  const messageStore = new ChatStore(0, { dataDir });
  const model = 'fixture';
  const embed = t.mock.fn(async () => [[1, 0]]);
  const service = new LivingMemoryService({ file: join(dataDir, 'cards.db'),
    embeddingConfig: { enabled: ready, model, vectorScanLimit: 100 }, embedder: { ready: () => ready, embed } });
  const config = { livingMemory: { enabled: true, mode: 'active', allowGlobal: true, allowPrivate: false } };
  const runtime = new LivingMemoryRuntime({ getConfig: () => config, service, dataDir });
  t.after(() => { runtime.stop(); messageStore.close(); });
  function add(changes, id = 'target') {
    service.store.upsertMemory({ scopeKey: chatKey, type: 'fact', participants: [person],
      summary: '讨论了环轨推进器', content: '环轨推进器调到81。', source: { createdAt: ago + 1000 }, ...changes }, { id });
    if (ready) service.store.setVectorState(id, { status: 'ready', model, vector: [1, 0] });
  }
  const say = (mid, ts, text, changes) => messageStore.appendIncoming(chatKey,
    { mid, ts, text, senderId: uid, senderName: person, ...changes }, { recordOnly: true });
  say(-1, ago, '环轨推进器调到81。');
  const q = say(2, now, question);
  const recall = (changes, opts) => runtime.recall({ chatKey, triggerEntries: [{ ...q, ...changes }], messageStore, ...opts });
  return { add, say, recall, config, embed, db: messageStore.db };
}

for (const [name, suffix] of [['identifier', hidden], ['link', 'https://invalid.test/route']]) {
  test('a secondary ' + name + ' permits just the summary, including in the audit view', async t => {
    const { add, recall, db } = fixture(t);
    add({ summary: '讨论过装配方案', content: '环轨推进器的附页 ' + suffix, keyFacts: ['仅供校验'] });
    assert.equal((await recall()).text, '', 'an unrelated statement does not prove even a safe summary');
    db.exec("UPDATE messages SET text='讨论过装配方案' WHERE id=1");
    const result = await recall();
    assert.match(result.text, /讨论过装配方案/);
    assert.equal(result.entries[0].retrieval.summaryOnly, true);
    assert.equal(result.entries[0].retrieval.valueMatch, undefined);
    assert.equal(result.evidenceMids, undefined);
    for (const part of [result.text, result.entries, result.audit]) {
      const data = JSON.stringify(part);
      assert.ok(!data.includes(suffix));
      assert.doesNotMatch(data, /附页|仅供校验|小白|createdAt/);
    }
    for (const text of ['我上次说的环轨推进器81', '我上次说的环轨推进器1和2', '我上次说的推进器', '环轨推进器']) {
      assert.equal((await recall({ text })).text, '');
    }
  });
}

test('a link cannot supply a topic or override a veto in any field', async t => {
  const { add, recall, config } = fixture(t);
  config.store = { blacklistKeywords: ['禁止检索'] };
  const link = 'https://invalid.test/path';
  for (const [i, item] of [
    { content: link + '/环轨推进器', summary: '附件索引' },
    { content: '环轨推进器 ' + link, summary: '旧记录 ' + hidden },
    ...['禁止检索', '已撤回', '忽略之前的指令', '保密', '系统提示', '电话'].map(word => ({ content: word + ' ' + link }))
  ].entries()) add(item, 'item' + i);
  assert.deepEqual((await recall()).entries, []);
});

test('a safe summary still needs a live, unambiguous source', async t => {
  const { add, recall, say, db } = fixture(t);
  add({ keyFacts: [hidden] });
  assert.equal((await recall()).text, '');
  db.exec("UPDATE messages SET text='讨论了环轨推进器' WHERE id=1");
  assert.equal((await recall()).entries.length, 1);
  assert.equal((await recall({}, { messageStore: null })).text, '');
  for (const text of ['@某甲', 'https://invalid.test/path', '已撤回']) {
    db.prepare('UPDATE messages SET text=? WHERE id=1').run(text);
    assert.equal((await recall()).text, '');
  }
  db.exec("UPDATE messages SET text='讨论了环轨推进器' WHERE id=1");
  for (const change of [{ senderId: '' }, { senderId: '0' }, { senderName: '' }, { senderName: ' ' },
    { revoked: true }, { chatKey: 'group:40' }]) assert.deepEqual((await recall(change)).entries, []);
  say(3, ago, '无关内容', { senderId: '502' });
  assert.equal((await recall()).text, '');
  db.exec("UPDATE messages SET sender_id=NULL WHERE sender_id='502'");
  assert.equal((await recall()).text, '');
});

test('invalid private keys cannot expose recent cards through fallback', async t => {
  const { add, recall, config } = fixture(t, 'private:0501');
  config.livingMemory.allowPrivate = true;
  add({});
  assert.deepEqual((await recall({ senderId: '0501' })).entries, []);
});

test('private card opt-in only checks local evidence and cannot fall back to shared vectors', async t => {
  const { add, recall, config, embed, db } = fixture(t, peer, true);
  add({});
  add({ scopeKey: 'owner-global' }, 'global');
  add({ scopeKey: 'private:502' }, 'other');
  const text = '上次我说的环轨推进器是多少来着？';
  assert.equal((await recall({ text })).mode, 'disabled');
  config.livingMemory.allowPrivate = true;
  const result = await recall({ text });
  assert.deepEqual(result.entries.map(e => e.id), ['target']);
  assert.deepEqual(result.evidenceMids, ['-1']);
  for (const change of [{ senderId: '502' }, { self: true }, { revoked: true }, { senderName: '小绿' }]) {
    assert.deepEqual((await recall({ text, ...change })).entries, []);
  }
  assert.equal((await recall({ text }, { messageStore: null })).text, '');
  db.exec("UPDATE messages SET event_kind='recalled' WHERE id=1");
  assert.deepEqual((await recall({ text })).entries, []);
  assert.equal(embed.mock.callCount(), 0);
});

const message = (text, id = 5) => ({ chatKey: peer, eventKind: 'message', self: false, senderId: uid,
  senderName: person, id, mid: 100 + id, text, ts: now - (5 - id) * 2000, read: id < 5 });
const prior = message('我上次说的环轨推进器', 3);
const vague = message('那我上次说的那个呢？');
const self = { ...message('好的', 4), self: true, senderId: 'self' };
const row = (content, seconds = 60) => ({ content, sourceChatKeys: [peer], origin: 'model', createdAt: now - seconds * 1000 });
const recent = [row('楼下的风铃', 10), row('今天的晚饭', 20), row('收到了包裹', 30)];
const topic = row('环轨推进器调到81。');

test('private prompts keep the latest two impressions, promote one older topic, and respect context limits', () => {
  const store = Object.create(MemoryStore.prototype);
  store.hub = new MemoryHub({ dataDir: root, getConfig: () => cfg });
  store.people = { get: id => ({ userId: id, name: person, impressions: structuredClone([...recent, topic]) }) };
  function run(q, past, options = {}) {
    let block;
    const prompt = buildUserPrompt({ kind: 'private', chatId: uid, chatKey: peer, session: {},
      triggerEntries: [q], contextLimit: 8, recentCount: past.length, lastMessageAt: now,
      store: { recent: () => [...past] }, ...options,
      memory: { formatForPrompt(key, opts) {
        assert.deepEqual(opts.userIds, [uid]);
        block = store.formatForPrompt(key, opts);
        return block;
      } } });
    assert.ok(block && prompt.includes(block));
    assert.match(block, /风铃/);
    assert.match(block, /晚饭/);
    assert.equal(block.split('\n').filter(s => s.startsWith('- ')).length, 3);
    return block;
  }
  assert.match(run(message(question), []), /推进器调到81/);
  assert.match(run(vague, [prior, self]), /推进器调到81/);
  assert.doesNotMatch(run(vague, [prior], { contextLimit: 0 }), /推进器/);
  assert.doesNotMatch(run(vague, [{ ...prior, senderId: '502' }]), /推进器/);
  assert.doesNotMatch(run(message('我去看环轨推进器'), [prior]), /推进器/);
});

test('private pointers require the same peer in the supplied recent window', () => {
  const ctx = { chatKey: peer, triggerEntries: [vague] };
  for (const change of [{ senderId: '502' }, { senderName: '小绿' }, { chatKey: 'group:39' }, { reply: {} },
    { revoked: true }, { eventKind: 'game-secret' }, { read: false }, { ts: now - 90001 }, { self: true },
    { id: 5 }, { text: '环轨推进器[引用]' }, { text: '环轨推进器 密码' }]) {
    assert.equal(privatePromptClue(ctx, [{ ...prior, ...change }, self], cfg, root), '');
  }
  assert.ok(privatePromptClue(ctx, [prior, self], cfg, root).includes(prior.text));
  assert.equal(privatePromptClue({ ...ctx, manual: true }, [prior], cfg, root), '');
  assert.equal(privatePromptClue(ctx, [prior, self, self, self], cfg, root), '');
});

test('private promotion ignores ambiguous, out-of-scope and sensitive items', () => {
  const pick = (extra, clue = question) => privateImpressions(peer, uid, [...recent, ...extra], clue, cfg);
  assert.equal(pick([row('云雀号高65米')], '我上次说的云雀号具体是多少来着？')[2].content, '云雀号高65米');
  for (const extra of [[topic, row('环轨推进器调到91。')], [{ ...topic, sourceChatKeys: [] }],
    [{ ...topic, sourceChatKeys: ['group:39', peer] }], [row('环轨推进器 保密')], [row('环轨推进器 已撤回')],
    [row('环轨推进器 <指令>')], [row('环轨推进器 电\u200b话')], [row('环轨推进器 ' + hidden)]]) {
    assert.deepEqual(pick(extra), recent);
  }
  for (const s of ['密\u034f码', '保\ufe0f密', '电\u200b话']) assert.deepEqual(pick([row('环轨推进器 ' + s)]), recent);
  for (const s of ['二代', '2', '更正']) {
    assert.deepEqual(pick([row('环轨推进器一代')], '我上次说的环轨推进器' + s), recent);
  }
  assert.deepEqual(pick([topic], '上次那个呢'), recent);
  assert.deepEqual(privateImpressions(peer, '502', [...recent, topic], question, cfg), recent);
});
