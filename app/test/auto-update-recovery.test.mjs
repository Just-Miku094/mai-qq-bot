import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { autoUpdatePaths, readAutoUpdateState, writeAutoUpdateState } from '../src/auto-update.js';
import { begin, identity, ownsStatus, patchOwn, reconcile, settled } from '../scripts/auto-update/receipt.mjs';
import { rawRevision, writeObject } from '../scripts/auto-update/files.mjs';
import { commandEnv } from '../scripts/auto-update/commands.mjs';

function fixture(t) {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'qq-receipt-'));
  const dataDir = path.join(home, 'data');
  const appDir = path.join(home, 'app');
  const workDir = path.join(home, 'candidate');
  const code = 'a'.repeat(40);
  const ctx = {
    dataDir, appDir, workDir, locks: { abandonedRunId: '' }, targetRevision: code, runId: 'b'.repeat(32),
    deploymentFile: path.join(appDir, '.deployment.json'), configFile: path.join(dataDir, 'config.json'),
    repository: 'https://github.com/example/example.git', branch: 'main', service: 'fake',
    paths: autoUpdatePaths(dataDir), signal: new AbortController().signal
  };
  const before = process.exitCode;
  const fetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = fetch;
    process.exitCode = before;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const pkg = { name: 'example', version: '1' };
  globalThis.fetch = async () => Response.json({ ok: true, ...pkg });
  fs.mkdirSync(dataDir);
  fs.writeFileSync(ctx.configFile, '{}');
  fs.writeFileSync(path.join(dataDir, 'deployed-revision'), code);
  for (const folder of [appDir, workDir]) {
    for (const p of ['package.json', 'package-lock.json', 'deploy.sh', 'src/server.js',
      'src/nested/runtime.js', 'scripts/auto-update.mjs', 'ui/page.js']) {
      fs.mkdirSync(path.dirname(path.join(folder, p)), { recursive: true });
      fs.writeFileSync(path.join(folder, p), JSON.stringify(pkg));
    }
  }
  fs.writeFileSync(ctx.deploymentFile, JSON.stringify({
    root: appDir, data: dataDir, service: ctx.service, repository: ctx.repository, branch: ctx.branch
  }));
  ctx.candidateIdentity = identity(workDir);
  writeAutoUpdateState(dataDir, { status: 'testing', runId: ctx.runId });
  return ctx;
}

test('interrupted copy cannot pass health and revision alone, even after three starts', async t => {
  const ctx = fixture(t);
  const record = begin(ctx, 'git', true);
  settled(ctx, record, 'returned');
  const nested = 'src/nested/runtime.js';
  const receipt = path.join(ctx.dataDir, '.auto-update-handoff.json');
  fs.unlinkSync(path.join(ctx.appDir, nested));
  const preserved = fs.readFileSync(receipt);
  for (let n = 0; n < 3; n++) {
    assert.equal(await reconcile(ctx), true);
    assert.equal(readAutoUpdateState(ctx.dataDir).status, 'recovery-required');
    assert.deepEqual(fs.readFileSync(receipt), preserved);
  }
  fs.copyFileSync(path.join(ctx.workDir, nested), path.join(ctx.appDir, nested));
  assert.equal(await reconcile(ctx), true);
  assert.equal(readAutoUpdateState(ctx.dataDir).status, 'succeeded');
  assert.equal(fs.existsSync(receipt), false);
  assert.equal(await reconcile(ctx), false);
});

test('queue ownership and overlapping installation block writes before dispatch', t => {
  const ctx = fixture(t);
  assert.equal(ownsStatus(ctx, ctx.runId), true);
  fs.writeFileSync(ctx.paths.request, '{}');
  assert.equal(patchOwn(ctx, ctx.runId, { status: 'deploying' }), false);
  fs.unlinkSync(ctx.paths.request);
  writeAutoUpdateState(ctx.dataDir, { status: 'queued' });
  assert.equal(patchOwn(ctx, ctx.runId, { status: 'deploying' }), false);
  assert.equal(readAutoUpdateState(ctx.dataDir).status, 'queued');
  for (const workDir of [ctx.appDir, path.join(ctx.appDir, 'src'), path.dirname(ctx.appDir)]) {
    assert.throws(() => begin({ ...ctx, workDir }, 'git', true), /overlap/);
    assert.equal(fs.existsSync(path.join(ctx.dataDir, '.auto-update-handoff.json')), false);
  }
});

test('pre-dispatch identity and config edits survive late writes', t => {
  const ctx = fixture(t);
  fs.writeFileSync(path.join(ctx.workDir, 'ui/page.js'), 'changed');
  assert.throws(() => begin(ctx, 'api', false), /changed/);
  fs.writeFileSync(ctx.configFile, '{"edited":true}');
  assert.throws(() => writeObject(ctx.configFile, {}, '{}'), /Configuration changed/);
  assert.equal(fs.readFileSync(ctx.configFile, 'utf8'), '{"edited":true}');
  const rev = path.join(ctx.dataDir, 'deployed-revision');
  fs.writeFileSync(rev, 'abc-dirty\n');
  assert.equal(rawRevision(ctx.dataDir), 'abc-dirty');
  fs.unlinkSync(rev);
  assert.equal(rawRevision(ctx.dataDir), '');
  fs.mkdirSync(rev);
  assert.throws(() => rawRevision(ctx.dataDir));
});

test('candidate environments exclude credentials and ambient git configuration', () => {
  const env = commandEnv({ HOME: 'secret', NODE_OPTIONS: 'secret', GIT_CONFIG_GLOBAL: 'secret',
    GITHUB_TOKEN: 'secret', HTTPS_PROXY: 'secret', QQ_AGENT_SOURCE_REVISION: 'secret' });
  assert.equal(Object.values(env).includes('secret'), false);
  assert.equal(env.GIT_ALLOW_PROTOCOL, 'https');
  assert.equal(env.GIT_CONFIG_KEY_0, 'core.hooksPath');
  assert.equal(env.GIT_CONFIG_VALUE_0, '/dev/null');
});
