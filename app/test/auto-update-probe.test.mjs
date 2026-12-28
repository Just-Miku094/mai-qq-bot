import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { AutoUpdateManager, autoUpdatePaths, readAutoUpdateState, writeAutoUpdateState } from '../src/auto-update.js';

function fixture(t, launch, notification = { pending: true, ownerUin: '900001', error: '' }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-probe-test-'));
  t.after(() => fs.rmSync(home, { force: true, recursive: true }));
  const dataDir = path.join(home, 'data');
  const appDir = path.join(home, 'app');
  fs.mkdirSync(path.join(appDir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(appDir, '.deployment.json'), JSON.stringify({ root: appDir, service: 'fixture' }));
  fs.writeFileSync(path.join(appDir, 'scripts', 'auto-update.mjs'), '');
  fs.mkdirSync(dataDir);
  const file = autoUpdatePaths(dataDir).state;
  const disk = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  // Version 1 from before the probe fix. No internal context or deliveryUnknown needed.
  fs.writeFileSync(file, JSON.stringify({
    version: 1, status: 'failed', mode: 'manual', phase: 'testing', targetRevision: 'a'.repeat(40),
    error: 'old-sentinel', autoDisabled: true, notification
  }));
  let cfg = { autoUpdate: { enabled: true, nextAction: 'probe' } };
  const messages = [];
  const create = () => new AutoUpdateManager({
    appDir, dataDir, config: () => cfg,
    updateConfig: patch => (cfg = { ...cfg, ...patch }),
    runSystemctl: args => args.includes('is-active') ? { status: 3 } : launch(),
    notify: async (text, owner) => messages.push({ text, owner }), log() {}
  });
  return { file, dataDir, disk, create, messages, notification };
}

for (const [name, launch] of [
  ['nonzero exit', () => ({ status: 1, stderr: 'launch-sentinel' })],
  ['spawn error', () => { throw new Error('launch-sentinel'); }]
]) {
  test('probe preserves disabled state and original pending alert on ' + name, async t => {
    const f = fixture(t, launch);
    const manager = f.create();
    assert.throws(() => manager.requestManual(), /无法启动自动更新连通性检查/);
    const status = manager.status();
    assert.equal(status.connectivity.status, 'failed');
    assert.equal(status.enabled, false);
    assert.equal(status.autoDisabled, true);
    assert.deepEqual(f.disk().notification, f.notification);
    assert.doesNotMatch(JSON.stringify(f.disk()), /sentinel/);
    assert.ok(!('pendingFailure' in status));
    assert.ok(!('pendingFailure' in readAutoUpdateState(f.dataDir)));
    const restarted = f.create();
    await restarted.resumeNotifications();
    await restarted.resumeNotifications();
    assert.equal(f.messages.length, 1);
    assert.equal(f.messages[0].owner, '900001');
    assert.match(f.messages[0].text, /手动更新.*testing.*aaaaaaaaaaaa.*测试失败/s);
    assert.doesNotMatch(f.messages[0].text, /sentinel|complete|connectivity/);
    assert.ok(!('pendingFailure' in f.disk()));
  });
}

test('queued, running and repeated probes preserve a pending alert through a beforeWrite retry', async t => {
  const f = fixture(t, () => ({ status: 0 }));
  const manager = f.create();
  assert.equal(manager.requestManual().status, 'queued');
  for (const status of ['checking', 'idle', 'checking', 'idle']) {
    const state = writeAutoUpdateState(f.dataDir, {
      mode: 'probe', status, phase: status === 'idle' ? 'complete' : 'connectivity',
      error: '', targetRevision: ''
    });
    assert.ok(!('pendingFailure' in state));
    assert.deepEqual(state.notification, f.notification);
  }
  manager.notify = async () => { throw Object.assign(new Error('offline'), { beforeWrite: true }); };
  await manager.resumeNotifications();
  assert.equal(f.disk().notification.pending, true);
  await f.create().resumeNotifications();
  assert.equal(f.messages.length, 1);
  assert.match(f.messages[0].text, /手动更新.*testing.*aaaaaaaaaaaa/s);
});

test('probe never resends ambiguous notifications, even contradictory legacy flags', async t => {
  for (const pending of [false, true]) {
    const f = fixture(t, () => ({ status: 1 }), { pending, deliveryUnknown: true, ownerUin: '900001' });
    assert.throws(() => f.create().requestManual(), /无法启动/);
    await f.create().resumeNotifications();
    assert.deepEqual(f.disk().notification, f.notification);
    assert.equal(f.messages.length, 0);
  }
});

test('internal context never accepts arbitrary alert text or appears in status', async t => {
  const f = fixture(t, () => ({ status: 0 }));
  f.create().requestManual();
  const state = f.disk();
  state.pendingFailure = { mode: 'sentinel', phase: 'sentinel', targetRevision: 'sentinel', reason: 'sentinel' };
  fs.writeFileSync(f.file, JSON.stringify(state));
  const consumer = f.create();
  assert.doesNotMatch(JSON.stringify(consumer.status()), /sentinel|pendingFailure/);
  await consumer.resumeNotifications();
  assert.equal(f.messages.length, 1);
  assert.doesNotMatch(f.messages[0].text, /sentinel/);
});
