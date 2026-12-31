import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'credential-scope-'));
process.env.QQ_AGENT_DATA_DIR = dir;
const originalEnv = process.env.ASR_API_KEY;
delete process.env.ASR_API_KEY;
after(() => {
  if (originalEnv !== undefined) process.env.ASR_API_KEY = originalEnv;
  rmSync(dir, { recursive: true, force: true });
});

const { DEFAULT_CONFIG, planConfigUpdate, asrApiKey } = await import('../src/core/config.js');
const { prepareConfigPatch } = await import('../src/console/config/prepare-patch.js');
const { checkCredentialScope } = await import('../src/console/config/credential-scope.js');
const { ttsKeyFor } = await import('../src/llm/tts-presets.js');

const first = 'https://first.invalid/v1';
const other = 'https://second.invalid/v1';
const refused = { httpStatus: 400, code: 'INVALID_PROVIDER_KEY' };
function fixture() {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.api.baseUrl = first;
  cfg.magpie = { enabled: true, baseUrl: first, apiKey: 'gateway' };
  cfg.tts = { provider: 'openai', baseUrl: first, keys: { custom: 'current', fish: 'saved' } };
  cfg.asr = { provider: 'openai', baseUrl: first, apiKey: 'current',
    apiKeyProvider: 'openai', apiKeyHost: 'first.invalid' };
  return cfg;
}

function check(current, draft) {
  const { patch } = prepareConfigPatch(structuredClone(draft), current, {
    stableJson: JSON.stringify, getBoundServerHost: () => 'localhost'
  });
  const planned = planConfigUpdate(current, patch);
  const args = [current, planned, draft];
  const before = structuredClone(args);
  try { checkCredentialScope(...args); } finally { assert.deepEqual(args, before); }
  return planned;
}

