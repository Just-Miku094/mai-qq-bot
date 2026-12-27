import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import {
  mediaWorkspaceStats, scanMediaWorkspace, startMediaWorkspace, stopMediaWorkspace
} from '../src/core/media-workspace.js';
import { withMediaInput } from '../src/tools/media-process.js';

const MARKER = '.owner.json';
const fresh = { dryRun: false, minAgeMs: 0 };
const linux = process.platform === 'linux';
const runName = () => 'run-' + randomUUID();

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-recovery-'));
  const root = path.join(dir, '.media-workspace');
  t.after(() => {
    stopMediaWorkspace();
    fs.rmSync(dir, { force: true, recursive: true });
  });
  return { dir, root };
}

function template(dir, root) {
  assert.equal(startMediaWorkspace(dir).active, true);
  const name = fs.readdirSync(root)[0];
  const raw = fs.readFileSync(path.join(root, name, MARKER));
  stopMediaWorkspace();
  return JSON.parse(raw);
}

function makeOld(root, sample, change = {}) {
  const run = runName();
  const dir = path.join(root, run);
  const scratch = path.join(dir, 'qq-ffmpeg-abcdef');
  const input = path.join(scratch, 'input');
  const marker = path.join(dir, MARKER);
  fs.mkdirSync(dir, { mode: 0o700 });
  const { dev, ino } = fs.lstatSync(dir);
  const old = Date.now() - 30 * 60 * 1000;
  // A non-existent PID is only used for synthetic metadata. No process is ever signalled here.
  const owner = { ...sample, dev, ino, run, pid: 2 ** 30 - 1, created: old, ...change };
  fs.writeFileSync(marker, JSON.stringify(owner), { mode: 0o600 });
  fs.mkdirSync(scratch, { mode: 0o700 });
  fs.writeFileSync(input, 'canary', { mode: 0o600 });
  for (const p of [input, scratch, marker, dir]) fs.utimesSync(p, old / 1000, old / 1000);
  return { dir, marker, scratch, input, owner };
}

test('workspace preview never creates roots, scans a shared temp directory or changes diagnostic state', t => {
  const { dir, root } = fixture(t);
  const sibling = path.join(dir, 'qq-ffmpeg-abcdef');
  fs.mkdirSync(sibling);
  const prior = mediaWorkspaceStats();
  assert.equal(scanMediaWorkspace(dir).scanned, 0);
  assert.equal(fs.existsSync(root), false);
  assert.deepEqual(mediaWorkspaceStats(), prior);
  fs.mkdirSync(root, { mode: 0o700 });
  fs.writeFileSync(path.join(root, 'private-canary'), 'secret');
  const preview = scanMediaWorkspace(dir);
  assert.equal(preview.unknown, 1);
  assert.equal(preview.dryRun, true);
  assert.equal(preview.removed, 0);
  assert.equal(fs.existsSync(sibling), true);
  assert.deepEqual(mediaWorkspaceStats(), prior);
  assert.deepEqual(Object.keys(preview).sort(),
    ['active', 'dryRun', 'eligible', 'errors', 'live', 'recent', 'removed', 'scanned', 'unknown']);
  for (const value of Object.values(preview)) assert.ok(typeof value === 'boolean' || Number.isSafeInteger(value));
});

test('workspace owns private files, reference-counts starts and releases normal and rejected inputs', async t => {
  const { dir, root } = fixture(t);
  assert.equal(startMediaWorkspace(dir).active, true);
  assert.equal(startMediaWorkspace(dir).active, true);
  stopMediaWorkspace();
  let input;
  await assert.rejects(withMediaInput(Buffer.from('data'), null, file => {
    input = file;
    const scratch = path.dirname(file);
    const run = path.dirname(scratch);
    const marker = path.join(run, MARKER);
    assert.equal(path.dirname(run), root);
    for (const p of [root, run, scratch, marker, file]) {
      const st = fs.lstatSync(p);
      if (process.platform !== 'win32') {
        assert.equal(st.uid, process.getuid());
        assert.equal(st.mode & 0o777, st.isDirectory() ? 0o700 : 0o600);
      }
    }
    assert.equal(JSON.parse(fs.readFileSync(marker)).pid, process.pid);
    assert.equal(fs.readFileSync(file, 'utf8'), 'data');
    throw new Error('synthetic');
  }), /synthetic/);
  assert.ok(!fs.existsSync(path.dirname(input)));
  await withMediaInput(Buffer.alloc(1), null, file => assert(fs.existsSync(file)));
  stopMediaWorkspace();
  assert.deepEqual(fs.readdirSync(root), []);
  assert.equal(mediaWorkspaceStats().active, false);
  assert.equal(mediaWorkspaceStats().errors, 0);
});

