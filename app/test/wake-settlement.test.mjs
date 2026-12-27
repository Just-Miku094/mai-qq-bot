import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const root = mkdtempSync(join(tmpdir(), 'qq-settlement-'));
process.env.QQ_AGENT_DATA_DIR = root;
after(() => rmSync(root, { recursive: true, force: true }));
const { DEFAULT_CONFIG, setRuntimeConfig } = await import('../src/core/config.js');
const { Orchestrator } = await import('../src/core/orchestrator.js');
const { SessionRegistry } = await import('../src/core/sessions.js');
const { ChatStore } = await import('../src/core/store.js');
const key = 'group:1';

function fixture(t, extra = {}) {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.runtime = { ...cfg.runtime, mode: 'active', paused: false };
  cfg.allow.groups = ['1'];
  cfg.api.model = 'mock';
  cfg.api.baseUrl = 'http://localhost';
  cfg.conversation.mode = 'legacy';
  cfg.conversation.replyGuardEnabled = false;
  cfg.memory.consolidateEnabled = false;
  cfg.sticker.enabled = false;
  setRuntimeConfig(cfg);
  const store = new ChatStore(0, { dataDir: mkdtempSync(join(root, 'store-')) });
  const sessions = new SessionRegistry();
  const send = t.mock.fn(async () => ({ sent: [], failed: [] }));
  const runner = new Orchestrator({
    store, sessions,
    sender: { sendTextBatch: send },
    memory: { formatForPrompt: () => '', formatHandoffForPrompt: () => '' },
    onebot: { selfId: '888', selfNickname: 'bot', getGroupInfo: async () => ({ group_name: 'test' }) },
    stickers: {}, ...extra
  });
  t.after(async () => { await runner.abortAll(); await sessions.drainWrites(); store.close(); });
  store.appendIncoming(key, { mid: 1, text: '@bot 在吗', senderId: '42', senderName: 'test', mentionsSelf: true });
  return { cfg, runner, store, sessions, send };
}

for (const hook of ['observeRunCompleted', 'captureTurn', 'session-end']) {
  test('确认消息后 ' + hook + ' 抛错不能触发失败兜底或二次收尾', async (t) => {
    const fail = t.mock.fn(() => { throw new Error('observer failure'); });
    const { runner, store, sessions, send } = fixture(t, {
      getHeartFlow: () => hook === 'observeRunCompleted' ? { observeRunCompleted: fail } : null,
      livingMemory: hook === 'captureTurn' ? { captureTurn: fail } : null,
      emit: (type) => { if (type === hook) fail(); }
    });
    const finish = t.mock.method(sessions, 'finish');
    const failLease = t.mock.method(store, 'failLease');
    t.mock.method(globalThis, 'fetch', async () => Response.json({
      choices: [{ message: { content: '无需额外发送' } }], usage: { total_tokens: 10 }
    }));
    const result = await runner.wake(key);
    assert.equal(fail.mock.callCount(), 1);
    assert.equal(store.findByMid(key, 1).state, 'acked');
    assert.equal(failLease.mock.callCount(), 0);
    assert.equal(finish.mock.callCount(), 1);
    assert.equal(send.mock.callCount(), 0);
    assert.equal(result.status, 'noreply');
    assert.equal(sessions.get(result.sessionId).status, 'noreply');
  });
}

for (const state of ['sending', 'unknown']) {
  test('普通异常发生时已有 ' + state + ' 外发，不能追加兜底或自动重放', async (t) => {
    const { runner, store, send } = fixture(t);
    const request = t.mock.method(globalThis, 'fetch', async () => {
      const [runId] = runner.liveLeases;
      const op = store.beginSend(key, runId, { text: 'test' });
      if (state === 'unknown') store.finishSend(op, { error: 'timeout' });
      return new Response('bad request', { status: 400 });
    });
    await runner.wake(key);
    assert.equal(request.mock.callCount(), 1);
    assert.equal(store.findByMid(key, 1).state, 'held');
    assert.equal(store.autoReleaseResolvedHeld().released.length, 0);
    assert.equal(store.recoverExpired(Date.now() + 600_000), 0);
    assert.equal(store.claimUnread(key), null);
    assert.equal(send.mock.callCount(), 0);
  });
}

for (const mode of ['paused', 'observe']) {
  test('处理期间切到 ' + mode + '，普通异常不尝试发送兜底', async (t) => {
    const { cfg, runner, send } = fixture(t);
    const request = t.mock.method(globalThis, 'fetch', async () => {
      if (mode === 'paused') runner.setPaused(true);
      else setRuntimeConfig({ ...cfg, runtime: { ...cfg.runtime, mode } });
      return new Response('bad request', { status: 400 });
    });
    await runner.wake(key);
    assert.equal(request.mock.callCount(), 1);
    assert.equal(send.mock.callCount(), 0);
  });
}

