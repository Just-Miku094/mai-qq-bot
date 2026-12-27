import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runTarCreate } from '../src/core/backup-tar.js';

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'media-integration-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const dataDir = path.join(base, 'data');
  fs.mkdirSync(dataDir, { mode: 0o700 });
  fs.writeFileSync(path.join(dataDir, 'untouched'), 'before');
  return { base, dataDir };
}

test('health-check --media-dry-run creates no workspace or health file and never discloses unknown entries', t => {
  const { dataDir } = fixture(t);
  const run = () => {
    const cli = fileURLToPath(new URL('../src/ops.js', import.meta.url));
    const p = spawnSync(process.execPath, ['--no-warnings', cli, 'health-check', '--media-dry-run'], {
      encoding: 'utf8', timeout: 15000, env: { ...process.env, QQ_AGENT_DATA_DIR: dataDir }
    });
    assert.equal(p.status, 0, p.stderr);
    assert.ok(!p.stdout.includes(dataDir));
    assert.doesNotMatch(p.stdout + p.stderr, /secret-canary/);
    const stats = JSON.parse(p.stdout);
    assert.equal(stats.dryRun, true);
    assert.equal(stats.removed, 0);
    return stats;
  };
  assert.equal(run().scanned, 0);
  assert.deepEqual(fs.readdirSync(dataDir), ['untouched']);
  const dir = path.join(dataDir, '.media-workspace');
  fs.mkdirSync(dir, { mode: 0o700 });
  const unknown = path.join(dir, 'secret-canary');
  fs.writeFileSync(unknown, 'before');
  assert.ok(run().unknown > 0);
  assert.equal(fs.readFileSync(unknown, 'utf8'), 'before');
  assert.deepEqual(fs.readdirSync(dataDir).sort(), ['.media-workspace', 'untouched']);
});

test('tar archive preserves data and excludes active and abandoned media inputs', t => {
  const { base, dataDir } = fixture(t);
  const dir = path.join(dataDir, '.media-workspace', 'run-test');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'input'), 'transient');
  const outFile = path.join(base, 'backup.tar.gz');
  const run = (cmd, args) => {
    const p = spawnSync(cmd, args, { encoding: 'utf8', timeout: 15000 });
    return { ok: p.status === 0, code: p.status, stderr: p.stderr };
  };
  const result = runTarCreate({ outFile, dataDir, run });
  assert.equal(result.ok, true, result.stderr);
  const list = spawnSync('tar', ['-tzf', outFile], { encoding: 'utf8', timeout: 15000 });
  assert.equal(list.status, 0);
  assert.match(list.stdout, /data\/untouched/);
  assert.doesNotMatch(list.stdout, /media-workspace|run-test|input/);
});
