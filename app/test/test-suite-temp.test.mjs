// Run the real launcher against one tiny local job. Every "foreign" file is a
// fixture under this test's own directory, including the shared parent itself.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { posixOnly } from './helpers/platform.mjs';

const job = `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const { SUITE_JOB: id, TMP, TEMP, TMPDIR, HOME, USERPROFILE, QQ_AGENT_TEST_PROFILE } = process.env;
assert.deepEqual([TMP, TEMP, os.tmpdir()], [TMPDIR, TMPDIR, TMPDIR]);
assert.equal(path.dirname(HOME), TMPDIR);
assert.equal(USERPROFILE, HOME);
assert.equal(QQ_AGENT_TEST_PROFILE, 'deployment');
fs.writeFileSync(path.join(TMPDIR, 'job'), id);
process.on('exit', code => fs.writeFileSync(id + '.exit', String(code)));
process.on('SIGINT', () => process.exit(41));
process.on('SIGTERM', () => process.exit(42));
setTimeout(() => process.exit(99), 20000);
setInterval(() => {
  if (fs.existsSync(id + '.go')) process.exit(Number(fs.readFileSync(id + '.go')));
}, 20);
fs.writeFileSync(id + '.tmp', TMPDIR);
fs.renameSync(id + '.tmp', id + '.ready');
`;

// Only preload into the launcher. Record the identity at each recursive removal
// and inject failures after the readiness barrier, without a production test flag.
const observer = `
import fs from 'node:fs';
import path from 'node:path';
const { SUITE_JOB: id, TMPDIR: base } = process.env;
const { rmSync, lstatSync } = fs;
fs.rmSync = (name, options) => {
  if (path.dirname(name) !== base) throw Error('out of fixture');
  const { dev, ino } = lstatSync(name, { bigint: true });
  fs.appendFileSync(id + '.calls', JSON.stringify([path.basename(name), String(dev), String(ino)]) + '\\n');
  if (id === 'fail') throw Error('private-detail ' + name);
  return rmSync(name, options);
};
fs.lstatSync = (name, options) => {
  if (id === 'unknown' && fs.existsSync(id + '.go')) throw Error('private-detail ' + name);
  return lstatSync(name, options);
};
`;

function saved(dir) {
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'keep'), 'untouched ' + path.basename(dir));
  return dir;
}

function inventory(dir, omit) {
  const files = {};
  function visit(name) {
    if (name === omit) return;
    const key = path.relative(dir, name);
    const st = fs.lstatSync(name);
    if (st.isSymbolicLink()) files[key] = 'link:' + fs.readlinkSync(name);
    else if (st.isDirectory()) {
      files[key] = 'directory';
      for (const child of fs.readdirSync(name)) visit(path.join(name, child));
    } else files[key] = createHash('sha256').update(fs.readFileSync(name)).digest('hex');
  }
  if (fs.lstatSync(dir).isSymbolicLink()) {
    for (const name of fs.readdirSync(dir)) visit(path.join(dir, name));
  }
  visit(dir);
  return files;
}