const { resolveImageGenAuth } = await import('../src/llm/image-gen.js');
const { replacementTargetPatch } = await import('../src/core/model-replacement-targets.js');
const { sanitizeConfigSecrets } = await import('../src/core/secret-keys.js');
const { openAiCompatibleTranscribe } = await import('../src/llm/asr-openai.js');
const { synthesizeSpeech } = await import('../src/llm/tts-openai.js');
const { chatCompletionWithRetry } = await import('../src/llm/llm.js');
const { setRuntimeConfig } = await import('../src/core/config.js');
const moved = 'https://first.invalid/V1';
const slash = 'https://FIRST.invalid:443/v1/';
const fixtureFor = channel => {
  const cfg = fixture();
  cfg.imageGen = { baseUrl: first, apiKey: 'picture', apiKeyHost: 'first.invalid' };
  cfg.api.fallback = { baseUrl: first, enabled: false, apiKey: 'reserve', apiKeyHost: 'first.invalid', model: 'backup' };
  if (channel === 'env') cfg.asr.apiKey = '';
  return cfg;
};
const variants = {
  asr: (baseUrl, apiKey) => ({ asr: { provider: 'openai', baseUrl, apiKey } }),
  tts: (baseUrl, apiKeyInput) => ({ tts: { provider: 'openai', service: 'custom', baseUrl, apiKeyInput } }),
  imageGen: (baseUrl, apiKey) => ({ imageGen: { baseUrl, apiKey } }),
  fallback: (baseUrl, apiKey) => ({ api: { fallback: { baseUrl, apiKey } } })
};
for (const [channel, build] of Object.entries(variants)) {
  const prior = { asr: 'current', tts: 'current', imageGen: 'picture', fallback: 'reserve' }[channel];
  for (const [name, target] of [
    ['case', moved], ['tenant', first + '/other'], ['protocol', first.replace('https:', 'http:')],
    ['query', first + '?x'], ['fragment', first + '#x'], ['escaped slash', first + '%2Fextra'],
    ['dot', first + '/other/..'], ['escaped dot', first + '/%2e/'], ['userinfo', first.replace('first', 'acct@first')]
  ]) test('credential target / ' + channel + ' / ' + name, () => {
    for (const k of ['******', prior]) assert.throws(() => check(fixtureFor(channel), build(target, k)),
      e => e.httpStatus === 400);
  });
  test('credential target / ' + channel + ' / positive', () => {
    const before = fixtureFor(channel);
    const node = cfg => channel === 'fallback' ? cfg.api.fallback : cfg[channel];
    const get = cfg => channel === 'tts' ? ttsKeyFor(node(cfg)) : node(cfg).apiKey;
    assert.equal(get(check(before, build(slash, '******'))), prior);
    const after = check(before, build(moved, 'new-scope-sentinel-131'));
    assert.equal(get(after), 'new-scope-sentinel-131');
    assert.ok(!JSON.stringify(sanitizeConfigSecrets(after)).includes('new-scope-sentinel-131'));
    assert.throws(() => check(after, build(first, '******')), e => e.httpStatus === 400);
  });
}
test('credential target / ASR environment fallback cannot change path or provider', () => {
  process.env.ASR_API_KEY = 'env-only';
  try {
    const cfg = fixtureFor('env');
    assert.equal(asrApiKey(check(cfg, { asr: { baseUrl: slash } })), 'env-only');
    assert.throws(() => check(cfg, { asr: { baseUrl: moved } }), refused);
    assert.throws(() => check(cfg, { asr: { provider: 'volc' } }), refused);
  } finally { delete process.env.ASR_API_KEY; }
});
test('credential target / image shared only for actual image endpoint', () => {
  const resolve = baseUrl => resolveImageGenAuth({ imageGen: { baseUrl }, api: { baseUrl: first }, apiKey: 'chat' });
  for (const value of [slash, first + '/images/generations/', '']) assert.equal(resolve(value).reused, true);
  for (const value of [moved, first + '/extra', first.replace('https:', 'http:'), first + '?x']) {
    assert.equal(resolve(value).key, '');
  }
});
for (const channel of ['imageGen', 'fallback']) test('credential target / inherited primary / ' + channel, () => {
  const cfg = fixtureFor(channel);
  const sec = channel === 'fallback' ? cfg.api.fallback : cfg.imageGen;
  sec.baseUrl = '';
  assert.throws(() => check(cfg, { api: { baseUrl: moved } }), e => e.httpStatus === 400);
});
for (const channel of ['asr', 'imageGen']) {
  test('credential target / remembered exact path, no guessed tenant / ' + channel, () => {
    const build = variants[channel];
    const a = check(fixtureFor(channel), build(first + '/A', 'fresh-a'));
    const b = check(a, build(other, 'fresh-b'));
    assert.equal(check(b, build(first + '/A', '******'))[channel].apiKey, 'fresh-a');
    const draft = build(first + '/B', '******');
    draft[channel].apiKeyTargets = { ['first.invalid']: first + '/B', ['openai|first.invalid']: first + '/B' };
    assert.throws(() => check(b, draft), e => e.httpStatus === 400);
    assert.throws(() => check(b, { [channel]: { __replace__: draft[channel] } }), e => e.httpStatus === 400);
  });
  test('credential target / no same host inheritance by replacement / ' + channel, () => {
    const cfg = fixtureFor(channel);
    cfg.providers = [{ id: 's', baseURL: moved, models: ['x'] }];
    cfg.providerKeys = { s: 'catalog' };
    const patch = replacementTargetPatch(cfg, channel, { source: 'catalog', providerId: 's', model: 'x' });
    assert.equal(patch[channel].apiKey, 'catalog');
    delete cfg.providerKeys.s;
    assert.throws(() => replacementTargetPatch(cfg, channel, { source: 'catalog', providerId: 's', model: 'x' }));
  });
}
test('credential target / fallback never lends the primary key to its same-host neighbor', async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const cfg = fixtureFor('fallback');
  cfg.api.model = 'primary';
  cfg.api.apiKey = 'current';
  cfg.api.fallback = { enabled: true, baseUrl: moved, model: 'backup', apiKey: '' };
  setRuntimeConfig(cfg);
  const calls = [];
  globalThis.fetch = async raw => {
    calls.push(new URL(raw).pathname === '/v1/chat/completions' ? 'original' : 'other');
    return Response.json({ error: { message: 'overloaded' } }, { status: 503 });
  };
  await assert.rejects(chatCompletionWithRetry({ messages: [{ role: 'user', content: 'test' }] }, 0));
  assert.deepEqual(calls, ['original']);
});
for (const c of ['tts', 'asr']) test('credential target / redirect disabled / ' + c, async () => {
  let mode;
  const fetchFn = async (_url, options) => {
    mode = options.redirect;
    return new Response('ok', { status: 200 });
  };
  const opts = { model: 'm', apiKey: 'fake', baseUrl: first };
  if (c === 'tts') await synthesizeSpeech({ cfg: opts, text: 'sample', fetchFn });
  else await openAiCompatibleTranscribe(Buffer.from('test'), { ...opts, fetchFn });
  assert.equal(mode, 'error');
});

const { modelSwitchAllowed } = await import('../src/core/provider-credentials.js');
const { resolveApiKey } = await import('../src/llm/llm.js');

for (const provider of ['magpie', 'registered']) test('credential target / effective provider / ' + provider, () => {
  const cfg = fixtureFor('chat');
  cfg.api.provider = provider;
  cfg.providerKeys = { [provider]: 'catalog' };
  cfg.providers = provider === 'registered' ? [{ id: provider, baseURL: first }] : [];
  const expected = provider === 'registered' ? 'catalog' : 'gateway';
  assert.equal(resolveApiKey(cfg), expected);
  assert.ok(modelSwitchAllowed(cfg, { api: { provider, baseUrl: first } }, {}));
  assert.ok(!modelSwitchAllowed(cfg, { api: { provider, baseUrl: moved } }, {}));
  cfg.api.baseUrl = moved;
  assert.equal(resolveApiKey(cfg), '');
  cfg.api.baseUrl = slash;
  assert.equal(resolveApiKey(cfg), expected);
});

