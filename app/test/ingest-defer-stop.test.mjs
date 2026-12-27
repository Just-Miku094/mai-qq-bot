// #85 停服竞态：慢富化正在等待时 stop() 不能陪它等完预算，
// 也不能把 deferred 行留在库里（应当立即按占位符放行）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-ingest-stop-'));
process.env.QQ_AGENT_DATA_DIR = root;
process.env.QQ_AGENT_SKIP_INDEX_WARM = '1';
process.env.QQ_AGENT_SKIP_NETWORK_PROBES = '1';
process.on('exit', () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 句柄 */ } });

const { DEFAULT_CONFIG, updateConfig } = await import('../src/core/config.js');
const { createApp } = await import('../src/console/app.js');
const { ChatStore } = await import('../src/core/store.js');

const cfg = structuredClone(DEFAULT_CONFIG);
cfg.runtime = { ...cfg.runtime, mode: 'active' };
cfg.allow = { ...cfg.allow, groups: ['1'], private: [] };
cfg.messageTypes = { ...cfg.messageTypes, enrichTimeoutMs: 5000 };
cfg.api = { ...cfg.api, baseUrl: '', apiKey: '', model: 'mock-model' };
updateConfig(cfg);

function freePort() {
  return new Promise((resolve) => {
    const server = http.createServer();
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

test('stop() 会中止慢富化并放行 deferred，而不是等满 5 秒', async () => {
  const port = await freePort();
  updateConfig({ server: { ...DEFAULT_CONFIG.server, host: '127.0.0.1', port, token: '' } });
  const app = createApp({ log: () => {} });
  app.onebot.connect = async () => {};
  app.onebot.selfInfo = { user_id: 888, nickname: 'bot' };
  const late = Promise.withResolvers();
  const calls = [];
  let wakes = 0;
  app.onebot.getMsg = (_mid, signal) => { calls.push(signal); return late.promise; };
  app.orchestrator.onIncoming = () => { wakes++; };
  await app.start();

  const post = (mid) => app.onebot.onEvent({
    post_type: 'message', message_type: 'group', group_id: 1, message_id: mid,
    time: Math.floor(Date.now() / 1000),
    sender: { user_id: 42, nickname: '群友' },
    message: [
      { type: 'reply', data: { id: '9000' } },
      { type: 'text', data: { text: '看这个' } }
    ]
  });
  await post(7001);
  await post(7002);
  const queued = app.store.findByMid('group:1', 7002);
  assert.equal(queued.state, 'deferred');
  const before = app.store.recent('group:1', { limit: 10 }).find((row) => Number(row.mid) === 7001);
  assert.equal(before.state, 'deferred');

  const started = Date.now();
  await app.stop();
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1500, `stop 不应等满富化预算，实际 ${elapsed}ms`);

  assert.equal(calls.length, 1, '排队富化在终止后不可再访问协议端');
  assert.equal(calls[0].aborted, true);
  late.resolve({ message: 'late', group_id: 1 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(wakes, 0);

  // stop 关闭旧库后重新打开，确认行已经被放行而不是永远 deferred。
  const reopened = new ChatStore(0, { dataDir: root, filename: 'messages.sqlite' });
  try {
    const after = reopened.getMessage('group:1', before.id);
    const second = reopened.getMessage('group:1', queued.id);
    assert.equal(second.state, 'pending');
    assert.doesNotMatch(second.text + after.text, /late/);
    assert.equal(after.state, 'pending', '停服时应按占位符放行');
    assert.match(after.text, /\[引用消息\]看这个/);
  } finally {
    reopened.close();
  }
});
