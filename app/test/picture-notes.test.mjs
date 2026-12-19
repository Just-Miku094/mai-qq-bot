import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-pictures-'));
process.env.QQ_AGENT_DATA_DIR = root;
const { ChatStore } = await import('../src/core/store.js');
const { markRecalled } = await import('../src/console/recall-sync.js');
const { getPictureNotes, importPictureNotes, pictureDigest } = await import('../src/core/picture-notes.js');
const { registerChatRoutes } = await import('../src/console/routes/chats.js');
const { updateConfig } = await import('../src/core/config.js');
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const room = 'group:1';
const file = 'a'.repeat(32) + '.jpg';
const note = { room, source: 1, response: 2, person: '42', sourceMid: '-11', responseMid: '22',
  at: 10000, digest: pictureDigest(file), topic: '小船', labels: ['蓝色'], detail: '模型船上有两张帆' };

function prepare(t, options = {}) {
  const dataDir = fs.mkdtempSync(path.join(root, 'data-'));
  const store = new ChatStore(0, { dataDir });
  t.after(() => store.close());
  const db = store.db;
  store.appendIncoming(room, { mid: -11, senderId: '42', ts: 10000, text: '[图片]',
    media: [{ kind: 'image', file }], ...options.photo }, { recordOnly: !options.pending });
  store.appendSelf(room, { mid: 22, ts: 12500, targetUserId: '42', text: '船帆展开了。', ...options.reply });
  const insert = (items = [note]) => importPictureNotes(db, items, {}, dataDir);
  const read = (cfg = {}) => getPictureNotes(db, room, store.recent(room), cfg, dataDir);
  return { db, store, dataDir, insert, read };
}

test('图片与实际回复必须同时存在，重复导入、冲突、撤回和保留期清理', t => {
  const { store, insert, read, db } = prepare(t);
  const before = store.recent(room);
  assert.equal(insert(), 1);
  assert.equal(insert(), 0);
  assert.throws(() => insert([{ ...note, topic: '另一条' }]), /Conflicting/);
  assert.deepEqual(read().get(1), { topic: note.topic, detail: note.detail, labels: note.labels });
  assert.deepEqual(store.recent(room), before);
  assert.equal(store.unreadCount(room), 0);
  assert.equal(getPictureNotes(db, 'group:2', before, {}, root).size, 0);
  assert.equal(getPictureNotes(db, room, [before[1]], {}, root).size, 0);
  markRecalled(store, room, 22);
  assert.equal(read().size, 0);
  assert.throws(() => insert());
  for (const kind of ['withdraw', 'delete-source', 'delete-response', 'replace']) {
    const other = prepare(t);
    other.insert();
    if (kind === 'withdraw') markRecalled(other.store, room, -11);
    else if (kind === 'replace') other.store.updateByMid(room, -11, { text: '新内容' });
    else other.db.prepare('DELETE FROM messages WHERE id=?').run(kind === 'delete-source' ? 1 : 2);
    assert.equal(other.db.prepare('SELECT count(*) n FROM picture_notes').get().n, 0, kind);
    assert.deepEqual(other.db.prepare('PRAGMA foreign_key_check').all(), []);
  }
});

test('校验作者、会话、回执、文件哈希、时间和类型，失败后整批回滚', t => {
  const { insert, read } = prepare(t);
  for (const bad of [
    { room: 'group:2' }, { sourceMid: '11' }, { responseMid: '23' }, { at: 10001 }, { person: '43' },
    { digest: 'different' }, { labels: ['https://example.org/'] }, { topic: '隐形\u200d字符' },
    { detail: 'a'.repeat(113) }, { detail: '12345678' }
  ]) {
    assert.throws(() => insert([note, { ...note, ...bad }]));
    assert.equal(read().size, 0);
  }
  for (const options of [{ pending: true }, { reply: { targetUserId: '43' } }, { reply: { ts: 200000 } },
    { photo: { media: [{ kind: 'image', file, isSticker: true }] } },
    { photo: { media: [{ kind: 'video', file }] } }, { photo: { eventKind: 'recalled' } }]) {
    assert.throws(() => prepare(t, options).insert());
  }
});

test('展示时复核当前屏蔽名单、关键词与排除时段，坏数据不影响正文', t => {
  const { insert, read, dataDir, store } = prepare(t);
  insert();
  assert.equal(read({ blocklist: { 1: [42] } }).size, 0);
  assert.equal(read({ store: { blacklistKeywords: ['小船'] } }).size, 0);
  const p = path.join(dataDir, 'history-exclusions.json');
  for (const ts of [10000, 12500]) {
    fs.writeFileSync(p, JSON.stringify({ version: 1, intervals: [{ afterExclusiveMs: ts - 1, throughInclusiveMs: ts }] }));
    assert.equal(read().size, 0);
  }
  fs.writeFileSync(p, 'invalid');
  assert.equal(read().size, 0);
  assert.equal(store.findByMid(room, -11).text, '[图片]');
});

test('仅在原会话的消息分页返回笔记，屏蔽原群后停用', async t => {
  const { insert, store } = prepare(t);
  insert();
  updateConfig({ allow: { groups: ['1'] } });
  let route;
  const router = { add(method, pattern, fn) {
    if (method === 'GET' && pattern instanceof RegExp && pattern.test('/api/chats/group_1/messages')) route = fn;
  } };
  const noop = () => {};
  registerChatRoutes(router, { json: (_res, _code, body) => body, log: noop, emit: noop, readBody: noop,
    store, orchestrator: {}, onebot: {}, sender: {}, updateConfig, groupDigest: {}, adminBriefing: {},
    getIncidentPilot: noop, getSlangPilot: noop });
  const get = query => route({}, {}, ['', 'group', '1'], new URL('https://example.test/?' + query));
  assert.equal((await get('limit=1')).messages[0].pictureNote, undefined);
  const before = await get('limit=1&before=2');
  assert.equal(before.messages[0].pictureNote.detail, note.detail);
  assert.equal(before.messages[0].text, '[图片]');
  updateConfig({ deny: { groups: ['1'] } });
  assert.equal((await get('limit=2')).messages[0].pictureNote, undefined);
});
