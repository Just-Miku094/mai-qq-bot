import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

// Only the console router listens, on a random loopback port. No real provider,
// protocol client, app startup, background pricing probes or credential file.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-route-'));
process.env.QQ_AGENT_DATA_DIR = dir;
const { DEFAULT_CONFIG, getConfig, setRuntimeConfig } = await import('../src/core/config.js');
const { createConsoleHttp } = await import('../src/console/http-server.js');
const { registerProviderRoutes } = await import('../src/console/routes/providers.js');
const A = 'https://alpha.invalid/team/v1';
const B = 'https://beta.invalid/team/v1';
const unknown = 'https://beta.invalid/draft/v1';
const sameHost = 'https://alpha.invalid/other/v1';
const caseVariant = 'https://alpha.invalid/Team/v1';
const gateway = 'https://gateway.invalid/v1';
const allKeys = { A: randomUUID(), B: randomUUID(), manual: randomUUID(), fresh: randomUUID(), gateway: randomUUID() };
const token = randomUUID();
const endpoints = ['fetch-models', 'test-chat', 'probe-thinking', 'test-one'];
const noop = () => {};
const web = createConsoleHttp({ sessions: {}, log: noop, isStopping: () => false, getIncidentPilot: () => null });
registerProviderRoutes(web.router, {
  ...web, getConfig, log: noop, asrInstallSnapshot: noop, getAsrRunning: noop, removeLocalAsrFiles: noop,
  startAsrInstall: noop
});
const { deviceGuard } = await import('../src/console/config/device-guard.js');
const { readConfigSnapshot } = await import('../src/core/config.js');
const { revisions } = deviceGuard(web.router, web);
const outgoing = [];
const transport = globalThis.fetch;
const clean = text => ![token, ...Object.values(allKeys)].some(secret => text.includes(secret));
globalThis.fetch = async (url, options) => {
  const headers = new Headers(options.headers);
  const auth = headers.get('authorization');
  headers.delete('authorization');
  const owner = auth === null ? 'none' :
    Object.entries(allKeys).find(([, key]) => auth === 'Bearer ' + key)?.[0] || 'unexpected';
  const safe = clean(JSON.stringify([url, ...headers, options.body]));
  outgoing.push([safe ? String(url) : 'unexpected', owner]);
  return Response.json({
    data: [{ id: 'fixture' }], choices: [{ message: { content: '2' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1 }
  });
};
await new Promise(resolve => web.server.listen(0, '127.0.0.1', resolve));
const port = web.server.address().port;
after(async () => {
  await new Promise(resolve => web.server.close(resolve));
  globalThis.fetch = transport;
  fs.rmSync(dir, { recursive: true, force: true });
});

function reset(change = noop) {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.server.token = token;
  cfg.timeControl = { enabled: false };
  cfg.api = { ...cfg.api, provider: 'custom_a', baseUrl: A, model: 'fixture', apiKey: allKeys.A };
  cfg.providers = [
    { id: 'custom_a', baseURL: A, models: ['fixture'] },
    { id: 'custom_b', baseURL: B, models: ['fixture'] }
  ];
  cfg.providerKeys = { custom_a: allKeys.A, custom_b: allKeys.B };
  cfg.magpie = { enabled: true, baseUrl: gateway, apiKey: allKeys.gateway };
  change(cfg);
  setRuntimeConfig(cfg);
}

// Using node:http avoids undici adding Sec-Fetch-Mode to the CLI control case.
async function post(op, body, browser = true) {
  outgoing.length = 0;
  const origin = 'http://127.0.0.1:' + port;
  const headers = { 'x-config-revision': revisions.issue(readConfigSnapshot()), 'content-type': 'application/json', 'x-console-token': token };
  if (browser === true) headers.origin = origin;
  else if (browser) Object.assign(headers, browser);
  const { status, text } = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: '/api/providers' + (op ? '/' + op : ''), method: 'POST', headers
    }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(JSON.stringify({ model: 'fixture', ...body }));
  });
  assert.ok(clean(text), 'a credential was present in a console response');
  const data = JSON.parse(text);
  return { status, ok: data.ok === true && data.result?.ok !== false, sent: outgoing.slice() };
}

