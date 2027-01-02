import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { format } from 'node:util';

const STATUS = '/api/status';
const PREVIEW = '/api/runtime/preview';
const COMMIT = '/api/runtime/commit';
const OBSERVE = '/api/runtime';
const sentinel = 'runtime-private-marker';
const version = sentinel + '-generation';
const ticket = sentinel + '-ticket';
const token = sentinel + '-token';
const activate = ['activate', '--confirm-exclusive'];
const withBacklog = [...activate, '--with-backlog'];
const preview = { ok: true, action: 'activate-skip', pending: 17, deferred: 2, ticket };
const receipt = { ok: true, mode: 'active', paused: false, pending: 17, deferred: 2 };
const observed = { ok: true, mode: 'observe', paused: true, pending: 0, deferred: 0 };

function status(mode = 'observe', paused = false, recovery = false) {
  return { orchestrator: { mode }, paused, runtimeControl: { version, mode, paused, recovery } };
}

// Execute the actual command against a disposable installation and an in-memory fetch.
// The API responses are independent of request bodies, including during read-only verification.
async function run(t, args, responses) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-manage-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const file of ['scripts/manage.mjs', 'src/core/sqlite.js']) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.copyFileSync(new URL('../' + file, import.meta.url), path.join(root, file));
  }
  const write = (name, data) => fs.writeFileSync(path.join(root, name), JSON.stringify(data));
  write('package.json', { type: 'module' });
  write('.deployment.json', { data: root });
  write('config.json', { server: { host: '::', port: 8123, token } });
  const events = [];
  const calls = [];
  const output = [];
  const capture = (...values) => {
    events.push('output');
    output.push(format(...values));
  };
  t.mock.method(console, 'log', capture);
  t.mock.method(console, 'error', capture);
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    const route = new URL(url).pathname;
    const body = request.body ? JSON.parse(request.body) : undefined;
    const response = responses[calls.length];
    events.push(route);
    calls.push({ route, body, method: request.method, authenticated: request.headers['x-console-token'] === token,
      local: new URL(url).origin === 'http://[::1]:8123', redirect: request.redirect });
    if (!response || response.offline) throw new Error(sentinel);
    const code = response.http || 200;
    return { ok: code >= 200 && code < 300, status: code, json: async () => {
      if (response.invalid) throw new SyntaxError(sentinel);
      return structuredClone(response);
    } };
  });
  const { argv, exitCode } = process;
  const entry = path.join(root, 'scripts/manage.mjs');
  process.argv = [process.execPath, entry, ...args];
  process.exitCode = 0;
  let code;
  try {
    await import(pathToFileURL(entry).href);
    code = process.exitCode;
  } finally {
    process.argv = argv;
    process.exitCode = exitCode;
    t.mock.restoreAll();
  }
  assert.ok(!output.join('\n').includes(sentinel), 'opaque state must never reach the terminal');
  for (const call of calls) {
    assert.equal(call.local, true);
    assert.equal(call.authenticated, true);
    assert.equal(call.method, call.route === STATUS ? 'GET' : 'POST');
    if (args[0] !== 'health') assert.equal(call.redirect, 'error');
  }
  return { code, output, events, routes: calls.map(c => c.route), bodies: calls.map(c => c.body) };
}

test('activate displays both preview counts before committing once and prints only the receipt fields', async t => {
  const r = await run(t, activate, [status(), preview, { ...receipt, ticket, version, error: sentinel }]);
  assert.equal(r.code, 0);
  assert.deepEqual(r.events, [STATUS, PREVIEW, 'output', COMMIT, 'output']);
  assert.deepEqual(r.bodies, [undefined, { action: 'activate-skip', version },
    { version, action: 'activate-skip', mode: 'active', confirmExclusive: true, skipBacklog: true, ticket }]);
  assert.match(r.output[0], /pending.*17.*deferred.*2/);
  assert.deepEqual(JSON.parse(r.output[1]), receipt);
});

test('zero pending and deferred still require a bound preview', async t => {
  const empty = { pending: 0, deferred: 0 };
  const r = await run(t, activate, [status(), { ...preview, ...empty }, { ...receipt, ...empty }]);
  assert.equal(r.code, 0);
  assert.deepEqual(r.routes, [STATUS, PREVIEW, COMMIT]);
  assert.equal(r.bodies[2].ticket, ticket);
});