test('credential target / direct catalog switch cannot activate dormant image keys', () => {
  const cfg = fixtureFor('imageGen');
  cfg.imageGen = { baseUrl: '', keys: { 'second.invalid': 'dormant' } };
  const after = planConfigUpdate(cfg, { api: { baseUrl: other } });
  assert.equal(resolveImageGenAuth(after).key, '');
  assert.equal(after.imageGen.keys['second.invalid'], 'dormant');
  cfg.imageGen = { baseUrl: '', apiKey: 'old' };
  const rebound = planConfigUpdate(cfg, { api: { baseUrl: moved } });
  assert.equal(resolveImageGenAuth(rebound).key, '');
  const restored = planConfigUpdate(rebound, { api: { baseUrl: first } });
  assert.equal(resolveImageGenAuth(restored).key, 'old');
});

test('credential target / direct switch cannot reactivate a disabled fallback on a different tenant', () => {
  const cfg = fixtureFor('fallback');
  cfg.api.fallback = { apiKey: 'legacy', baseUrl: '', enabled: false, model: 'backup' };
  const after = planConfigUpdate(cfg, { api: { baseUrl: moved } });
  assert.throws(() => planConfigUpdate(after, { api: { fallback: { enabled: true } } }), refused);
  const restored = planConfigUpdate(after, { api: { baseUrl: first, fallback: { enabled: true } } });
  assert.equal(restored.api.fallback.apiKey, 'legacy');
});

test('credential target / an addressless legacy voice key cannot be adopted or block unrelated edits', () => {
  const cfg = fixture();
  cfg.tts = { provider: 'openai', baseUrl: '', keys: { custom: 'saved' } };
  assert.ok(check(cfg, { api: { model: 'alternative' } }));
  assert.throws(() => check(cfg, { tts: { baseUrl: first } }), refused);
  assert.throws(() => check(cfg, { tts: { service: 'custom', apiKeyInput: 'fresh' } }), refused);
  const next = check(cfg, { tts: { service: 'custom', baseUrl: first, apiKeyInput: 'fresh' } });
  assert.equal(ttsKeyFor(next.tts), 'fresh');
});

test('credential target / live gateway never follows redirects or echoes its credential', async () => {
  const { fetchLiveMagpieProvider } = await import('../src/core/magpie-provider.js');
  const sentinel = 'gateway-sentinel-131';
  const cfg = { magpie: { enabled: true, baseUrl: first, apiKey: sentinel } };
  let mode;
  const ok = await fetchLiveMagpieProvider(cfg, { force: true, fetchImpl: async (_url, options) => {
    mode = options.redirect;
    return Response.json({ data: [{ id: sentinel }, { id: 'good', display_name: sentinel, reasoning_levels: [sentinel, 'high'] }] });
  } });
  assert.equal(mode, 'error');
  assert.deepEqual(ok.provider.models, ['good']);
  assert.equal(JSON.stringify(ok).includes(sentinel), false);
  const unavailable = await fetchLiveMagpieProvider(cfg, { force: true, fetchImpl: async () => { throw new Error(sentinel); } });
  assert.equal(unavailable.status.ok, false);
  assert.equal(JSON.stringify(unavailable).includes(sentinel), false);
});

test('credential target / an old unbound image key can return only to its original tenant across hops', () => {
  let cfg = fixture();
  cfg.imageGen = { baseUrl: '', apiKey: 'original' };
  for (const baseUrl of [other, 'https://third.invalid/v1', moved, other, first]) {
    cfg = planConfigUpdate(cfg, { api: { baseUrl } });
    assert.equal(resolveImageGenAuth(cfg).key, baseUrl === first ? 'original' : '');
    assert.ok(!cfg.imageGen.apiKeyHost);
  }
});

for (const channel of ['chat', 'tts', 'asr', 'imageGen']) {
  for (const mode of ['duplicate', 'conflicting endpoint']) {
    test('credential target / unambiguous catalog / ' + channel + ' / ' + mode, () => {
      const cfg = fixtureFor(channel);
      cfg.tts.voice = "fixture";
      const row = { id: 'registered', baseURL: first, models: ['x'] };
      cfg.providers = [row];
      cfg.providerKeys = { registered: 'catalog' };
      const plan = () => replacementTargetPatch(cfg, channel, { source: 'catalog', providerId: row.id, model: 'x' });
      assert.ok(plan());
      if (mode === 'duplicate') cfg.providers.push({ ...row, baseURL: other });
      else row.baseUrl = other;
      assert.throws(plan, { httpStatus: 400 });
    });
  }
}