const matrix = [
  ['selected', { baseUrl: A }, A, 'A'],
  ['catalog + trailing slashes', { baseUrl: B + '///' }, B, 'B'],
  ['same host, different owner', { baseUrl: sameHost }, sameHost, 'B',
    c => { c.providers[1].baseURL = sameHost; }],
  ['catalog + mask', { baseUrl: B, apiKey: '******' }, B, 'B'],
  ['catalog with no key', { baseUrl: B }, B, 'none', c => { delete c.providerKeys.custom_b; }],
  ['legacy inline', { baseUrl: B }, B, 'B', c => {
    c.providerKeys.custom_b = '******';
    c.providers[1].apiKey = allKeys.B;
  }],
  ['catalog wins over stale inline', { baseUrl: B }, B, 'B', c => { c.providers[1].apiKey = allKeys.A; }],
  ['catalog wins over legacy global', { baseUrl: A }, A, 'A', c => { c.api.apiKey = allKeys.manual; }],
  ['selected no key ignores global', { baseUrl: A }, A, 'none', c => { delete c.providerKeys.custom_a; }],
  ['direct mode', { baseUrl: A }, A, 'manual', c => {
    c.api.provider = '';
    c.api.apiKey = allKeys.manual;
    c.providers = [];
  }],
  ['unlisted target', { baseUrl: unknown }, unknown, 'none'],
  ['case-sensitive path', { baseUrl: caseVariant }, caseVariant, 'none'],
  ['ambiguous URL', { baseUrl: B }, B, 'none', c => { c.providers.push({ id: 'custom_c', baseURL: B }); }],
  ['duplicate ID', { baseUrl: B }, B, 'none', c => { c.providers.push({ id: 'custom_b', baseURL: unknown }); }],
  ['by ID only', { providerId: 'custom_b' }, B, 'B'],
  ['matched ID', { providerId: 'custom_b', baseUrl: B }, B, 'B'],
  ['gateway by ID', { providerId: 'magpie' }, gateway, 'gateway'],
  ['selected gateway to catalog', { baseUrl: B }, B, 'B',
    c => { Object.assign(c.api, { baseUrl: gateway, provider: 'magpie' }); }],
  ['explicit new key', { baseUrl: B, keyTarget: B + '/', apiKey: allKeys.fresh }, B, 'fresh'],
  ['new destination', { baseUrl: unknown, keyTarget: unknown, apiKey: allKeys.fresh }, unknown, 'fresh'],
  ['legacy non-browser', { baseUrl: B, apiKey: allKeys.fresh }, B, 'fresh', noop, false]
];

const rejected = [
  ['unknown ID', { providerId: 'missing', baseUrl: A }],
  ['mismatched ID', { providerId: 'custom_a', baseUrl: B }],
  ['gateway mismatch', { providerId: 'magpie', baseUrl: B }],
  ['stale browser', { baseUrl: B, apiKey: allKeys.fresh }],
  ['wrong key target', { baseUrl: B, apiKey: allKeys.fresh, keyTarget: A }],
  ['invalid key target type', { baseUrl: B, apiKey: allKeys.fresh, keyTarget: [B] }],
  ['browser mode', { baseUrl: B, apiKey: allKeys.fresh }, { 'sec-fetch-mode': 'cors' }],
  ['browser referrer', { baseUrl: B, apiKey: allKeys.fresh }, { referer: 'http://localhost/' }],
  ['CLI mismatched target', { baseUrl: B, apiKey: allKeys.fresh, keyTarget: A }, false]
];