test('模型已完成但确认写库失败，不能自动重放或追加兜底', async (t) => {
  const { runner, store, sessions, send } = fixture(t);
  t.mock.method(store, 'ackLease', () => { throw new Error('HTTP 503 during commit'); });
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({
    choices: [{ message: { content: 'done' } }], usage: { total_tokens: 10 }
  }));
  const result = await runner.wake(key);
  assert.equal(request.mock.callCount(), 1);
  assert.equal(result.status, 'error');
  assert.match(sessions.get(result.sessionId).error, /during commit/);
  assert.equal(store.findByMid(key, 1).state, 'failed');
  assert.equal(store.hasLeasedRun(key), false);
  assert.equal(send.mock.callCount(), 0);
});

test('生命周期事务回滚后补确认，不重跑模型、不重复结束会话', async (t) => {
  const { cfg, runner, store, sessions, send } = fixture(t);
  cfg.conversation.mode = 'lifecycle';
  setRuntimeConfig(cfg);
  const commit = t.mock.method(store, 'commitLifecycleRun', () => { throw new Error('rolled back'); });
  const ack = t.mock.method(store, 'ackLease');
  const finish = t.mock.method(sessions, 'finish');
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({
    choices: [{ message: { content: 'done' } }], usage: { total_tokens: 10 }
  }));
  const result = await runner.wake(key);
  assert.equal(request.mock.callCount(), 1);
  assert.equal(commit.mock.callCount(), 1);
  assert.equal(ack.mock.callCount(), 1);
  assert.equal(finish.mock.callCount(), 1);
  assert.equal(result.status, 'noreply');
  assert.equal(sessions.get(result.sessionId).threadError, 'rolled back');
  assert.equal(store.findByMid(key, 1).state, 'acked');
  assert.equal(send.mock.callCount(), 0);
});

test('失败记账自身也出错时不发兜底，释放运行标记交给持久化恢复', async (t) => {
  const { runner, store, sessions, send } = fixture(t);
  const fail = t.mock.method(store, 'failLease', () => { throw new Error('storage unavailable'); });
  t.mock.method(globalThis, 'fetch', async () => new Response('bad request', { status: 400 }));
  const result = await runner.wake(key);
  assert.equal(result.status, 'error');
  assert.equal(sessions.get(result.sessionId).status, 'error');
  assert.equal(runner.runningChats.size, 0);
  assert.equal(runner.liveLeases.size, 0);
  assert.equal(send.mock.callCount(), 0);
  fail.mock.restore();
  assert.equal(store.recoverExpired(Date.now() + 600_000, { live: runner.liveLeases }), 1);
  assert.equal(store.hasLeasedRun(key), false);
});

for (const path of ['success', 'failure', 'rollback']) {
  test('无输入租约时只清理已知外发，保留未知记录 ' + path, async (t) => {
    const { cfg, store, sessions, runner } = fixture(t);
    const { commitWake, failWake } = await import('../src/core/wake-settlement.js');
    const mode = path === 'rollback' ? 'lifecycle' : 'legacy';
    cfg.conversation.mode = mode;
    setRuntimeConfig(cfg);
    const session = sessions.create({ chatKey: key, trigger: [] });
    session.leaseId = session.id;
    store.finishSend(store.beginSend(key, session.id, {}), { messageId: 'confirmed' });
    store.finishSend(store.beginSend(key, session.id, {}), { error: 'unknown' });
    const complete = t.mock.method(store, 'completeRun');
    if (path === 'failure') {
      failWake(runner, key, { session, error: new Error('model error') });
    } else {
      if (path === 'rollback') t.mock.method(store, 'commitLifecycleRun', () => { throw new Error('rollback'); });
      commitWake(runner, key, session, { conversation: { mode }, triggerEntries: [] }, {});
      if (path === 'rollback') assert.equal(session.threadError, 'rollback');
    }
    assert.equal(complete.mock.callCount(), 1);
    assert.equal(complete.mock.calls[0].arguments[0], session.id);
    const rows = store.db.prepare('SELECT state FROM outbox WHERE run_id = ?').all(session.id);
    assert.deepEqual(rows.map((r) => r.state), ['unknown']);
    assert.equal(store.findByMid(key, 1).state, 'pending');
    sessions.finish(session.id, 'done');
  });
}
