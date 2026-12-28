// Explicit interception for the runner integration tests. Refuse unowned paths
// or unexpected executables before the gate can release a command.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

const arg = name => process.argv[process.argv.indexOf(name) + 1];
const app = arg('--app-dir');
const data = arg('--data-dir');
const root = path.dirname(app);
assert.match(path.basename(root), /^qq-update-/);
assert.equal(path.join(root, 'app'), app);
assert.equal(path.join(root, 'data'), data);
assert.equal(fs.realpathSync(root), root);
assert.equal(arg('--service'), 'qq-agent-test');
const bin = path.join(root, 'bin');
const load = f => JSON.parse(fs.readFileSync(f));
const send = globalThis.fetch;
globalThis.fetch = (url, options) => {
  const p = new URL(url);
  if (p.pathname.endsWith('/notify-pending')) return Promise.resolve(new Response(null, { status: 503 }));
  if (p.pathname === '/healthz') {
    if (!fs.existsSync(path.join(app, 'package.json'))) return Promise.resolve(new Response(null, { status: 503 }));
    return Promise.resolve(Response.json({ ok: true, ...load(path.join(app, 'package.json')) }));
  }
  assert.equal(p.hostname, '127.0.0.1');
  assert.equal(p.origin, process.env.QQ_AGENT_GITHUB_API);
  return send(url, { ...options, redirect: 'error' });
};
const spawn = cp.spawn;
cp.spawn = (file, argv, opts) => {
  assert.equal(file, '/bin/sh');
  assert.equal(argv[2], 'runner');
  const args = [...argv];
  const command = args[3];
  const params = args.slice(4);
  assert.equal(opts.env.FAKE_DEPLOY_MARKER, undefined);
  assert.equal(opts.env.NODE_OPTIONS, undefined);
  const env = { ...opts.env };
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith('FAKE_')) {
      assert.ok(v.startsWith(root + path.sep));
      env[k] = v;
    }
  }
  if (command === 'git' && params.includes('ls-tree')) {
    args.splice(3, Infinity, '/usr/bin/printf', '%s', '100644 blob ' + 'b'.repeat(40) + '       7\tpackage.json');
    args.splice(4, 1, '%s\\0');
  } else if (command === 'git' || command === path.join(bin, 'npm')) {
    args[3] = path.join(bin, path.basename(command));
    assert.equal(fs.realpathSync(args[3]), args[3]);
  } else {
    assert.ok(opts.cwd.startsWith(data + '/update-work/run-') && opts.cwd.endsWith('/checkout'));
    if (command === '/bin/bash') {
      assert.equal(params[0], path.join(opts.cwd, 'deploy.sh'));
      assert.equal(env.FAKE_DEPLOY_MARKER, path.join(root, 'deployed.txt'));
      args.splice(3, Infinity, '/bin/sh', '-c', [
        'set -eu',
        'if [ -n "${FAKE_DEPLOY_RELEASE:-}" ]; then while [ ! -f "$FAKE_DEPLOY_RELEASE" ]; do sleep 0.05; done; fi',
        'printf "%s" "$QQ_AGENT_SOURCE_REVISION" > "$FAKE_DEPLOY_MARKER"',
        'printf "%s" "$QQ_AGENT_SOURCE_REVISION" > "$2/deployed-revision"',
        'cp -R package.json package-lock.json deploy.sh scripts src "$1/"',
        'printf "%s" "$3" > "$1/.deployment.json"'
      ].join('\n'), 'fixture', app, data, JSON.stringify({
        ...load(path.join(app, '.deployment.json')), repository: env.QQ_AGENT_REPOSITORY, branch: env.QQ_AGENT_BRANCH
      }));
    } else {
      assert.equal(command, process.execPath);
      assert.ok(params.includes('--test') || params.includes('--check'));
      args.splice(3, Infinity, '/usr/bin/true');
    }
  }
  return spawn(file, args, { ...opts, env });
};
cp.spawnSync = cp.exec = cp.execSync = cp.execFile = cp.execFileSync = cp.fork = () => assert.fail('unexpected process');
syncBuiltinESMExports();
