import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { registerBackupRoutes } from '../src/console/routes/backup.js';
import { checkBackupSource } from '../src/console/routes/backup-check.js';

const marker = 'SYNTHETIC_UNTRUSTED';
const plain = 'fixture.tar.gz';
const archive = plain + '.enc';
const linux = { skip: process.platform !== 'linux' && 'Linux queue only' };
function guarded(value) {
  assert.ok(!JSON.stringify(value).includes(marker));
}

function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synthetic-backup-'));
  const key = path.join(dir, 'test.key');
  const file = path.join(dir, archive);
  const vars = ['QQ_AGENT_BACKUP_DIR', 'QQ_AGENT_BACKUP_KEY_FILE', 'QQ_AGENT_BACKUP_KEY', 'QQ_AGENT_SERVICE'];
  const saved = vars.map(k => process.env[k]);
  t.after(() => {
    vars.forEach((k, i) => {
      if (saved[i] == null) delete process.env[k];
      else process.env[k] = saved[i];
    });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  delete process.env.QQ_AGENT_BACKUP_KEY;
  Object.assign(process.env, { QQ_AGENT_BACKUP_DIR: dir, QQ_AGENT_BACKUP_KEY_FILE: key, QQ_AGENT_SERVICE: 'test.service' });
  fs.writeFileSync(file, 'fixture');
  fs.writeFileSync(path.join(dir, plain), 'fixture');
  const queue = [], checks = [], audit = [];
  const routes = {};
  registerBackupRoutes({ add: (method, url, fn) => { routes[path.basename(url)] = fn; } }, {
    readBody: req => Promise.resolve(req.body),
    json: (res, status, body) => ({ status, body }),
    auditWrite: (action, summary, { unit }) => audit.push({ action, summary, unit }),
    invoke: (program, args, opts) => {
      assert.equal(program, 'systemd-run');
      queue.push({ args, env: opts.env });
      return { status: options.fail ? 1 : 0, stderr: marker };
    },
    verifier: {
      start(program, args, opts) {
        const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter() });
        checks.push({ program, args, opts, child });
        fs.writeFileSync(path.join(opts.env.TMPDIR, 'marker'), 'private');
        const reply = options.reply || { ok: true, count: 2, entries: 7, output: marker };
        queueMicrotask(() => {
          child.stdout.emit('data', Buffer.from(JSON.stringify(reply)));
          child.emit('close', options.exit ?? (reply.ok ? 0 : 1));
        });
        return child;
      }
    }
  });
  function call(what, body = {}) { return routes[what]({ body }, new EventEmitter()); }
  return { dir, file, key, call, audit, queue, checks };
}

test('backup checks bind selected file and reject hidden path changes before spawn', async t => {
  const { file, call, queue, checks } = fixture(t);
  const status = await call('status');
  assert.equal(status.body.verification, 'full-v1');
  const { sourceToken } = status.body.files.find(f => f.name === archive);
  assert.match(sourceToken, /^[a-f0-9]{64}$/);
  fs.writeFileSync(file, 'changed');
  for (const what of ['restore', 'verify']) {
    assert.equal((await call(what, { confirm: true, file: archive, sourceToken })).status, 409);
    for (const name of ['../' + archive, '..\\' + archive, file, null, [archive], '--bad.tar.gz', 'absent.tar.gz']) {
      assert.ok((await call(what, { file: name, confirm: true })).status >= 400);
    }
  }
  assert.deepEqual([checks.length, queue.length], [0, 0]);
});

test('backup listing and both readers exclude symlinks and hard links', linux, async t => {
  const { dir, file, call, queue, checks } = fixture(t);
  fs.symlinkSync(file, path.join(dir, 'symlink.tar.gz'));
  fs.linkSync(file, path.join(dir, 'other.tar.gz'));
  assert.deepEqual((await call('status')).body.files.map(f => f.name), [plain]);
  for (const name of ['symlink.tar.gz', 'other.tar.gz', archive]) {
    for (const what of ['restore', 'verify']) {
      assert.equal((await call(what, { file: name, confirm: true })).status, 404);
    }
  }
  assert.deepEqual([checks.length, queue.length], [0, 0]);
});

test('preflight receives environment key only in private child env and returns safe counters', async t => {
  const { call, checks } = fixture(t);
  process.env.QQ_AGENT_BACKUP_KEY = marker;
  const result = await call('verify', { file: archive });
  assert.equal(result.status, 200);
  assert.equal(result.body.count, 2);
  assert.equal(result.body.entries, 7);
  const [{ args, opts }] = checks;
  assert.equal(opts.env.QQ_AGENT_BACKUP_KEY, marker);
  assert.equal(fs.existsSync(opts.env.TMPDIR), false);
  assert.ok(['--json', '--dry-run', '--source-identity'].every(s => args.includes(s)));
  assert.ok(!args.includes('--confirm'));
  guarded([args, result, await call('status')]);
});

