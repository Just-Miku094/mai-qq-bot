import assert from 'node:assert/strict';
import { once } from 'node:events';
import { promises as fsp, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, get } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setImmediate as yieldTurn, setTimeout as wait } from 'node:timers/promises';

const home = mkdtempSync(join(tmpdir(), 'qq-shutdown-'));
process.env.QQ_AGENT_DATA_DIR = home;
process.env.QQ_AGENT_SKIP_INDEX_WARM = '1';
process.env.QQ_AGENT_SKIP_NETWORK_PROBES = '1';
process.env.QQ_AGENT_SKIP_ACP_AUTO_PRUNE = '1';
process.once('exit', () => rmSync(home, { force: true, recursive: true }));

const { DEFAULT_CONFIG, setRuntimeConfig } = await import('../src/core/config.js');
const { createApp } = await import('../src/console/app.js');
const { createSendChain } = await import('../src/core/util.js');
const { mediaBudgetStats, withMediaBudget, mediaDownload } = await import('../src/core/media-budget.js');
const { openMediaIntake } = await import('../src/core/media-lifecycle.js');
const { withMediaInput, runMediaProcess } = await import('../src/tools/media-process.js');

function fixture(t, grace = 3000, port) {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.server = { ...cfg.server, host: '127.0.0.1', singleInstanceLock: false, token: '', port };
  cfg.runtime = { ...cfg.runtime, mode: 'observe', paused: false };
  cfg.allow = { ...cfg.allow, groups: ['1'], private: [] };
  cfg.api = { ...cfg.api, model: '', baseUrl: '', apiKey: '' };
  for (const key of ['autoUpdate', 'dailyMoments', 'lifeFeed', 'proactive', 'plugins', 'skills', 'livingMemory']) {
    cfg[key] = { ...cfg[key], enabled: false };
  }
  setRuntimeConfig(cfg);
  openMediaIntake();
  const app = createApp({ log() {}, shutdownGraceMs: grace });
  app.onebot.connect = async () => {};
  app.onebot.call = app.onebot.callViaWs = async () => { throw new Error('unexpected protocol action'); };
  t.after(() => app.stop());
  return app;
}

function assertReleased() {
  const { active, reservedBytes, queued } = mediaBudgetStats();
  assert.deepEqual([active, reservedBytes, queued], [0, 0, 0]);
}
const aborted = { name: 'AbortError' };

test('shutdown is idempotent, blocks fresh events immediately and lets the accepted turn finish', async t => {
  const { orchestrator, onebot, store, ...app } = fixture(t);
  const release = Promise.withResolvers();
  const owner = new AbortController();
  const finished = [];
  const task = release.promise.then(() => {
    finished.push(owner.signal.aborted ? 'aborted' : 'completed');
    orchestrator.runTasks.delete(task);
    orchestrator.controllers.delete('group:1');
  });
  orchestrator.controllers.set('group:1', owner);
  orchestrator.runTasks.add(task);
  const stopTransport = t.mock.method(onebot, 'close');
  const closeStore = t.mock.method(store, 'close');
  const stopping = app.stop();
  assert.strictEqual(stopping, app.stop());
  assert.equal(orchestrator.draining, true);
  assert.equal(owner.signal.aborted, false);
  await onebot.onEvent({
    post_type: 'message', message_type: 'group', group_id: 1, message_id: 2112,
    time: Math.floor(Date.now() / 1000), sender: { user_id: 22, nickname: 'test' },
    message: [{ type: 'text', data: { text: 'late' } }]
  });
  assert.ok(!store.findByMid('group:1', 2112));
  orchestrator.scheduleWake('group:1');
  assert.equal(orchestrator.wakeQueue.size, 0);
  await yieldTurn();
  assert.equal(stopTransport.mock.callCount() + closeStore.mock.callCount(), 0);
  release.resolve();
  await stopping;
  assert.deepEqual(finished, ['completed']);
  assert.strictEqual(app.stop(), stopping);
  assert.equal(stopTransport.mock.callCount(), 1);
  assert.equal(closeStore.mock.callCount(), 1);
});