test('workspace ignores ambiguous process metadata, other devices, copied markers and reused live PIDs', t => {
  if (!linux) return;
  const { dir, root } = fixture(t);
  const sample = template(dir, root);
  const changes = [
    { dev: -1 }, { ino: -1 }, { uid: sample.uid + 1 }, { host: 'foreign' },
    { start: 'NaN' }, { boot: 'invalid' }, { ns: 'pid:[0]' }, { run: '../other' },
    { pid: process.pid, start: String(Number(sample.start) + 1) },
    { pid: process.pid, boot: randomUUID() }, { pid: 0 }, { created: Date.now() + 60000 }
  ];
  const rejected = changes.map(change => makeOld(root, sample, change));
  const live = makeOld(root, sample, { pid: process.pid });
  const old = makeOld(root, sample);
  const cloned = makeOld(root, sample);
  fs.copyFileSync(old.marker, cloned.marker);
  const out = scanMediaWorkspace(dir, fresh);
  assert.equal(out.live, 1);
  assert.equal(out.unknown, changes.length + 1);
  assert.equal(out.removed, 1);
  assert(!fs.existsSync(old.dir));
  for (const f of [...rejected, live, cloned]) assert.ok(fs.existsSync(f.input));
});

test('workspace applies the latest directory, marker, input and creation timestamps to retention', t => {
  if (!linux) return;
  const { dir, root } = fixture(t);
  const sample = template(dir, root);
  const names = ['dir', 'marker', 'scratch', 'input'];
  const recent = names.map(key => {
    const item = makeOld(root, sample);
    const now = Date.now() / 1000;
    fs.utimesSync(item[key], now, now);
    return item;
  });
  recent.push(makeOld(root, sample, { created: Date.now() }));
  const dead = makeOld(root, sample);
  const priorBoot = makeOld(root, sample, { boot: randomUUID() });
  const preview = scanMediaWorkspace(dir);
  assert.equal(preview.recent, recent.length);
  assert.equal(preview.eligible, 2);
  assert.equal(preview.removed, 0);
  assert.ok(fs.existsSync(dead.input));
  const out = startMediaWorkspace(dir);
  assert.equal(out.removed, 2);
  assert.equal(out.unknown + out.errors, 0);
  for (const item of recent) assert(fs.existsSync(item.input));
  assert(!fs.existsSync(dead.dir));
  assert(!fs.existsSync(priorBoot.dir));
});

test('workspace refuses root or ancestor symlinks and writable roots, never falls back to shared scratch', async t => {
  if (!linux) return;
  const { dir, root } = fixture(t);
  const other = path.join(dir, 'unrelated');
  fs.mkdirSync(other, { mode: 0o700 });
  const alias = path.join(dir, 'alias');
  fs.symlinkSync(dir, alias);
  assert(scanMediaWorkspace(alias, fresh).errors > 0);
  fs.symlinkSync(other, root);
  assert(scanMediaWorkspace(dir, fresh).errors > 0);
  assert.equal(startMediaWorkspace(dir).active, false);
  await assert.rejects(withMediaInput(Buffer.of(1), null, () => assert.fail()), /unsafe media workspace/);
  stopMediaWorkspace();
  assert.deepEqual(fs.readdirSync(other), []);
  fs.unlinkSync(root);
  fs.mkdirSync(root);
  fs.chmodSync(root, 0o755);
  assert.equal(startMediaWorkspace(dir).active, false);
  assert.deepEqual(fs.readdirSync(root), []);
});

