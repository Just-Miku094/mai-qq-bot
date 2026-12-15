import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-memory-hub-'));
process.env.QQ_AGENT_DATA_DIR = root;
const { MemoryHub } = await import('../src/memory/memory-hub.js');
const { rankMemories } = await import('../src/memory/hub-ranking.js');
const { MemoryStore } = await import('../src/memory/memory.js');
const { updateConfig, DEFAULT_CONFIG, getConfig } = await import('../src/core/config.js');
const { buildToolDefs, executeTool } = await import('../src/tools/tools-core.js');
after(() => fs.rmSync(root, { recursive: true, force: true }));

const now = 1800000000000;
const key = 'group:101';
const privateKey = 'private:111';
function fact(content, at = now, sources = [key]) {
  return { content, createdAt: at, lastObservedAt: at, sourceChatKeys: sources };
}
function fixture() {
  const dataDir = fs.mkdtempSync(path.join(root, 'case-'));
  const entries = [fact('喜欢香菜'), fact('喜欢香菜。', now - 5), fact('不喜欢香菜', now - 2)];
  const member = { userId: '111', name: '小南', relationship: { interactions: 30 }, impressions: entries };
  const messages = [{ senderId: '111', read: true, chatKey: key, eventKind: 'message', text: '新开的面馆', ts: now }];
  const cards = [{ scopeKey: key, status: 'active', content: '家庭相册', tags: ['影集'], createdAt: now }];
  const identity = [{ chatKey: key, userId: '111', content: '参加摄影社', observedAt: now }];
  const state = { settings: { memoryBridgeEnabled: true }, feedPulses: [{ uin: '111', ts: now, content: '看到了海鸥' }], commentThreads: [] };
  const cfg = { memory: { visibility: { mode: 'perChat', hidePrivateInGroup: true } }, blocklist: {} };
  const deps = {
    dataDir, now: () => now, getConfig: () => cfg, memory: { globalMembers: () => [member] },
    socialTopology: { state }, getIdentity: () => ({ hubImpressions: () => identity }),
    store: { recent: () => messages },
    livingMemory: { applies: (k) => k === key, scopesFor: (k) => [k], list: () => ({ entries: cards, total: cards.length }) }
  };
  return { hub: new MemoryHub(deps), deps, dataDir, entries, messages, cards, identity, cfg, state };
}

test('体检只读，精确去重与逐会话冲突选择可撤销、可重启，原文不丢失', () => {
  const { hub, deps, dataDir, entries, cfg } = fixture();
  const before = structuredClone(entries);
  cfg.memory.visibility.mode = 'global';
  const health = hub.health(key);
  assert.deepEqual(health.counts, { people: 2, identity: 1, social: 0, living: 1, messages: 1 });
  assert.equal(health.duplicates, 1);
  assert.equal(health.conflicts.length, 1);
  assert.deepEqual(fs.readdirSync(dataDir), []);
  const { id, variants } = health.conflicts[0];
  const selected = variants[0].id;
  const change = { id, selected, confirm: true, previous: '' };
  assert.throws(() => hub.choose(key, { ...change, confirm: false }), { status: 400 });
  assert.throws(() => hub.choose(key, { ...change, selected: 'other' }), { status: 400 });
  hub.choose(key, change);
  assert.throws(() => hub.choose(key, change), { status: 409 });
  const next = new MemoryHub(deps);
  assert.equal(next.search(key, '香菜').total, 1);
  assert.equal(next.search(privateKey, '香菜').total, 2);
  assert.equal(next.forPrompt(key)('111', entries).length, 1);
  const saved = fs.readFileSync(hub.choices.file, 'utf8');
  assert.doesNotMatch(saved, /小南|香菜|group:|private:/);
  assert.equal(next.health(key).conflicts[0].selected, selected);
  next.choose(key, { id, selected: '', previous: selected, confirm: true });
  assert.equal(next.search(key, '香菜').total, 2);
  assert.deepEqual(entries, before);
  entries[0].lastObservedAt += 1;
  assert.throws(() => next.choose(key, change), { status: 409 });
});