test('shutdown drops waiters and closes media intake while active pipelines retain nested work', async t => {
  const app = fixture(t);
  const finish = Promise.withResolvers();
  const ready = Promise.withResolvers();
  let started = 0;
  const run = () => withMediaBudget({ bytes: 4 }, async signal => {
    if (++started === 2) ready.resolve();
    await finish.promise;
    signal.throwIfAborted();
    return withMediaBudget({ bytes: 4 }, () => 42);
  });
  const first = run(), second = run();
  await ready.promise;
  const queued = assert.rejects(run(), aborted);
  assert.equal(mediaBudgetStats().queued, 1);
  const stopping = app.stop();
  await Promise.all([queued, assert.rejects(run(), aborted)]);
  assert.equal(mediaBudgetStats().active, 2);
  assert.equal(mediaBudgetStats().queued, 0);
  assert.equal(started, 2);
  finish.resolve();
  assert.deepEqual(await Promise.all([first, second]), [42, 42]);
  await stopping;
  assertReleased();
  await assert.rejects(run(), aborted);
});

test('shutdown aborts stalled downloads and turn controllers after grace before closing storage', async t => {
  const app = fixture(t, 100);
  const ready = Promise.withResolvers();
  const owner = new AbortController();
  app.orchestrator.controllers.set('group:1', owner);
  const task = once(owner.signal, 'abort').then(() => {
    app.orchestrator.controllers.delete('group:1');
    app.orchestrator.runTasks.delete(task);
  });
  app.orchestrator.runTasks.add(task);
  const order = [];
  const originalClose = app.store.close.bind(app.store);
  t.mock.method(app.store, 'close', () => { order.push('close'); return originalClose(); });
  const pending = assert.rejects(withMediaBudget({ bytes: 4 }, () => mediaDownload(null, signal => {
    ready.resolve();
    return once(signal, 'abort').then(() => {
      order.push('abort');
      signal.throwIfAborted();
    });
  })), aborted);
  await ready.promise;
  const at = performance.now();
  const stopping = app.stop();
  assert.equal(owner.signal.aborted, false);
  await stopping;
  assert.ok(performance.now() - at >= 75);
  assert.equal(owner.signal.aborted, true);
  assert.equal(app.orchestrator.runTasks.size, 0);
  assert.deepEqual(order, ['abort', 'close']);
  await pending;
  assertReleased();
});

test('shutdown settles a queued send receipt before closing transport or storage', async t => {
  const app = fixture(t);
  const chain = createSendChain();
  const release = Promise.withResolvers();
  const order = [];
  app.sender.chains.set('group:1', chain);
  for (const [target, name] of [[app.onebot, 'transport'], [app.store, 'storage']]) {
    const close = target.close.bind(target);
    t.mock.method(target, 'close', () => { order.push(name); return close(); });
  }
  const send = chain(async () => { await release.promise; order.push('receipt'); });
  const stopping = app.stop();
  await yieldTurn();
  assert.deepEqual(order, []);
  release.resolve();
  await Promise.all([stopping, send]);
  assert.deepEqual(order, ['receipt', 'transport', 'storage']);
});

test('shutdown during startup prevents resumed connection callbacks from starting background jobs', async t => {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  const app = fixture(t, 3000, port);
  const connect = Promise.withResolvers(), ready = Promise.withResolvers();
  app.onebot.connect = () => { ready.resolve(); return connect.promise; };
  const recovery = t.mock.method(app.orchestrator, 'startRecoveryLoop');
  const starting = app.start();
  await Promise.race([ready.promise, starting]);
  assert.equal(app.server.listening, true);
  const stopping = app.stop();
  connect.resolve();
  assert.equal(await starting, null);
  await stopping;
  assert.equal(app.server.listening, false);
  assert.equal(await app.start(), null);
  assert.equal(recovery.mock.callCount(), 0);
});

test('shutdown returns 503 on new HTTP requests while the original client finishes', async t => {
  const app = fixture(t);
  const received = Promise.withResolvers(), finish = Promise.withResolvers();
  app.addRoute('GET', '/api/fixture', async (_req, res) => {
    received.resolve();
    await finish.promise;
    res.end('ok');
  });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const { port } = app.server.address();
  const read = () => new Promise((resolve, reject) => {
    get({ host: '127.0.0.1', port, path: '/api/fixture', agent: false }, response => {
      response.resume();
      response.on('end', () => resolve(response.statusCode));
      response.on('error', reject);
    }).on('error', reject);
  });
  const active = read();
  await Promise.race([received.promise, active.then(code => { throw new Error('fixture returned early: ' + code); })]);
  const stopping = app.stop();
  try { assert.equal(await read(), 503); }
  finally { finish.resolve(); }
  assert.equal(await active, 200);
  await stopping;
  assert.equal(app.server.listening, false);
});

