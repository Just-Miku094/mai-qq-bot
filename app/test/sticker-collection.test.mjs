import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test, after, beforeEach } from 'node:test';
import {
  collectionCandidates, parseStickerPick, selectToolImage, stickerIdentity, stickerMoodSummary
} from '../src/onebot/sticker-selection.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-collection-'));
process.env.QQ_AGENT_DATA_DIR = root;
const { StickerManager } = await import('../src/onebot/sticker-manager.js');
const { updateConfig, DEFAULT_CONFIG } = await import('../src/core/config.js');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const md5 = crypto.createHash('md5').update(png).digest('hex').toUpperCase();
const chat = 'group:1';
const image = (name, extra = {}) => ({ kind: 'image', url: 'https://example.org/img?fileid=' + name, ...extra });
const msg = (mid, ...media) => ({ mid, senderId: '8', media });
const day = () => JSON.parse(fs.readFileSync(path.join(root, 'sticker-sightings.json'))).dayCount || 0;
function configure(options = {}) {
  updateConfig({
    security: { ...DEFAULT_CONFIG.security, allowPrivateImageHosts: true },
    sticker: { ...DEFAULT_CONFIG.sticker, enabled: true, collectEnabled: true, autoCollect: true,
      maxCollectPerHourPerChat: 1, maxCollectPerHour: 9, maxCollectPerDay: 6, autoCollectMinSeen: 2,
      saveToQqFavorites: true, collectCriteria: '', ...options }
  });
}
beforeEach(() => {
  for (const file of ['stickers.json', 'sticker-collection-receipts.json', 'sticker-sightings.json', 'sticker-judge-cache.json']) {
    fs.rmSync(path.join(root, file), { force: true });
  }
  configure();
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

test('同名图片按来源区分，QQ 哈希不受大小写、后缀和链接变化影响', () => {
  assert.notEqual(stickerIdentity(image('a', { file: 'image.png' })), stickerIdentity(image('b', { file: 'image.png' })));
  assert.equal(stickerIdentity(image('b', { file: md5.toLowerCase() + '.gif' })), md5);
  assert.equal(stickerIdentity(image('c', { file: '{' + md5 + '}.png' })), md5);
  assert.doesNotMatch(stickerIdentity({ url: 'https://example.org/a?rkey=secret' }), /secret/);
  assert.equal(stickerIdentity(image('a&rkey=abc')), stickerIdentity(image('a&rkey=def')));
});

test('多图只数图片，索引从 1 开始；文件附件不进库，未选图不默认取首张', () => {
  const m = msg(1, image('a'), { kind: 'video' }, image('b'), image('a'), image('c', { fromFile: true }));
  assert.deepEqual(collectionCandidates(m).map(x => x.imageIndex), [1, 2]);
  assert.match(selectToolImage(m).error, /imageIndex/);
  assert.equal(selectToolImage(m, 2).media.url, image('b').url);
  for (const pos of [0, -1, 1.2, 4, 5]) assert.ok(selectToolImage(m, pos).error);
  assert.equal(selectToolImage(msg(1, image('a'))).imageIndex, 1);
  const updated = image('a&rkey=fresh');
  assert.equal(selectToolImage(msg(1, image('a'), updated)).media.url, updated.url);
});

test('观察跨重启，同一消息重复调用只算一次，跨群、自发和失去消息号均不凑数', async () => {
  const a = image('x');
  const m = new StickerManager({ selfId: '42' });
  await m.autoCollect(chat, msg(1, a, a));
  const next = new StickerManager({ selfId: '42' });
  assert.equal(next.collectionEligibility(chat, a, msg('#1')).fresh, false);
  assert.equal(next.collectionEligibility('group:2', a, msg(2)).seen, 1);
  assert.equal(next.collectionEligibility(chat, a, { mid: 3, senderId: '42' }).ok, false);
  assert.equal(next.collectionEligibility(chat, a, msg(null)).ok, false);
  assert.equal(next.collectionEligibility(chat, a, msg(4)).seen, 2);
});

test('混合消息优先反复出现的表情，刷新时按图匹配，绝不串到第一张或文件', async () => {
  const a = image('first');
  const b = image('reaction', { isSticker: true });
  const m = new StickerManager({ async getMsg() {
    return { message: [a, image('other'), image('reaction&rkey=fresh')].map(x => ({ type: 'image', data: x })) };
  } });
  const judged = [];
  m.judgeImage = async ({ url }) => { judged.push(url); return { save: false }; };
  for (const mid of [1, 2, 2, 3]) await m.autoCollect(chat, msg(mid, a, b, image('attachment', { fromFile: true })));
  assert.deepEqual(judged, [b.url + '&rkey=fresh', a.url]);
  assert.equal(day(), 0);
});

test('拒收缓存随标准变更失效，短暂故障不会永久拉黑，未匹配到新链接保留原图', async () => {
  const m = new StickerManager({ getMsg: async () => ({ message: [{ type: 'image', data: image('different') }] }) });
  const a = image('one');
  const judged = [];
  m.judgeImage = async ({ url }) => {
    judged.push(url);
    if (judged.length === 1) throw new Error('timeout');
    return { save: false };
  };
  for (const mid of [1, 2, 2, 3, 4]) await m.autoCollect(chat, msg(mid, a));
  configure({ collectCriteria: '只收猫咪' });
  await m.autoCollect(chat, msg(5, a));
  assert.deepEqual(judged, [a.url, a.url, a.url]);
});

test('重复图片、隐藏图片和冷却中的候选不会白跑视觉；冷却期间仍积累证据', async () => {
  const m = new StickerManager({});
  m.entries = [{ md5, hidden: true }, { srcKey: 'known' }];
  const calls = [];
  m.judgeImage = async ({ url }) => { calls.push(url); return null; };
  m.judgeCooldownUntil = Date.now() + 30000;
  const media = [image('hidden', { file: md5 + '.png' }), image('known'), image('a')];
  await m.autoCollect(chat, msg(1, ...media));
  m.judgeCooldownUntil = 0;
  await m.autoCollect(chat, msg(2, ...media));
  assert.deepEqual(calls, [image('a').url]);
});

test('QQ 与本地共享每群额度，并发只写一次，日上限到达后其他群也不再判图', async () => {
  configure({ maxCollectPerDay: 2 });
  const list = [];
  let judges = 0;
  const m = new StickerManager({ selfId: '9', async call(method, args) {
    if (method === 'fetch_custom_face_detail') return list;
    assert.equal(method, 'add_custom_face');
    const id = String(list.length + 1);
    list.push({ emoji_id: id, url: args.file });
    return { emoji_id: id };
  } });
  m.judgeImage = async ({ url }) => {
    judges++;
    return { save: true, note: '挥手问好', contentMd5: crypto.createHash('md5').update(url).digest('hex').toUpperCase() };
  };
  const run = async (group, name) => {
    await m.autoCollect(group, msg(name + '1', image(name)));
    return m.autoCollect(group, msg(name + '2', image(name)));
  };
  await Promise.all([run(chat, 'a'), run(chat, 'b')]);
  assert.equal(list.length, 1);
  assert.equal(day(), 1);
  assert.equal(m.collectPeek(Date.now(), chat).ok, false);
  const count = judges;
  await run(chat, 'c');
  assert.equal(judges, count);
  await run('group:2', 'd');
  await run('group:3', 'e');
  assert.equal(judges, count + 1);
  assert.equal(list.length, 2);
  assert.equal(day(), 2);
});

test('QQ 结果未知，换群或 QQ 满后也不补发、不进本地、不重复扣日额度', async () => {
  let adds = 0;
  const m = new StickerManager({ selfId: '9', async call(method) {
    if (method === 'fetch_custom_face_detail') return [];
    adds++;
    throw new Error('timeout');
  } });
  m.judgeImage = async () => ({ save: true, contentMd5: md5 });
  for (const mid of [1, 2]) await m.autoCollect(chat, msg(mid, image('q')));
  configure({ saveToQqFavorites: false });
  for (const mid of [3, 4]) await m.autoCollect('group:2', msg(mid, image('newurl')));
  assert.equal(adds, 1);
  assert.equal(m.entries.length, 0);
  assert.equal(day(), 1);
  assert.equal(m.collectPeek(Date.now(), 'group:2').ok, true);
});

test('本地落盘失败退回小时和当日名额；同一条消息的不同图各有独立标识', async (t) => {
  configure({ saveToQqFavorites: false, maxCollectPerHourPerChat: 3, maxCollectPerDay: 1 });
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'image/png' });
    res.end(req.url === '/x' ? Buffer.concat([png, Buffer.from([1])]) : png);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => server.close(r)));
  const url = 'http://127.0.0.1:' + server.address().port;
  const m = new StickerManager({});
  const options = { automatic: true, chatKey: chat, imageIndex: 2, url, verdict: { save: true, contentMd5: md5 } };
  await assert.rejects(m.collect(1, { ...options, url: url + '/x' }), /不一致/);
  assert.equal(day(), 0);
  assert.equal(m.collectPeek(Date.now(), chat).ok, true);
  assert.equal((await m.collect(1, options)).id, 'collected_1_2');
  assert.equal((await m.collect(1, { chatKey: chat, url: url + '/x' })).id, 'collected_1');
  assert.equal(day(), 1);
});

