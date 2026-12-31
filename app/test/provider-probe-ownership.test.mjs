import assert from 'node:assert/strict';
import { test, after, beforeEach, afterEach } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-owner-'));
process.env.QQ_AGENT_DATA_DIR = root;
const { DEFAULT_CONFIG, getConfig, getConfigGeneration, setRuntimeConfig } = await import('../src/core/config.js');
const { probeThinking, testModelChat, fetchProviderModels, testOneProvider } = await import('../src/core/providers.js');
const { providerTarget } = await import('../src/core/provider-credentials.js');
const originalFetch = globalThis.fetch;
const first = 'https://edge.invalid/One';
const other = 'https://edge.invalid/Two';
const token = 'probe-fixture-only';
const request = { baseUrl: first, apiKey: token, providerId: 'custom_a', model: 'small' };

function base() {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.providers = [
    { id: request.providerId, baseURL: first, models: ['small'] },
    { id: 'custom_b', baseURL: other, models: ['other'], apiKey: 'unrelated-inline' }
  ];
  cfg.providerKeys = { custom_a: token };
  Object.assign(cfg.api, { provider: request.providerId, baseUrl: first, model: request.model });
  return cfg;
}
const ok = n => Response.json({ usage: { completion_tokens_details: { reasoning_tokens: n } } });
beforeEach(() => {
  setRuntimeConfig(base());
  globalThis.fetch = async () => ok(3);
});
afterEach(() => { globalThis.fetch = originalFetch; });
after(() => fs.rmSync(root, { recursive: true, force: true }));

test('matching probe updates only its own snapshot without rewriting the key directory', async () => {
  const before = structuredClone(getConfig());
  const gen = getConfigGeneration();
  assert.equal((await probeThinking(request)).persisted, true);
  const cfg = getConfig();
  assert.equal(cfg.providers[0].thinkingProbe.reasoningTokens, 3);
  assert.deepEqual(cfg.providers[1], before.providers[1]);
  assert.deepEqual(cfg.providerKeys, before.providerKeys);
  assert.equal(getConfigGeneration(), gen + 1);
});

test('reversed completions cannot overwrite a newer probe even if the first resolves first', async () => {
  for (const order of [[1, 0], [0, 1]]) {
    setRuntimeConfig(base());
    const barriers = [];
    globalThis.fetch = () => new Promise(resolve => barriers.push(resolve));
    const pending = [probeThinking(request), probeThinking(request)];
    for (const i of order) {
      barriers[i](ok(i + 1));
      assert.equal((await pending[i]).persisted, i === 1);
    }
    assert.equal(getConfig().providers[0].thinkingProbe.reasoningTokens, 2);
  }
});

for (const reason of ['other', 'return', 'rotate', 'stale-error']) {
  test('late probe cannot write after ' + reason, async () => {
    let finish;
    globalThis.fetch = () => new Promise(resolve => { finish = resolve; });
    const pending = probeThinking(request);
    const cfg = base();
    if (reason === 'rotate') cfg.providerKeys.custom_a = 'fixture-rotated';
    else cfg.api.baseUrl = other;
    setRuntimeConfig(cfg);
    if (reason === 'return') setRuntimeConfig(base());
    const gen = getConfigGeneration();
    finish(reason === 'stale-error' ? Response.json({ error: {} }, { status: 400 }) : ok(7));
    assert.equal((await pending).persisted, false);
    assert.equal(gen, getConfigGeneration());
    assert.equal(getConfig().providers[0].thinkingProbe, undefined);
  });
}

test('draft key, model or unregistered same-host path leaves no misleading saved verdict', async () => {
  const gen = getConfigGeneration();
  for (const overrides of [{ model: 'another' }, { apiKey: 'draft' }, { baseUrl: first.toLowerCase(), apiKey: '', providerId: '' }]) {
    const result = await probeThinking({ ...request, ...overrides });
    assert.ok(result.ok);
    assert.equal(result.persisted, false);
    assert.equal(getConfigGeneration(), gen);
  }
});

test('credentialed diagnostics never follow a redirect or echo an upstream secret', async () => {
  const seen = [];
  for (const failure of [false, true]) {
    globalThis.fetch = async (url, init) => {
      seen.push([init.redirect, init.headers.authorization === 'Bearer ' + token]);
      const data = { choices: [{ message: { content: token } }], data: [{ id: token }, { id: 'small' }], error: { message: token } };
      return Response.json(data, { status: failure ? 401 : 200 });
    };
    const results = await Promise.all([
      testModelChat(request), probeThinking(request), testOneProvider(request),
      fetchProviderModels(first, token).catch(e => e.message)
    ]);
    assert.equal(JSON.stringify(results).includes(token), false);
    assert.equal(JSON.stringify(getConfig().providers[0].thinkingProbe).includes(token), false);
    if (!failure) assert.deepEqual(results[3], ['small']);
  }
  assert.deepEqual(seen, Array(8).fill(['error', true]));
});