for (const op of endpoints) {
  test(op + ' uses the owner of the actual request URL', async () => {
    const suffix = ['fetch-models', 'test-one'].includes(op) ? '/models' : '/chat/completions';
    for (const [label, body, base, owner, change, browser] of matrix) {
      reset(change);
      assert.deepEqual(await post(op, body, browser), {
        status: 200, ok: true, sent: [[base + suffix, owner]]
      }, label);
    }
  });
  test(op + ' rejects stale requests before egress', async () => {
    for (const [label, body, browser] of rejected) {
      reset();
      const before = JSON.stringify(getConfig());
      assert.deepEqual(await post(op, body, browser), { status: 409, ok: false, sent: [] }, label);
      assert.ok(JSON.stringify(getConfig()) === before, label);
    }
  });
}

test('provider registration never saves unbound browser keys or changes other entries', async () => {
  const submission = { baseUrl: B, apiKey: allKeys.fresh, models: ['fixture'] };
  for (const keyTarget of [undefined, A, caseVariant, [], false]) {
    reset();
    const before = JSON.stringify(getConfig());
    assert.deepEqual(await post('', { ...submission, keyTarget }), { status: 409, ok: false, sent: [] });
    assert.ok(JSON.stringify(getConfig()) === before);
  }
  for (const browser of [true, false]) {
    reset();
    const body = browser ? { ...submission, keyTarget: B } : submission;
    assert.deepEqual(await post('', body, browser), { status: 200, ok: true, sent: [] });
    assert.ok(getConfig().providerKeys.custom_a === allKeys.A);
    assert.ok(getConfig().providerKeys.custom_b === allKeys.fresh);
  }
});

test('recheck the model list address before mutating an existing provider', async () => {
  reset();
  const before = JSON.stringify(getConfig());
  const params = { providerId: 'custom_b', models: ['new-model'] };
  for (const baseUrl of [undefined, A, B.toUpperCase(), unknown, [B]]) {
    assert.deepEqual(await post('models', { ...params, baseUrl }), { status: 409, ok: false, sent: [] });
    assert.ok(JSON.stringify(getConfig()) === before);
  }
  assert.deepEqual(await post('models', { ...params, baseUrl: B }), { status: 200, ok: true, sent: [] });
  assert.equal(getConfig().providers[1].models.includes('new-model'), true);
});

test('batch connectivity checks fail closed on ambiguous IDs', async () => {
  reset(c => { c.providers[1].id = c.providers[0].id; });
  assert.deepEqual(await post('test-all', {}), { status: 409, ok: false, sent: [] });
  reset();
  assert.deepEqual(await post('test-all', {}), {
    status: 200, ok: true, sent: [[A + '/models', 'A'], [B + '/models', 'B']]
  });
});

test('standalone key command binds a browser edit to the address, even after ID reuse', async () => {
  const params = { providerId: 'custom_b', apiKey: allKeys.fresh };
  for (const [body, browser] of [
    [params, true], [{ ...params, baseUrl: B }, true],
    [{ ...params, baseUrl: B, keyTarget: B }, true],
    [{ ...params, baseUrl: unknown, keyTarget: B }, true],
    [{ ...params, baseUrl: B, keyTarget: B, apiKey: '' }, true],
    [{ ...params, baseUrl: B }, false]
  ]) {
    reset(c => { c.providers[1].baseURL = unknown; });
    const before = JSON.stringify(getConfig());
    assert.deepEqual(await post('set-key', body, browser), { status: 409, ok: false, sent: [] });
    assert.ok(JSON.stringify(getConfig()) === before);
  }
  for (const browser of [true, false]) {
    reset();
    const body = browser ? { ...params, baseUrl: B, keyTarget: B } : params;
    assert.deepEqual(await post('set-key', body, browser), { status: 200, ok: true, sent: [] });
    assert.ok(getConfig().providerKeys.custom_b === allKeys.fresh);
    assert.ok(getConfig().providerKeys.custom_a === allKeys.A);
  }
});