test('等待 QQ 容量查询时关闭收藏不会写入 QQ 或产生未知回执，配额全部退回', async () => {
  const m = new StickerManager({ selfId: '9', async call(method) {
    assert.equal(method, 'fetch_custom_face_detail');
    configure({ collectEnabled: false });
    return [];
  } });
  m.judgeImage = async () => ({ save: true, contentMd5: md5 });
  for (const mid of [1, 2]) await m.autoCollect(chat, msg(mid, image('a')));
  assert.equal(m.collectionReceipts.hasIntent('9:' + md5), false);
  assert.equal(day(), 0);
  assert.equal(m.collectPeek(Date.now(), chat).ok, true);
  assert.equal(m.entries.length, 0);
});

test('无可靠决定暂缓同一张图，但不影响同一条消息中的其他候选', async () => {
  const m = new StickerManager({});
  const calls = [];
  m.judgeImage = async ({ url }) => { calls.push(url); return null; };
  for (const mid of [1, 2, 3, 4]) await m.autoCollect(chat, msg(mid, image('x'), image('y')));
  assert.deepEqual(calls, [image('x').url, image('y').url]);
});

test('统计只传固定情绪和数量，不传私人备注，不把隐藏表情算进库存', () => {
  const text = stickerMoodSummary([{ localNote: '秘密X挥手', tags: ['早安'] }, { usage: '挥手' }, { hidden: true, desc: '疑惑' }]);
  assert.match(text, /问候2/);
  assert.match(text, /疑惑0/);
  assert.doesNotMatch(text, /秘密X|早安|挥手/);
  assert.equal(stickerMoodSummary([]), '');
});

test('只接收正式布尔决定，忽略推理草稿、过滤、截断、多重调用及错误工具', () => {
  const content = '{"save":true,"note":"贴贴"}';
  const call = { function: { name: 'submit_sticker_pick', arguments: content } };
  const parse = (message, finishReason) => parseStickerPick({ message, finishReason });
  assert.equal(parse({ content }).note, '贴贴');
  assert.equal(parse({ tool_calls: [call] }).save, true);
  assert.equal(parse({ content: '<tool_call><function=submit_sticker_pick><parameter=save>false</parameter></function></tool_call>' }).save, false);
  assert.equal(parse({ reasoning_content: content }), null);
  assert.equal(parse({ content: '举例 ' + content }), null);
  assert.equal(parse({ content: '{"save":"false"}' }), null);
  assert.equal(parse({ content }, 'content_filter'), null);
  assert.equal(parse({ content }, 'length'), null);
  assert.equal(parse({ tool_calls: [call, call] }), null);
  assert.equal(parse({ tool_calls: [{ function: { name: 'other', arguments: content } }] }), null);
});