test('gateway and direct credentials require their own endpoint, including path case', () => {
  const cfg = base();
  cfg.providers = [];
  cfg.api.provider = 'magpie';
  cfg.api.baseUrl = first + '/v1';
  cfg.magpie = { baseUrl: first, apiKey: token, enabled: true };
  assert.equal(providerTarget(cfg, { providerId: 'magpie' }).apiKey === token, true);
  assert.equal(providerTarget(cfg, { baseUrl: cfg.api.baseUrl.toLowerCase() }).apiKey, '');
  assert.throws(() => providerTarget(cfg, { baseUrl: other, providerId: 'magpie' }), { httpStatus: 409 });
  cfg.api.provider = '';
  cfg.api.apiKey = token;
  assert.equal(providerTarget(cfg, { baseUrl: cfg.api.baseUrl + '/' }).apiKey === token, true);
  assert.equal(providerTarget(cfg, { baseUrl: other }).apiKey, '');
});

test('switching paths never forwards the previous custom request body or parameter map', async () => {
  const cfg = base();
  const marker = 'fixture-parameter';
  cfg.api.extraBody = { nested: { authorization: marker } };
  cfg.api.thinkingParams = { off: { authorization: marker } };
  setRuntimeConfig(cfg);
  const transmitted = [];
  globalThis.fetch = async (_url, init) => {
    transmitted.push(init.body.includes(marker));
    return ok(1);
  };
  for (const extraBody of [undefined, cfg.api.extraBody]) {
    const result = await probeThinking({ baseUrl: other, providerId: 'custom_b', model: 'other', thinking: 'off', extraBody });
    assert.ok(!JSON.stringify(result).includes(marker));
  }
  const current = await probeThinking({ ...request, thinking: 'off' });
  assert.ok(!JSON.stringify(current).includes(marker));
  assert.deepEqual(transmitted, [false, false, true]);
});

test('short local credentials do not remove unrelated model IDs containing a matching letter', async () => {
  globalThis.fetch = async () => Response.json({ data: ['work-model', 'k', 'Bearer k'] });
  assert.deepEqual(await fetchProviderModels(first, 'k'), ['work-model']);
});

test('only an explicit legacy direct client pair can reuse a key across destinations', async () => {
  const { modelSwitchAllowed } = await import('../src/core/provider-credentials.js');
  const cfg = base();
  cfg.api.provider = '';
  cfg.api.apiKey = token;
  const web = { origin: 'https://console.invalid' };
  for (const headers of [undefined, web]) {
    assert.equal(modelSwitchAllowed(cfg, { api: { baseUrl: other } }, headers), false);
    assert.equal(modelSwitchAllowed(cfg, { api: { baseUrl: other, apiKey: '******' } }, headers), false);
    const input = { baseUrl: other, apiKey: token };
    assert.equal(modelSwitchAllowed(cfg, { api: input }, headers), !headers);
    assert.equal(modelSwitchAllowed(cfg, { api: { __replace__: input } }, headers), !headers);
  }
});

test('a second spelling cannot mask a direct destination change', async () => {
  const { modelSwitchAllowed } = await import('../src/core/provider-credentials.js');
  const cfg = base();
  cfg.api.provider = '';
  cfg.api.apiKey = token;
  cfg.providers = [];
  const web = { origin: 'https://console.invalid' };
  const pair = { baseUrl: other, baseURL: first };
  assert.equal(modelSwitchAllowed(cfg, { api: pair }, web), false);
  assert.equal(modelSwitchAllowed(cfg, { api: { __replace__: pair } }, web), false);
  cfg.api.baseURL = other;
  assert.equal(providerTarget(cfg, { baseUrl: other }).apiKey, '');
  assert.equal(modelSwitchAllowed(cfg, { api: { baseUrl: other } }, web), false);
});

test('the actual outbound model must match the probe subject before saving', async () => {
  const models = [];
  globalThis.fetch = async (_url, init) => {
    models.push(JSON.parse(init.body).model);
    return ok(9);
  };
  const gen = getConfigGeneration();
  for (const model of ['another', null, '']) {
    const result = await probeThinking({ ...request, extraBody: { model } });
    assert.equal(result.ok, true);
    assert.equal(result.persisted, false);
    assert.equal(getConfigGeneration(), gen);
  }
  assert.equal((await probeThinking({ ...request, extraBody: { model: request.model } })).persisted, true);
  assert.deepEqual(models, ['another', null, '', request.model]);
});