for (const [name, reply, exit, expected] of [
  ['bad field', { ok: true, count: marker, entries: 3 }, 0, 'restore'],
  ['too large', { ok: true, count: 1, entries: 100001 }, 0, 'restore'],
  ['contradiction', { ok: true, count: 2, entries: 7 }, 1, 'restore'],
  ['queue-only code', { ok: false, code: 'queue' }, 1, 'restore'],
  ['unknown code', { ok: false, code: marker }, 1, 'restore'],
  ['prototype', { ok: false, code: 'constructor' }, 1, 'restore'],
  ['safe classification', { ok: false, code: 'schema', message: marker }, 1, 'schema']
]) {
  test('backup child whitelist / ' + name, async t => {
    const { call } = fixture(t, { reply, exit });
    const res = await call('verify', { file: plain });
    assert.equal(res.body.ok, false);
    assert.equal(res.body.code, expected);
    guarded(res);
  });
}

for (const present of [true, false]) {
  test('queue refuses environment credentials without fallback / file=' + present, linux, async t => {
    const { queue, key, call } = fixture(t);
    if (present) fs.writeFileSync(key, 'x'.repeat(32), { mode: 0o600 });
    process.env.QQ_AGENT_BACKUP_KEY = marker;
    for (const kind of ['restore', 'run']) {
      const failure = await call(kind, { confirm: true, file: archive });
      assert.equal(failure.body.code, 'keyFile');
      guarded(failure);
    }
    assert.equal(queue.length, 0);
    assert.equal((await call('restore', { confirm: true, file: plain })).status, 202);
    guarded(queue);
    assert.ok(!queue[0].args.includes('--key-file'));
  });
}

for (const kind of ['restore', 'run']) {
  test('only pinned credential references may be handed off / ' + kind, linux, async t => {
    const { file, key, call, audit, queue } = fixture(t);
    assert.equal((await call(kind, { file: archive })).status, 400);
    fs.writeFileSync(key, marker.padEnd(32, '-'), { mode: 0o600 });
    fs.chmodSync(key, 0o644);
    assert.equal((await call(kind, { confirm: true, file: archive })).body.code, 'keyFile');
    fs.chmodSync(key, 0o600);
    const results = await Promise.all([0, 1].map(() => call(kind, { file: archive, confirm: true })));
    assert.deepEqual(results.map(res => res.status).sort(), [202, 409]);
    assert.equal(queue.length, 1);
    const args = queue[0].args;
    assert.ok(args.includes('--json') && args.includes('--queued') && args.includes('--queued-confirm-v1'));
    assert.ok(!args.includes('--confirm'));
    assert.ok(args.some(arg => arg.startsWith('--property=UnsetEnvironment=QQ_AGENT_BACKUP_KEY')));
    assert.equal(args[args.indexOf('--key-file') + 1], key);
    for (const [path, flag] of [[key, '--key-identity'], ...(kind === 'restore' ? [[file, '--source-identity']] : [])]) {
      const st = fs.statSync(path, { bigint: true });
      assert.equal(args[args.indexOf(flag) + 1], [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':'));
    }
    assert.equal(audit.length, 1);
    assert.ok(!JSON.stringify(audit).includes(archive));
    guarded([queue, results, audit]);
  });
}

test('backup key is created by the backup task only, not by the route', linux, async t => {
  const { key, call, queue } = fixture(t);
  assert.equal((await call('restore', { confirm: true, file: archive })).body.code, 'keyFile');
  assert.equal((await call('run', { confirm: true })).status, 202);
  assert.ok(queue[0].args.includes('missing'));
  assert.equal(fs.existsSync(key), false);
});

test('scheduler failure never forwards child stderr or a fake acceptance', linux, async t => {
  const { call, audit } = fixture(t, { fail: true });
  const result = await call('restore', { confirm: true, file: plain });
  assert.equal(result.status, 500);
  assert.deepEqual(audit, []);
  guarded(result);
});

for (const reason of ['timeout', 'cancelled']) {
  test('preflight waits for close before private workspace cleanup / ' + reason, linux, async () => {
    const controller = new AbortController();
    const signals = [];
    let privateDir;
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), pid: 42 });
    const result = await checkBackupSource([], {
      start(_prog, _args, opts) {
        privateDir = opts.env.TMPDIR;
        assert.equal(fs.statSync(privateDir).mode & 0o777, 0o700);
        if (reason === 'cancelled') queueMicrotask(() => controller.abort());
        return child;
      },
      signal: controller.signal, timeoutMs: reason === 'timeout' ? 5 : 1000, graceMs: 5,
      killGroup(pid, sig) {
        signals.push([pid, sig, fs.existsSync(privateDir)]);
        if (signals.length === 2) queueMicrotask(() => child.emit('close', null));
      }
    });
    assert.equal(result.code, reason);
    assert.deepEqual(signals.slice(0, 2), [[-42, 'SIGTERM', true], [-42, 'SIGKILL', true]]);
    assert.equal(fs.existsSync(privateDir), false);
  });
}

test('whitespace is not a queue credential, missing reference remains explicit', linux, async t => {
  const { call, queue, key } = fixture(t);
  process.env.QQ_AGENT_BACKUP_KEY = '   ';
  fs.writeFileSync(key, 'a'.repeat(64), { mode: 0o600 });
  assert.equal((await call('restore', { confirm: true, file: archive })).status, 202);
  assert.ok(queue[0].args.includes('--key-identity'));
  assert.equal(queue[0].env.QQ_AGENT_BACKUP_KEY, undefined);
  assert.ok(!queue[0].args.some(a => a.startsWith('--setenv=')));
});
