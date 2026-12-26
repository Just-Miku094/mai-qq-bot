import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'media-recall-session-'));
process.env.QQ_AGENT_DATA_DIR = root;
test.after(() => rmSync(root, { recursive: true, force: true }));
const { ChatStore } = await import('../src/core/store.js');
const { markRecalled } = await import('../src/console/recall-sync.js');
const { AcpSessionPool } = await import('../src/maibot/acp-session-pool.js');
const reads = await import('../src/core/media-reads.js');

function db(t) {
  const store = new ChatStore(0, { dataDir: mkdtempSync(join(root, 'db-')) });
  t.after(() => store.close());
  return store;
}
function turn(pool, key, value) {
  const text = '【过去状态】\n[12-20 11:21] #-7 A：' + value + '\n【本次唤醒】\n[12-20 11:22] #9 A：接着说';
  return pool.prepareTurn({ sessionKey: key, messages: [{ role: 'user', content: text }], buildSeedBlocks: () => [] });
}
function save(pool, key, plan) {
  pool.commitSuccess(key, { sessionId: 'session', mode: plan.mode, snapshot: plan.snapshot });
}

for (const placeholder of ['[消息已撤回]', '[已撤回]']) {
  test('已看过的内容换成 ' + placeholder + ' 时重建一次，后续不因同一占位反复重建', () => {
    const pool = new AcpSessionPool();
    save(pool, 'chat', turn(pool, 'chat', '[图片]'));
    const rebuilt = turn(pool, 'chat', placeholder);
    assert.equal(rebuilt.mode, 'seed');
    save(pool, 'chat', rebuilt);
    assert.equal(turn(pool, 'chat', placeholder).mode, 'resume-turn');
  });
}

test('撤回使当前聊天换用新的会话标识，同号和相邻群不受影响，迟到结果写回旧键也无法复用', t => {
  const store = db(t);
  const other = db(t);
  const pool = new AcpSessionPool();
  const key = (chat, source = store) => 'qq-agent:' + chat + ':' + reads.recallRevision(source, chat);
  const group = 'group:1';
  const scopes = [group, 'group:10', 'private:1'];
  for (const chat of scopes) store.appendIncoming(chat, { mid: -7, text: '[图片]', senderId: '4' }, { recordOnly: true });
  const old = scopes.map(s => key(s));
  const previous = key(group, other);
  const plan = turn(pool, old[0], '[图片]');
  assert.equal(markRecalled(store, group, 100), null);
  assert.equal(key(group), old[0]);
  markRecalled(store, group, -7);
  const rotated = key(group);
  assert.notEqual(rotated, old[0]);
  assert.equal(key(group, other), previous);
  assert.deepEqual(scopes.slice(1).map(s => key(s)), old.slice(1));
  save(pool, old[0], plan);
  assert.equal(turn(pool, rotated, '新内容').mode, 'seed');
  save(pool, rotated, turn(pool, rotated, '新内容'));
  markRecalled(store, group, -7);
  assert.equal(key(group), rotated);
  assert.equal(turn(pool, key(group), '新内容').mode, 'resume-turn');
  store.appendIncoming(group, { mid: 3, text: '其他', senderId: '4' });
  markRecalled(store, group, 3);
  assert.notEqual(key(group), rotated);
});