test('activate --with-backlog preserves pause without preview or a ticket', async t => {
  const reply = { ...observed, mode: 'active' };
  const r = await run(t, withBacklog, [status('observe', true), reply]);
  assert.equal(r.code, 0);
  assert.deepEqual(r.routes, [STATUS, COMMIT]);
  assert.deepEqual(r.bodies, [undefined, { version, action: 'activate', mode: 'active', confirmExclusive: true, skipBacklog: false }]);
  assert.deepEqual(JSON.parse(r.output[0]), reply);
});

test('observe remains available independently of the state or a preview', async t => {
  const r = await run(t, ['observe'], [{ ...observed, token, ticket }]);
  assert.equal(r.code, 0);
  assert.deepEqual(r.routes, [OBSERVE]);
  assert.deepEqual(r.bodies, [{ mode: 'observe' }]);
  assert.deepEqual(JSON.parse(r.output[0]), observed);
});

test('health keeps the package version and excludes the runtime capability', async t => {
  const current = { ...status(), version: '1.2.3' };
  const r = await run(t, ['health'], [current]);
  assert.equal(r.code, 0);
  assert.deepEqual(r.routes, [STATUS]);
  delete current.runtimeControl.version;
  assert.deepEqual(JSON.parse(r.output[0]), current);
});

for (const args of [['activate'], ['activate', '--with-backlog'], [...activate, '--with-baklog']]) {
  test('no request for unconfirmed or ambiguous ' + args.join(' '), async t => {
    const r = await run(t, args, []);
    assert.equal(r.code, 1);
    assert.deepEqual(r.routes, []);
  });
}

for (const [name, reply] of Object.entries({
  legacy: { orchestrator: { mode: 'observe' }, paused: false },
  active: status('active'),
  recovery: status('observe', true, true),
  incomplete: { runtimeControl: { version, mode: 'observe', paused: false } },
  contradictory: { ...status(), paused: true },
  'wrong mode': { ...status(), orchestrator: { mode: 'active' } },
  'blank version': { runtimeControl: { ...status().runtimeControl, version: ' ' } },
  'bad response': { invalid: true },
  offline: { offline: true }
})) {
  for (const args of [activate, withBacklog]) {
    test(args.join(' ') + ' refuses ' + name + ' state without a POST', async t => {
      const r = await run(t, args, [reply]);
      assert.equal(r.code, 1);
      assert.deepEqual(r.routes, [STATUS]);
    });
  }
}

for (const [name, delta] of Object.entries({
  stale: { http: 409, error: sentinel }, failed: { ok: false }, swapped: { action: 'resume-skip' },
  negative: { pending: -1 }, unsafe: { deferred: Number.MAX_SAFE_INTEGER + 1 }, fractional: { deferred: 0.1 },
  string: { pending: '17' }, missing: { ticket: undefined }, blank: { ticket: ' ' }, invalid: { invalid: true }
})) {
  test('no activation on ' + name + ' preview', async t => {
    const r = await run(t, activate, [status(), { ...preview, ...delta }]);
    assert.equal(r.code, 1);
    assert.deepEqual(r.routes, [STATUS, PREVIEW]);
  });
}

for (const [name, delta] of Object.entries({
  lost: { offline: true }, invalid: { invalid: true }, conflict: { http: 409, error: sentinel },
  busy: { http: 503 }, accepted: { http: 202 }, failed: { ok: false }, swapped: { mode: 'observe' },
  paused: { paused: true }, missing: { pending: undefined }, mismatch: { deferred: 1 }
})) {
  test('only a read after ' + name + ' commit, even if active is observed', async t => {
    const r = await run(t, activate, [status(), preview, { ...receipt, ...delta }, status('active')]);
    assert.equal(r.code, 1);
    assert.deepEqual(r.routes, [STATUS, PREVIEW, COMMIT, STATUS]);
    assert.match(r.output.at(-1), /active/);
  });
}

test('preserving backlog rejects nonzero marked counts and never resends after offline verification', async t => {
  const r = await run(t, withBacklog, [status(), receipt, { offline: true }]);
  assert.equal(r.code, 1);
  assert.deepEqual(r.routes, [STATUS, COMMIT, STATUS]);
});

test('legacy observe receipt never causes a second action', async t => {
  const r = await run(t, ['observe'], [{ ok: true, mode: 'observe', ticket }, { paused: true }]);
  assert.equal(r.code, 1);
  assert.deepEqual(r.routes, [OBSERVE, STATUS]);
});