test('体检先排除其他会话、私聊来源、屏蔽者、未读、密语和过期卡，检索不泄露来源', () => {
  const { hub, entries, cards, messages, identity, cfg } = fixture();
  for (const sources of [['group:3'], [key, privateKey]]) entries.push(fact('隐藏印象', now, sources));
  entries.push(fact('隐藏过期', now - 100 * 86400000));
  cfg.memory.impressionRetentionDays = 30;
  cfg.blocklist['101'] = ['999'];
  for (const overrides of [{ senderId: '999' }, { chatKey: privateKey }, { eventKind: 'game-secret' }, { read: false }, { self: true }]) {
    messages.push({ ...messages[0], ...overrides, text: '隐藏原文' });
  }
  for (const overrides of [{ scopeKey: privateKey }, { status: 'archived' }, { expiresAt: now }, { participants: ['999'] }]) {
    cards.push({ ...cards[0], ...overrides, content: '隐藏卡片' });
  }
  identity.push({ ...identity[0], content: '隐藏身份', chatKey: privateKey });
  assert.equal(hub.search(key, '隐藏').total, 0);
  assert.equal(hub.search(key, '开黑').total, 0);
  assert.equal(hub.search(key, '面馆').total, 1);
  assert.equal(hub.search(key, '影集').total, 1);
  assert.equal(hub.search(key, '摄影社').total, 1);
  assert.equal(hub.search(key, '面馆', { forModel: true }).total, 0);
  assert.equal(hub.search(key, '家庭相册', { forModel: true }).total, 0);
  assert.doesNotMatch(JSON.stringify(hub.search(key, '香菜')), /sourceChatKeys|group:|private:/);
  assert.throws(() => hub.search('', '香菜'), { status: 400 });
  assert.throws(() => hub.health('group:../'), { status: 400 });
  assert.throws(() => hub.search(key, '  '), { status: 400 });
});

test('空间桥只在对应私聊展示近期足迹，故障数据源可降级', () => {
  const { hub, state, deps } = fixture();
  state.feedPulses.push({ uin: '111', ts: now - 86400000 * 3, content: '海鸥飞走' });
  assert.equal(hub.search(key, '海鸥').total, 0);
  assert.equal(hub.search(privateKey, '海鸥').total, 1);
  assert.equal(hub.search(privateKey, '海鸥', { forModel: true }).total, 0);
  assert.equal(hub.search('private:222', '海鸥').total, 0);
  state.settings.memoryBridgeEnabled = false;
  assert.equal(hub.search(privateKey, '海鸥').total, 0);
  deps.store.recent = () => { throw new Error('private details'); };
  assert.ok(hub.health(key).unavailable.includes('messages'));
  assert.doesNotMatch(JSON.stringify(hub.health(key)), /private details/);
});