test('shutdown reaps the active process group and removes its private input before returning', async t => {
  if (process.platform !== 'linux') return;
  const app = fixture(t, 100);
  const started = Promise.withResolvers();
  let privateDir;
  const command = `
    const { spawn } = require('node:child_process');
    const helper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: 'inherit' });
    // Publish the two PIDs together. An empty file must never signal readiness.
    const fs = require('node:fs');
    const ready = process.argv[1];
    fs.writeFileSync(ready + '.tmp', JSON.stringify([process.pid, helper.pid]), { flag: 'wx' });
    fs.renameSync(ready + '.tmp', ready);
  `;
  const job = withMediaBudget({ bytes: 4 }, () => withMediaInput(Buffer.from('data'), null, async file => {
    privateDir = dirname(file);
    const ready = join(privateDir, 'ready');
    started.resolve(ready);
    await runMediaProcess(process.execPath, ['-e', command, ready], null, { timeout: 12000 });
  }));
  const cancelled = assert.rejects(job, aborted);
  const ready = await started.promise;
  for (let n = 0; n < 200 && !existsSync(ready); n++) await wait(20);
  const children = JSON.parse(readFileSync(ready, 'utf8'));
  assert.equal(children.length, 2);
  const alive = () => children.some(pid => existsSync('/proc/' + pid));
  await app.stop();
  assert.equal(existsSync(privateDir), false);
  assert.equal(existsSync('/proc/' + children[0]), false);
  await cancelled;
  // The kernel may transfer an orphan to init briefly before reaping it.
  for (let n = 0; n < 80 && alive(); n++) await wait(15);
  assert.equal(alive(), false);
  assertReleased();
});

test('shutdown never grants an old asynchronous callback a lease from a newer generation', async t => {
  const app = fixture(t);
  const release = Promise.withResolvers();
  const attempted = t.mock.fn();
  let late;
  await withMediaBudget({ bytes: 4 }, async () => {
    late = release.promise.then(() => withMediaBudget({ bytes: 4 }, attempted));
  });
  await app.stop();
  openMediaIntake();
  const checked = assert.rejects(late, aborted);
  release.resolve();
  await checked;
  assert.equal(attempted.mock.callCount(), 0);
  assert.equal(await withMediaBudget({ bytes: 4 }, () => 'new'), 'new');
  assertReleased();
});

test('shutdown isolates a failing producer without skipping the final barriers', async t => {
  const app = fixture(t);
  t.mock.method(app.dailyMoments, 'stop', () => { throw new Error('producer failed'); });
  const send = t.mock.method(app.sender, 'drain');
  const close = t.mock.method(app.onebot, 'close');
  const store = t.mock.method(app.store, 'close');
  await app.stop();
  assert.ok(send.mock.callCount() > 0);
  assert.equal(close.mock.callCount(), 1);
  assert.equal(store.mock.callCount(), 1);
});

test('shutdown awaits a discarded session snapshot and its temporary file cleanup', async t => {
  const app = fixture(t);
  const session = app.sessions.create({ chatKey: 'group:1', trigger: [] });
  const ready = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const write = fsp.writeFile.bind(fsp);
  t.mock.method(fsp, 'writeFile', async (file, ...args) => {
    await write(file, ...args);
    if (String(file).includes(session.id) && String(file).endsWith('.tmp')) {
      ready.resolve(file);
      await resume.promise;
    }
  });
  app.sessions.update(session.id);
  const tmp = await ready.promise;
  try {
    assert.ok(existsSync(tmp));
    app.sessions.finish(session.id, 'done');
    let stopped = false;
    const stopping = app.stop().then(() => { stopped = true; });
    await wait(40);
    assert.equal(stopped, false);
    assert.equal(app.sessions.pendingWrites().length, 1);
    resume.resolve();
    await stopping;
    assert.equal(app.sessions.pendingWrites().length, 0);
    assert.equal(existsSync(tmp), false);
    assert.equal(app.sessions.get(session.id).status, 'done');
  } finally {
    resume.resolve();
  }
});
