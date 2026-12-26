import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

process.env.QQ_AGENT_DATA_DIR = mkdtempSync(join(tmpdir(), 'qq-wake-'));
const testDir = process.env.QQ_AGENT_DATA_DIR;
after(() => rmSync(testDir, { recursive: true, force: true }));
const { DEFAULT_CONFIG, setRuntimeConfig } = await import('../src/core/config.js');
const { Orchestrator } = await import('../src/core/orchestrator.js');
const key = 'group:1';

function fixture(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: new Date(2026, 6, 1, 12).getTime() });
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.runtime = { ...cfg.runtime, mode: 'active', paused: false };
  cfg.api.model = 'test-model';
  cfg.allow.groups = ['1'];
  cfg.store.randomPercent = 50;
  cfg.store.keywords = [];
  cfg.conversation.mode = 'legacy';
  setRuntimeConfig(cfg);
  const current = new Map();
  const sessions = {
    current,
    create: (data) => {
      const session = { ...data, id: 's1' };
      current.set(session.id, session);
      return session;
    },
    update() {},
    discard: (id) => current.delete(id),
    finish: (id, status) => { current.get(id).status = status; }
  };
  const store = {
    listChats: () => [key], heldCount: () => 0, hasLeasedRun: () => false,
    peekUnread: () => [{ id: 1, senderId: '42', text: '今天下雨了' }],
    unreadCount: () => 0, markAllRead: () => 1, markRead: t.mock.fn(() => 1),
    claimUnread: t.mock.fn(() => null) // 无论是否命中，均不领取消息或执行模型。
  };
  const runner = new Orchestrator({ store, sessions, onebot: { selfId: '888' }, random: () => Math.random() });
  t.mock.method(Math, 'random', () => 0.01);
  t.after(() => runner.abortAll());
  return { runner, store, sessions, cfg };
}

test('等待会话首次更新失败时一并收回会话和定时器', (t) => {
  const { runner, sessions } = fixture(t);
  const wake = t.mock.method(runner, 'wake', async () => {});
  sessions.update = t.mock.fn(() => { throw new Error('update failed'); });
  runner.scheduleWake(key, 500);
  assert.equal(sessions.update.mock.callCount(), 1);
  assert.notEqual(sessions.current.get('s1')?.status, 'waiting');
  assert.equal(runner.pendingWake.has(key), false);
  t.mock.timers.tick(1000);
  assert.equal(wake.mock.callCount(), 0);
});

test('手动唤醒读取未读数失败，原定时器仍准时复用等待会话', (t) => {
  const { runner, store, sessions } = fixture(t);
  const wake = t.mock.method(runner, 'wake', async () => {});
  runner.scheduleWake(key, 500);
  assert.equal(sessions.current.get('s1')?.status, 'waiting');
  const failure = new Error('unread failed');
  store.unreadCount = t.mock.fn(() => { throw failure; });
  t.mock.timers.tick(300);
  try {
    assert.equal(runner.requestManualWake(key).ok, false);
  } catch (error) {
    assert.equal(error, failure);
  }
  assert.equal(store.unreadCount.mock.callCount(), 1);
  t.mock.timers.tick(199);
  assert.equal(wake.mock.callCount(), 0);
  t.mock.timers.tick(1);
  assert.equal(wake.mock.callCount(), 1);
  assert.equal(wake.mock.calls[0].arguments[1].waitingSessionId, 's1');
});

test('暂停立即收回等待会话，恢复后不会被旧定时器唤醒', (t) => {
  const { runner, sessions } = fixture(t);
  const wake = t.mock.method(runner, 'wake', async () => {});
  runner.scheduleWake(key, 500, { direct: true });
  assert.equal(sessions.current.get('s1')?.status, 'waiting');
  runner.setPaused(true);
  const waiting = sessions.current.get('s1')?.status === 'waiting';
  runner.setPaused(false);
  t.mock.timers.tick(1000);
  assert.deepEqual({ waiting, wakes: wake.mock.callCount() }, { waiting: false, wakes: 0 });
});