test('禁止历史回灌，隔离配置和选择文件损坏时停止读取，不能覆盖坏文件', () => {
  const { hub, entries, dataDir, messages } = fixture();
  const file = path.join(dataDir, 'history-exclusions.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, intervals: [{ afterExclusiveMs: now - 10, throughInclusiveMs: now }] }));
  messages.push({ ...messages[0], ts: 0 });
  assert.equal(hub.health(key).total, 0);
  assert.equal(hub.health(privateKey).total, 0);
  fs.writeFileSync(file, 'invalid');
  assert.throws(() => hub.health(key), { code: 'HISTORY_EXCLUSION_STATE_ERROR' });
  assert.deepEqual(hub.forPrompt(key)('111', entries), []);
  fs.writeFileSync(file, '{"version":1,"intervals":[]}');
  fs.mkdirSync(path.dirname(hub.choices.file));
  fs.writeFileSync(hub.choices.file, 'invalid');
  assert.throws(() => hub.choose(key, { confirm: true }));
  assert.equal(fs.readFileSync(hub.choices.file, 'utf8'), 'invalid');
});

test('FTS5 与后备排序兼顾时效、关系、来源和情绪，单字与恶意操作符安全', () => {
  const row = { source: 'people', at: now, content: '喜欢摄影', interactions: 0 };
  const docs = [row, { ...row, at: now - 90 * 86400000 }, { ...row, source: 'messages' }, { ...row, interactions: 100 }];
  for (const fts of [true, false]) {
    const { mode, results } = rankMemories(docs, '喜欢摄影', { now, fts });
    assert.equal(mode, fts ? 'fts5' : 'coverage');
    assert.equal(results.length, 4);
    assert.equal(results[0].factors.affinity, 1.18);
    assert.equal(results[0].factors.sentiment, 1.08);
    assert.equal(results.at(-1).source, 'messages');
    assert.ok(results[1].score > results[2].score);
  }
  assert.equal(rankMemories(docs, '影', { now, limit: 1 }).results.length, 1);
  assert.equal(rankMemories(docs, '" OR * --', { now }).total, 0);
});

test('实际聊天提示词、memory_query 关键字与无关键字模式遵循同一合并结果', async (t) => {
  updateConfig(structuredClone(DEFAULT_CONFIG));
  const memory = new MemoryStore();
  t.after(() => memory.close());
  const hub = new MemoryHub({ memory, dataDir: root, getConfig, store: { recent: () => [] } });
  memory.hub = hub;
  for (const content of ['喜欢芒果', '不喜欢芒果']) memory.append(key, 'memberImpression', content, { userId: '333', target: '小松' });
  const before = await executeTool(buildToolDefs(), { chatKey: key, memory, session: {} }, 'memory_query',
    JSON.stringify({ query: '爱吃芒果', userId: '333' }));
  const hits = JSON.parse(before.content).memberImpression;
  assert.equal(hits[0].content, '喜欢芒果');
  assert.equal(hits[0].note, undefined);
  assert.match(hits[1].note, /不一致/);
  const conflict = hub.health(key).conflicts[0];
  const selected = conflict.variants.find((v) => v.content === '喜欢芒果').id;
  hub.choose(key, { id: conflict.id, previous: '', selected, confirm: true });
  assert.doesNotMatch(memory.formatForPrompt(key, { userIds: ['333'] }), /不喜欢芒果/);
  assert.match(memory.formatForPrompt(key, { userIds: ['333'] }), /喜欢芒果/);
  for (const query of ['芒果', '']) {
    const result = await executeTool(buildToolDefs(), { chatKey: key, memory, session: {} }, 'memory_query', JSON.stringify({ query, userId: '333' }));
    assert.deepEqual(JSON.parse(result.content).memberImpression.map((e) => e.content), ['喜欢芒果']);
    assert.doesNotMatch(result.content, /group:|private:|sourceChatKeys/);
  }
  assert.equal(memory.globalMembers()[0].impressions.length, 2);
});

test('检索区分偏好方向，跨写法召回同义印象，关键词不带立场', () => {
  for (const fts of [true, false]) {
    const row = { source: 'people', at: now, interactions: 200 };
    const docs = ['不喜欢咖啡', '以前很喜欢咖啡，现在讨厌咖啡'].map((content) => ({ ...row, content }));
    docs.push({ ...row, content: '爱喝咖啡', at: now - 365 * 86400000, interactions: 0 });
    const rank = (query) => rankMemories(docs, query, { now, fts }).results;
    const hits = rank('喜欢咖啡');
    assert.equal(hits[0].content, '爱喝咖啡');
    assert.deepEqual(hits.map((v) => v.relation), ['same', 'different', 'different']);
    assert.equal(rank('讨厌咖啡')[0].relation, 'same');
    assert.equal(rank('咖啡').some((hit) => hit.relation), false);
    assert.equal(rank('喜欢咖啡吗？').some((hit) => hit.relation), false);
    assert.equal(rankMemories([{ ...row, content: '我是左撇子' }], '惯用手是左手', { now, fts }).results[0].relation, 'same');
    assert.equal(rankMemories([{ ...row, content: '爱猫' }], '喜欢猫', { now, fts }).results[0].relation, 'same');
    assert.equal(rankMemories([{ ...row, content: '讨厌猫' }], '爱猫', { now, fts }).results[0].relation, 'different');
    assert.equal(rankMemories([{ ...row, content: '爱猫', source: 'messages' }], '喜欢猫', { now, fts }).total, 0);
  }
});

test('先保留明确同义的候选，避免被 1200 条反向字面命中挤出', () => {
  const row = { source: 'people', at: now, content: '不喜欢咖啡' };
  const docs = [...Array(1201).fill(row), { ...row, content: '爱喝咖啡', at: now - 1 }];
  const result = rankMemories(docs, '喜欢咖啡', { now, fts: false, limit: 1 });
  assert.equal(result.results[0].content, '爱喝咖啡');
});

test('时间线区分原文明说与观察差异，同一人的相关事件不跨来源权限', () => {
  const { hub, entries, messages, deps } = fixture();
  entries.splice(0, entries.length, fact('爱喝咖啡', now - 1000), fact('不喜欢咖啡', now - 50),
    fact('以前喜欢喝奶茶，现在不喜欢了'), fact('我周末学过做咖啡', now - 200));
  messages.push({ ...messages[0], ts: now - 150, text: '换了咖啡杯' },
    { ...messages[0], ts: now - 60, senderId: '333', text: '别人的咖啡杯' });
  const snapshot = structuredClone(entries);
  const model = hub.timeline(key, { userId: '111', changesOnly: true });
  assert.deepEqual(model.results.map((r) => r.change.kind), ['explicit', 'observed']);
  assert.equal(model.results[1].change.earlierAt, now - 1000);
  assert.deepEqual(model.results[1].related.map((r) => r.content), ['我周末学过做咖啡', '爱喝咖啡']);
  const first = hub.timeline(key, { forModel: false, userId: '111', query: '咖啡', limit: 1 });
  assert.equal(first.hasMore, true);
  assert.equal(first.results[0].related[0].content, '换了咖啡杯');
  assert.doesNotMatch(JSON.stringify(first), /别人的|sourceChatKeys|group:|private:/);
  const second = hub.timeline(key, { forModel: false, userId: '111', query: '咖啡', offset: 1, limit: 1 });
  assert.equal(second.results[0].content, '换了咖啡杯');
  assert.deepEqual(entries, snapshot);
  assert.equal(fs.existsSync(hub.choices.file), false);
  deps.store.recent = () => { throw new Error('offline'); };
  assert.deepEqual(hub.timeline(key, { forModel: false }).unavailable, ['messages']);
});

test('时间线只使用当前会话的独立观察，不泄漏混合来源、隐藏版本、屏蔽、未来和过期信息', () => {
  const { hub, entries, cfg, cards } = fixture();
  cfg.memory.visibility.mode = 'global';
  cfg.memory.visibility.hidePrivateInGroup = false;
  cfg.memory.impressionRetentionDays = 30;
  entries.push(fact('私聊秘密', now, [privateKey]), fact('跨会话印象', now, [key, privateKey]),
    fact('无来源旧数据', now, []), fact('未来', now + 1), fact('过期', now - 40 * 86400000));
  cards.push({ ...cards[0], scopeKey: 'owner-global', content: '全局内容' });
  const [conflict] = hub.health(key).conflicts;
  const selected = conflict.variants.find((v) => v.content === '喜欢香菜').id;
  hub.choose(key, { id: conflict.id, selected, previous: '', confirm: true });
  const result = hub.timeline(key);
  assert.deepEqual(result.results.map((r) => r.content), ['喜欢香菜']);
  assert.equal(result.results[0].change, undefined);
  cfg.blocklist['101'] = ['111'];
  assert.equal(hub.timeline(key, { userId: '111', forModel: false }).total, 0);
  for (const bad of [{ userId: 'invalid' }, { offset: -1 }, { limit: 21 }, { query: 42 }]) {
    assert.throws(() => hub.timeline(key, bad), { status: 400 });
  }
});

test('同时刻冲突和时间未知不推断先后，首次记录与最近观察分开', () => {
  const { hub, entries } = fixture();
  entries.splice(0, entries.length, fact('喜欢咖啡', now - 80), fact('不喜欢咖啡', now - 30),
    fact('爱喝咖啡', now - 30), fact('讨厌咖啡', now), fact('不喜欢奶茶', 0), fact('喜欢奶茶', now),
    { ...fact('喜欢散步', now - 500), lastObservedAt: now - 3 });
  assert.equal(hub.timeline(key, { changesOnly: true }).total, 0);
  const walk = hub.timeline(key, { query: '散步' }).results[0];
  assert.equal(walk.firstAt, now - 500);
  assert.equal(walk.at, now - 3);
});

test('模型时间线必须指定单个人，只传印象，不回退到全量查询', async () => {
  const { hub, entries } = fixture();
  entries.push(fact('原来喜欢绿茶，现在不喜欢了'));
  const ctx = { chatKey: key, memory: { hub }, session: {} };
  const lookup = (args) => executeTool(buildToolDefs(), ctx, 'memory_query', JSON.stringify({ timeline: true, ...args }));
  assert.equal((await lookup({})).isError, true);
  const reply = await lookup({ userId: '111', query: '绿茶' });
  const body = JSON.parse(reply.content);
  assert.equal(body.memberImpression.length, 1);
  assert.equal(body.memberImpression[0].change.kind, 'explicit');
  assert.doesNotMatch(reply.content, /sourceChatKeys|private:|group:|家庭相册|面馆|related/);
  entries.push(fact('参加过绿茶品鉴活动', now - 100));
  const linked = JSON.parse((await lookup({ userId: '111', query: '绿茶' })).content);
  assert.deepEqual(linked.memberImpression[0].sameTopicAs, [2]);
  const one = JSON.parse((await lookup({ userId: '111', query: '绿茶', limit: 1 })).content);
  assert.equal(one.memberImpression[0].sameTopicAs, undefined);
  assert.doesNotMatch(JSON.stringify(one), /品鉴/);
});
