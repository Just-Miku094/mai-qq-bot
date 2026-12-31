import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-poke-ingress-'));
process.env.QQ_AGENT_DATA_DIR = root;
const { DEFAULT_CONFIG, setRuntimeConfig } = await import('../src/core/config.js');
const { createApp } = await import('../src/console/app.js');
const { resolveContextTier } = await import('../src/llm/prompt.js');
after(() => fs.rmSync(root, { recursive: true, force: true }));

function fixture(t, { enabled = true } = {}) {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.runtime.mode = 'active';
  cfg.allow.groups = ['1', '2', '3', '4', '5', '6'];
  cfg.allow.private = ['42', '46', '888'];
  cfg.blocklist = { 1: ['99'] };
  cfg.memory.consolidateEnabled = false;
  cfg.sticker.enabled = false;
  cfg.timeControl.enabled = false;
  cfg.conversation.pokeReplyEnabled = enabled;
  setRuntimeConfig(cfg);

  const wakes = [], errors = [];
  const app = createApp({ log: message => {
    if (String(message).includes('[ingest]')) errors.push('ingress error');
  } });
  app.onebot.selfInfo = { user_id: 888, nickname: 'bot' };
  app.onebot.getGroupMemberInfo = async () => ({ card: '同名群友' });
  app.orchestrator.onIncoming = key => wakes.push(key);
  t.after(async () => {
    await app.stop();
    assert.deepEqual(errors, []);
  });

  const send = (group, patch = {}) => app.onebot.onEvent({
    post_type: 'notice', notice_type: 'notify', sub_type: 'poke',
    user_id: 42, target_id: 888, self_id: 888,
    ...(group ? { group_id: group } : {}),
    time: 1_796_000_000, ...patch
  });
  const rows = key => app.store.recent(key).map(m => [m.senderId, m.targetUserId, m.state]);
  return { app, send, rows, wakes };
}

test('同名同秒通知按账号和目标区分，只有拍到机器人会排队，重复回声只处理一次', async t => {
  const { app, send, rows, wakes } = fixture(t);
  const key = 'group:1';
  for (const target of [42, '43', 888]) {
    await Promise.all([send(1, { target_id: target }), send(1, { target_id: String(target) })]);
  }
  await send(1, { user_id: 888, target_id: 42 });
  await send(1, { user_id: 99 });
  await send(77);
  assert.deepEqual(rows(key), [['42', '42', 'acked'], ['42', '43', 'acked'], ['42', '888', 'pending']]);
  assert.deepEqual(wakes, [key]);
  assert.equal(app.store.unreadCount(key), 1);
  const [own, other, bot] = app.store.recent(key);
  assert.match(own.text, /戳了自己/);
  assert.doesNotMatch(other.text, /戳了自己|戳了你/);
  assert.match(bot.text, /戳了你/);
  assert.ok([own, other, bot].every(m => m.eventKind === 'poke' && m.senderName === '同名群友'));
  assert.deepEqual(rows('group:77'), []);
});

test('私聊也严格区分自己、未知和拍到机器人，回显不会生成自己的私聊会话', async t => {
  const { app, send, rows, wakes } = fixture(t);
  await send(null, { target_id: 42 });
  await send(null, { target_id: undefined });
  await send(null, { self_id: undefined });
  await send(null, { user_id: 888, target_id: 42 });
  await send(null, { user_id: 888, target_id: 888 });
  assert.deepEqual(rows('private:42'), [['42', '42', 'acked'], ['42', '', 'acked'], ['42', '888', 'pending']]);
  assert.deepEqual(rows('private:888'), []);
  assert.equal(app.store.unreadCount('private:42'), 1);
  assert.deepEqual(wakes, ['private:42']);
});

test('缺失的方向不回填。双方登录号未知时不能让后续登录追认成被拍', async t => {
  const { app, send, rows, wakes } = fixture(t);
  for (const [i, value] of [undefined, null, '', 0, '0', -1, '888x', [888], {}].entries()) {
    await send(2, { target_id: value, time: 1_796_000_000 + i });
  }
  app.onebot.selfInfo = null;
  await send(2, { self_id: undefined, time: 1_796_000_010 });
  await send(null, { user_id: 46, self_id: undefined });
  await send(2, { user_id: 888, target_id: 42 });
  await send(2, { self_id: '888' });
  app.onebot.selfInfo = { user_id: 888 };
  assert.equal(rows('group:2').length, 11);
  for (const m of app.store.recent('group:2').slice(0, 10)) {
    assert.equal(m.targetUserId, '');
    assert.match(m.text, /目标未确认/);
    assert.equal(m.state, 'acked');
  }
  assert.deepEqual(rows('private:46'), [['46', '', 'acked']]);
  assert.deepEqual(rows('group:2').at(-1), ['42', '888', 'pending']);
  assert.deepEqual(wakes, ['group:2']);
});

test('操作者或登录号冲突不得写库，不能用其他字段代替缺失的 user_id', async t => {
  const { send, rows, wakes } = fixture(t);
  for (const patch of [
    { user_id: undefined, sender_id: 42 }, { user_id: 0 }, { user_id: '42x' },
    { operator_id: 43 }, { sender_id: 43 }, { self_id: 777 }, { self_id: 0 }
  ]) await send(3, patch);
  assert.deepEqual(rows('group:3'), []);
  assert.deepEqual(wakes, []);
  await send(3, { sender_id: '42', operator_id: 42 });
  assert.deepEqual(rows('group:3'), [['42', '888', 'pending']]);
  assert.deepEqual(wakes, ['group:3']);
});

test('同群内排队或查名期间切换账号，旧通知不得迟到入库或唤醒', async t => {
  const { app, send, rows, wakes } = fixture(t);
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  app.onebot.getGroupMemberInfo = async () => {
    started.resolve();
    return pending.promise;
  };
  const first = send(4, { self_id: undefined });
  await started.promise;
  const second = send(4, { user_id: 43, self_id: undefined, target_id: 999 });
  app.onebot.selfInfo = { user_id: 999 };
  pending.resolve({ nickname: '同名群友' });
  await Promise.all([first, second]);
  assert.deepEqual(rows('group:4'), []);
  assert.deepEqual(wakes, []);
});

test('关闭必回时，拍机器人仍走普通概率，自拍和旁人互动不进入普通唤醒', async t => {
  const { app, send, rows, wakes } = fixture(t, { enabled: false });
  for (const target of [42, 43, 888]) await send(5, { target_id: target });
  const key = 'group:5';
  assert.deepEqual(rows(key), [['42', '42', 'acked'], ['42', '43', 'acked'], ['42', '888', 'pending']]);
  assert.deepEqual(wakes, [key]);
  const input = { triggerEntries: app.store.peekUnread(key, 10), selfId: '888', cfg: { randomPercent: 32 } };
  assert.equal(resolveContextTier({ ...input, roll: 90 }).shouldRespond, false);
  assert.equal(resolveContextTier({ ...input, roll: 15 }).shouldRespond, true);
});