test('workspace refuses untrusted links, nested files and wrong permissions before removing anything in a run', t => {
  if (!linux) return;
  const { dir, root } = fixture(t);
  const sample = template(dir, root);
  const sentinel = path.join(dir, 'not-an-input');
  fs.writeFileSync(sentinel, 'keep', { mode: 0o600 });
  const replace = (file, target, hard = false) => {
    fs.unlinkSync(file);
    if (hard) fs.linkSync(target, file);
    else fs.symlinkSync(target, file);
  };
  const cases = [
    f => replace(f.input, sentinel), f => replace(f.marker, sentinel),
    f => replace(f.input, sentinel, true), f => fs.linkSync(f.marker, path.join(dir, 'link')),
    f => fs.chmodSync(f.scratch, 0o755), f => fs.chmodSync(f.input, 0o640),
    f => fs.chmodSync(f.marker, 0o644), f => fs.writeFileSync(f.marker, '{'),
    f => fs.writeFileSync(f.marker, 'x'.repeat(1025)), f => fs.mkdirSync(path.join(f.scratch, 'nested')),
    f => fs.mkdirSync(path.join(f.dir, 'unknown')), f => fs.symlinkSync(dir, path.join(f.dir, 'qq-ffmpeg-xyzXYZ'))
  ];
  const files = cases.map(change => {
    const f = makeOld(root, sample);
    change(f);
    return f;
  });
  fs.symlinkSync(dir, path.join(root, runName()));
  const out = scanMediaWorkspace(dir, fresh);
  assert.equal(out.unknown, cases.length + 1);
  assert.equal(out.removed, 0);
  for (const f of files) assert.ok(fs.existsSync(f.input));
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep');
});

test('workspace checks the generation before accepting work or disposing when its parent has been replaced', async t => {
  if (!linux) return;
  const { dir, root } = fixture(t);
  startMediaWorkspace(dir);
  const moved = path.join(dir, 'moved');
  fs.renameSync(root, moved);
  fs.mkdirSync(root, { mode: 0o700 });
  await assert.rejects(withMediaInput(Buffer.of(1), null, () => assert.fail()), /unsafe media workspace/);
  stopMediaWorkspace();
  assert.deepEqual(fs.readdirSync(root), []);
  assert.equal(fs.readdirSync(moved).length, 1);
});

test('workspace SIGKILL recovery preserves live peer, skips fresh input and rechecks after retention', async t => {
  if (!linux) return;
  const { dir, root } = fixture(t);
  startMediaWorkspace(dir);
  const script = [
    `import { startMediaWorkspace } from ${JSON.stringify(new URL('../src/core/media-workspace.js', import.meta.url).href)};`,
    `import { withMediaInput } from ${JSON.stringify(new URL('../src/tools/media-process.js', import.meta.url).href)};`,
    "startMediaWorkspace(process.env.QQ_AGENT_DATA_DIR);",
    "await withMediaInput(Buffer.of(1), null, async file => {",
    "  process.send(file); await new Promise(resolve => process.once('message',resolve));",
    "});"
  ].join('\n');
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    cwd: path.resolve(import.meta.dirname, '..'), stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    env: { ...process.env, QQ_AGENT_DATA_DIR: dir }
  });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const exited = once(child, 'exit');
  const file = await Promise.race([
    once(child, 'message').then(([name]) => name),
    exited.then(() => { throw new Error('child exit before ready'); })
  ]);
  assert(fs.existsSync(file));
  const live = scanMediaWorkspace(dir, fresh);
  assert.equal(live.live, 2);
  assert.equal(live.removed, 0);
  assert(child.kill('SIGKILL'));
  assert.deepEqual(await exited, [null, 'SIGKILL']);
  const preview = scanMediaWorkspace(dir);
  assert.equal(preview.live, 1);
  assert.equal(preview.recent, 1);
  assert(fs.existsSync(file));
  stopMediaWorkspace();
  // Keep the retention boundary deterministic even on an overloaded CI machine.
  const now = Date.now() / 1000;
  fs.utimesSync(file, now, now);
  const started = startMediaWorkspace(dir, { minAgeMs: 250 });
  assert.equal(started.recent, 1);
  for (let i = 0; i < 120 && mediaWorkspaceStats().removed === 0; i++) await wait(25);
  assert.equal(mediaWorkspaceStats().removed, 1);
  assert(!fs.existsSync(file));
  stopMediaWorkspace();
  assert.deepEqual(fs.readdirSync(root), []);
});
