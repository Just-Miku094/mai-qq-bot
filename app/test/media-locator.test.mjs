import { strict as assert } from 'node:assert';
import { test, after } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'locator-'));
process.env.QQ_AGENT_DATA_DIR = root;
after(() => rmSync(root, { recursive: true, force: true }));
const { ChatStore } = await import('../src/core/store.js');
const { messageVisuals, readVisualUrl } = await import('../src/llm/message-visuals.js');
const key = 'group:3';
const link = suffix => 'http://localhost/' + suffix;
const image = (file, fileId, suffix) => ({ kind: 'image', fromFile: true, file, fileId, url: suffix ? link(suffix) : '' });
const upload = (name, suffix, file_id) => ({ type: 'file', data: { name, file_id, url: suffix ? link(suffix) : '' } });
const refresh = { refresh: true, keepSkipped: true };

function fixture(t, media, message) {
  const store = new ChatStore(0, { dataDir: mkdtempSync(join(root, 'db-')) });
  t.after(() => store.close());
  store.appendIncoming(key, { senderId: '2', mid: 7, text: '[图片]', media });
  const calls = [];
  const onebot = {
    getMsg: async () => ({ message }),
    call: async (...args) => { calls.push(args); return { url: link('new') }; }
  };
  const ctx = { store, onebot, chatKey: key };
  const row = () => store.findByMid(key, 7);
  return { ctx, calls, row, read: (options = refresh) => messageVisuals(ctx, row(), options) };
}

test('刷新给出过期地址却丢失文件号时仍能按当前群和业务号取回', async t => {
  const archived = { ...image('a.png', 'A', 'old'), busid: 9 };
  const f = fixture(t, [archived], [upload('a.png', 'expired')]);
  const [item] = await f.read();
  assert.equal(item.source.fileId, 'A');
  const got = await readVisualUrl(f.ctx, item, undefined, async url => {
    if (url === link('expired')) throw new Error('HTTP 403');
    return url;
  });
  assert.equal(got, link('new'));
  assert.deepEqual(f.calls[0].slice(0, 2), ['get_group_file_url', { group_id: 3, file_id: 'A', busid: 9 }]);
});

test('部分刷新保留原顺序，多次换址不追加过期副本，音轨独立保留', async t => {
  const track = { kind: 'audio', fileId: 'B', file: 'b.mp4', url: link('old') };
  const f = fixture(t, [image('a.png', 'A', 'a'), track, { ...track, kind: 'video', fromFile: true, busid: 6 }],
    [upload('b.mp4', 'now', 'B')]);
  for (let i = 0; i < 2; i++) {
    const out = await f.read();
    assert.deepEqual(out.map(x => x.url), [link('a'), link('now')]);
    assert.equal(out[1].source.busid, 6);
    assert.equal(f.row().media.length, 3);
    assert.deepEqual(f.row().media[1], track);
  }
});

test('同名多文件的片段不靠位置猜文件号，编号明确时按编号更新', async t => {
  const segments = [upload('x.png', 'ambiguous')];
  const f = fixture(t, [image('x.png','A','a'), image('x.png','B','b')], segments);
  assert.deepEqual((await f.read()).map(x => x.url), [link('a'), link('b')]);
  segments[0] = upload('x.png', 'now', 'B');
  assert.deepEqual((await f.read()).map(x => x.url), [link('a'), link('now')]);
  assert.equal(f.row().media.length, 2);
});

test('部分原图缺失也刷新，只有文件名时仍保留失败项', async t => {
  const f = fixture(t, [image('0.png'), image('1.png'), image('2.png','C','c')], [upload('1.png','one','B')]);
  const out = await f.read({ keepSkipped: true });
  assert.equal(out.length, 3);
  assert.equal(out[0].missing, true);
  assert.equal(out[1].url, link('one'));
  assert.equal(out[2].url, link('c'));
});

test('同名但文件号冲突不能拼接成同一附件', async t => {
  const f = fixture(t, [image('x.png', 'A', 'old')], [upload('x.png','wrong','B')]);
  const [item] = await f.read();
  assert.equal(item.source.fileId, 'A');
  assert.equal(item.url, link('old'));
});

test('关闭视频不调用取址，撤回消息不再刷新', async t => {
  const f = fixture(t, [{ kind: 'video', fromFile: true, file: 'x.mp4', fileId: 'V' }], [upload('x.mp4', '', 'V')]);
  const [item] = await f.read({ ...refresh, videoFrames: false });
  assert.equal(item.url, undefined);
  assert.equal(f.calls.length, 0);
  f.ctx.onebot.getMsg = () => assert.fail('unexpected protocol call');
  assert.deepEqual(await messageVisuals(f.ctx, { ...f.row(), eventKind: 'recalled' }, refresh), []);
});

test('协议补齐原图时插入缺少的项目，普通追加仍保留每个新附件', async t => {
  const f = fixture(t, [image('b.png', 'B', 'old')], [upload('a.png', 'a', 'A'), upload('b.png', 'b')]);
  const items = await f.read();
  assert.deepEqual(items.map(x => x.source.fileId), ['A', 'B']);
  f.ctx.store.updateByMid(key, 7, { appendMedia: [image('b.png', 'C', 'c')] });
  assert.deepEqual(f.row().media.map(x => x.fileId), ['A', 'B', 'C']);
});

test('单张普通图片换名后不沿用旧图的表情标记', async t => {
  const f = fixture(t, [{ kind: 'image', file: 'a', isSticker: true, url: 'invalid' }],
    [{ type: 'image', data: { file: 'b', url: link('photo') } }]);
  const [item] = await f.read();
  assert.equal(item.url, link('photo'));
  assert.equal(item.isSticker, false);
  assert.equal(f.row().media.length, 1);
  assert.equal(f.row().media[0].isSticker, undefined);
});