function fixture(t) {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'suite-')));
  const base = path.join(cwd, 'parent');
  const pending = new Set();
  t.after(async () => {
    for (const entry of pending) {
      entry.release(98);
      entry.child.kill('SIGTERM');
      await entry.closed;
    }
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5 });
  });
  fs.mkdirSync(base);
  fs.mkdirSync(path.join(cwd, 'test/local'), { recursive: true });
  fs.mkdirSync(path.join(cwd, 'scripts'));
  fs.copyFileSync(new URL('../scripts/test-suite.mjs', import.meta.url), path.join(cwd, 'scripts/test-suite.mjs'));
  fs.writeFileSync(path.join(cwd, 'test/local/run.mjs'), job);
  fs.writeFileSync(path.join(cwd, 'observe.mjs'), observer);

  async function launch(id) {
    const file = suffix => path.join(cwd, id + '.' + suffix);
    const child = spawn(process.execPath, ['--import', pathToFileURL(path.join(cwd, 'observe.mjs')).href, 'scripts/test-suite.mjs', 'local'], {
      cwd, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000,
      env: {
        TMPDIR: base, TMP: base, TEMP: base, SUITE_JOB: id,
        QQ_AGENT_TEST_PROFILE: 'deployment', NODE_OPTIONS: process.env.NODE_OPTIONS,
        SystemRoot: process.env.SystemRoot
      }
    });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    const closed = once(child, 'close');
    // Publish only a complete exit code. A polling child could otherwise parse
    // an empty file as zero between creation and the first write.
    const release = code => {
      fs.writeFileSync(file('next'), String(code));
      fs.renameSync(file('next'), file('go'));
    };
    const entry = { child, closed, release };
    pending.add(entry);
    while (!fs.existsSync(file('ready'))) {
      assert.equal(child.exitCode ?? child.signalCode, null, stderr);
      await delay(10);
    }
    const root = fs.readFileSync(file('ready'), 'utf8');
    assert.equal(path.dirname(root), base);
    const { dev, ino } = fs.lstatSync(root, { bigint: true });
    const identity = [path.basename(root), String(dev), String(ino)];

    async function finish(status, reason = '') {
      const expected = inventory(base, reason ? undefined : root);
      const killed = status === 'SIGKILL';
      if (typeof status === 'number') release(status);
      else {
        const exited = once(child, 'exit');
        assert.ok(child.kill(status));
        await exited;
        if (killed) release(43); // SIGKILL cannot be forwarded. Let the fixture child exit explicitly.
      }
      const result = await closed;
      pending.delete(entry);
      const suiteCode = { SIGINT: 130, SIGTERM: 143 }[status] ?? status;
      const jobCode = { SIGINT: 41, SIGTERM: 42, SIGKILL: 43 }[status] ?? status;
      assert.deepEqual(result, killed ? [null, status] : [suiteCode, null]);
      assert.equal(fs.readFileSync(file('exit'), 'utf8'), String(jobCode));
      const calls = fs.existsSync(file('calls')) ? fs.readFileSync(file('calls'), 'utf8').trim().split('\n').map(JSON.parse) : [];
      assert.deepEqual(calls, !reason || reason === 'remove-failed' ? [identity] : []);
      assert.deepEqual(inventory(base), expected);
      assert.equal(stderr.includes(cwd) || stderr.includes('private-detail'), false);
      if (reason && !killed) assert.ok(stderr.includes('[test-suite] cleanup: ' + reason));
      else assert.ok(!stderr.includes('[test-suite]'));
    }
    return { root, finish };
  }
  return { cwd, base, launch };
}

const age = dir => fs.utimesSync(dir, new Date(0), new Date(0));

test('parallel suites preserve old, new, runtime and still-active aged siblings', async t => {
  const { base, launch } = fixture(t);
  age(saved(path.join(base, 'qq-old')));
  const first = await launch('first');
  const second = await launch('second');
  age(second.root);
  for (const name of ['qq-other', 'qq-ffmpeg-test', 'qq-ffprobe-test', 'qq-test-root-neighbor']) {
    saved(path.join(base, name));
  }
  await first.finish(0);
  await second.finish(17);
});

test('a child symlink is unlinked without following its target', { skip: posixOnly() }, async t => {
  const { base, launch } = fixture(t);
  const run = await launch('link');
  fs.symlinkSync(saved(path.join(base, 'target')), path.join(run.root, 'outside'));
  await run.finish(0);
});

for (const [id, reason] of [
  ['directory', 'root-replaced'], ['file', 'root-type'], ['symlink', 'root-link'],
  ['parent', 'root-outside'], ['unknown', 'identity-unknown'], ['fail', 'remove-failed']
]) {
  const skip = ['symlink', 'parent'].includes(id) && posixOnly();
  test('preserve evidence and exit status for ' + reason, { skip }, async t => {
    const { base, launch, cwd } = fixture(t);
    const run = await launch(id);
    if (id === 'parent') {
      const moved = path.join(cwd, 'moved');
      fs.renameSync(base, moved);
      fs.symlinkSync(moved, base);
    } else if (['directory', 'file', 'symlink'].includes(id)) {
      const original = path.join(base, 'original');
      fs.renameSync(run.root, original);
      if (id === 'directory') saved(run.root);
      if (id === 'file') fs.writeFileSync(run.root, 'foreign');
      if (id === 'symlink') fs.symlinkSync(original, run.root);
    }
    await run.finish(23, reason);
  });
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  test(signal + ' reaches the child and cleanup preserves signal status', { skip: posixOnly() }, async t => {
    const { launch } = fixture(t);
    await (await launch('signal')).finish(signal);
  });
}

test('restart after SIGKILL leaves abandoned roots alone', { skip: posixOnly() }, async t => {
  const { launch } = fixture(t);
  const abandoned = await launch('killed');
  await abandoned.finish('SIGKILL', 'killed');
  age(abandoned.root);
  await (await launch('restart')).finish(0);
});