for (const control of ['作息', '群开关']) {
  test(control + '取消排程后，新批次不沿用上次命中的概率判定', async (t) => {
    const { runner, store, sessions, cfg } = fixture(t);
    runner.scheduleWake(key, 500);
    assert.equal(sessions.current.get('s1')?.status, 'waiting');
    if (control === '作息') {
      const windows = [{ days: [1, 2, 3, 4, 5, 6, 7], start: '01:00', end: '02:00' }];
      setRuntimeConfig({ ...cfg, timeControl: { enabled: true, schedule: { mode: 'custom', windows } } });
      runner.enforceTimeControl();
      setRuntimeConfig(cfg);
    } else {
      store.heldCount = () => 1;
      runner.enforceChatControl(key);
      store.heldCount = () => 0;
    }
    assert.equal(runner.pendingWake.has(key), false);
    assert.notEqual(sessions.current.get('s1')?.status, 'waiting');
    store.peekUnread = () => [{ id: 2, senderId: '43', text: '明天带伞' }];
    Math.random.mock.mockImplementation(() => 0.99);
    await runner.wake(key);
    assert.equal(store.claimUnread.mock.callCount(), 0);
    assert.deepEqual(store.markRead.mock.calls[0]?.arguments, [key, [2]]);
  });
}


test('重复排程只保留最后一次预判，等待上限仍按第一条计算', (t) => {
  const { runner, sessions, cfg } = fixture(t);
  setRuntimeConfig({ ...cfg, maxBatchWaitMs: 1000 });
  const wake = t.mock.method(runner, 'wake', async () => {});
  const created = t.mock.method(sessions, 'create');
  const first = Date.now();
  runner.scheduleWake(key, 800);
  t.mock.timers.tick(600);
  runner.random = () => 0.13;
  runner.scheduleWake(key, 800);
  assert.equal(created.mock.callCount(), 1);
  assert.equal(sessions.current.get('s1').waitUntil, first + 1000);
  t.mock.timers.tick(399);
  assert.equal(wake.mock.callCount(), 0);
  t.mock.timers.tick(1);
  assert.equal(wake.mock.callCount(), 1);
  const [, options] = wake.mock.calls[0].arguments;
  assert.equal(options.queuedAt, first);
  assert.equal(options.waitingSessionId, 's1');
  assert.equal(options.pendingRoll.roll, 13);
  assert.equal(runner.pendingWake.size, 0);
});

test('直接互动不被普通消息延后，手动接管后不重复执行', (t) => {
  const { runner, store } = fixture(t);
  const wake = t.mock.method(runner, 'wake', async () => {});
  store.unreadCount = () => 1;
  runner.scheduleWake(key, 100, { direct: true });
  runner.scheduleWake(key, 700);
  t.mock.timers.tick(100);
  assert.equal(wake.mock.callCount(), 1);
  runner.scheduleWake(key, 300);
  assert.deepEqual(runner.requestManualWake(key), { ok: true, mode: 'unread' });
  t.mock.timers.tick(1000);
  assert.equal(wake.mock.callCount(), 2);
  const [, options] = wake.mock.calls[1].arguments;
  assert.equal(options.manual, true);
  assert.equal(options.waitingSessionId, 's1');
  assert.equal(runner.pendingWake.size, 0);
});

test('等待事件回调重排同一聊天时，旧定时器不抢走新批次', (t) => {
  const { runner } = fixture(t);
  const wake = t.mock.method(runner, 'wake', async () => {});
  runner.emit = (type) => {
    if (type === 'session-start') runner.scheduleWake(key, 500);
  };
  runner.scheduleWake(key, 100);
  t.mock.timers.tick(100);
  assert.equal(wake.mock.callCount(), 0);
  t.mock.timers.tick(400);
  assert.equal(wake.mock.callCount(), 1);
  assert.equal(wake.mock.calls[0].arguments[1].waitingSessionId, 's1');
});

test('实际派发沿用本批预判，等待过程中随机值变化不影响命中', async (t) => {
  const { runner, store, sessions } = fixture(t);
  runner.scheduleWake(key, 100);
  assert.equal(sessions.current.get('s1').status, 'waiting');
  Math.random.mock.mockImplementation(() => 0.99);
  t.mock.timers.tick(100);
  await Promise.all(runner.runTasks);
  assert.equal(store.claimUnread.mock.callCount(), 1);
  assert.equal(store.markRead.mock.callCount(), 0);
  assert.equal(runner.runTasks.size, 0);
});
