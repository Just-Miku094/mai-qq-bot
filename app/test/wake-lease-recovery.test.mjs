import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const root = mkdtempSync(join(tmpdir(), 'wake-lease-'));
process.env.QQ_AGENT_DATA_DIR = root;
process.once('exit', () => rmSync(root, { recursive: true, force: true }));
const { Orchestrator } = await import('../src/core/orchestrator.js');
const { ChatStore } = await import('../src/core/store.js');
const { SessionRegistry } = await import('../src/core/sessions.js');
const { DEFAULT_CONFIG, setRuntimeConfig } = await import('../src/core/config.js');
const key = 'group:1';

function fixture(t) {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.runtime.mode = 'active';
  cfg.runtime.paused = false;
  cfg.allow.groups = ['1'];
  cfg.api.model = 'mock';
  cfg.api.baseUrl = 'http://localhost';
  cfg.store.randomPercent = 100;
  cfg.sticker.enabled = false;
  cfg.memory.consolidateEnabled = false;
  cfg.conversation.mode = 'legacy';
  cfg.conversation.replyGuardEnabled = false;
  cfg.failureNotice = { enabled: false };
  setRuntimeConfig(cfg);
  const store = new ChatStore(0, { dataDir: mkdtempSync(join(root, 'store-')) });
  store.appendIncoming(key, { mid: 1, text: '早上好', senderId: '42', senderName: '成员' });
  const sessions = new SessionRegistry();
  const runner = new Orchestrator({
    store, sessions,
    memory: { formatForPrompt: () => '', formatHandoffForPrompt: () => '', getHandoff: () => null },
    stickers: {}, sender: {},
    onebot: { selfId: '888', getGroupInfo: async () => ({ group_name: 'test' }) }
  });
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('bad request', { status: 400 }));
  t.after(async () => { await runner.abortAll(); store.close(); });
  const check = (state) => {
    assert.equal(store.findByMid(key, 1).state, state);
    assert.equal(store.hasLeasedRun(key), false);
    assert.equal(runner.liveLeases.size, 0);
    assert.equal(runner.runningChats.size, 0);
    assert.equal(runner.controllers.size, 0);
    assert.equal(runner.activeRuns.size, 0);
  };
  return { runner, store, sessions, fetch, check };
}

for (const [message, state] of [['observer failed', 'failed'], ['HTTP 503', 'pending']]) {
  test('领取后观察器抛错仍收回等待会话，消息立即进入 ' + state, async (t) => {
    const { runner, sessions, fetch, check } = fixture(t);
    const waiting = sessions.create({ chatKey: key, trigger: [], status: 'waiting' });
    const error = new Error(message);
    runner.getHeartFlow = () => ({ observeIncoming() { throw error; } });
    await assert.rejects(runner.wake(key, { waitingSessionId: waiting.id }), (e) => e === error);
    assert.equal(sessions.get(waiting.id).status, 'aborted');
    assert.equal(fetch.mock.callCount(), 0);
    check(state);
  });
}

test('准备阶段广播失败叠加会话收尾异常，原错误和消息结算互不遮蔽', async (t) => {
  const { runner, sessions, fetch, check } = fixture(t);
  const setup = new Error('setup failed');
  runner.emit = (type) => { if (type === 'chat-update') throw setup; };
  const finish = sessions.finish.bind(sessions);
  sessions.finish = t.mock.fn((...args) => { finish(...args); throw new Error('finish failed'); });
  await assert.rejects(runner.wake(key), (e) => e === setup);
  assert.equal(sessions.finish.mock.callCount(), 1);
  assert.equal(fetch.mock.callCount(), 0);
  check('failed');
});

for (const unknown of [false, true]) {
  test('领取后作息中断，' + (unknown ? '发送未知必须留待核对' : '无发送则仅归档'), async (t) => {
    const { runner, store, fetch, check } = fixture(t);
    const claim = store.claimUnread.bind(store);
    let id;
    store.claimUnread = (...args) => {
      const lease = claim(...args);
      id = lease.id;
      if (unknown) store.finishSend(store.beginSend(key, id, {}), { error: 'uncertain' });
      return lease;
    };
    const error = Object.assign(new Error('inactive'), { code: 'TIME_CONTROL_INACTIVE' });
    runner.getHeartFlow = () => ({ observeIncoming() { throw error; } });
    await assert.rejects(runner.wake(key), (e) => e === error);
    assert.ok(id);
    assert.equal(fetch.mock.callCount(), 0);
    check(unknown ? 'held' : 'acked');
    assert.equal(store.hasUncertainEffects(id), unknown);
    assert.equal(claim(key), null);
  });
}

test('故障记录器自身异常不能阻止失败结算或把失败返回为无回复', async (t) => {
  const { runner, sessions, fetch, check } = fixture(t);
  const capture = t.mock.fn(() => { throw new Error('incident capture failed'); });
  runner.getIncidentPilot = () => ({ capture });
  const result = await runner.wake(key);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(capture.mock.callCount(), 1);
  assert.equal(result.status, 'error');
  const session = sessions.get(result.sessionId);
  assert.equal(session.status, 'error');
  assert.match(session.error, /400/);
  check('failed');
});
