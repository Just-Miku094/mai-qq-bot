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
const { ttsKeyFor, ttsServiceById } = await import('../src/llm/tts-presets.js');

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

test('custom TTS address edits cannot reuse a shared custom slot across origins', () => {
  const cfg = fixture();
  const input = { service: 'custom', baseUrl: other, apiKeyInput: '******' };
  assert.throws(() => check(cfg, { tts: input }), refused);
  assert.throws(() => check(cfg, { tts: { __replace__: input } }), refused);
  assert.throws(() => check(cfg, { tts: { ...input, baseUrl: first.replace('https', 'http') } }), refused);
  const same = check(cfg, { tts: { ...input, baseUrl: first + '/' } });
  assert.equal(ttsKeyFor(same.tts), 'current');
  const fresh = check(cfg, { tts: { ...input, apiKeyInput: 'replacement' } });
  assert.equal(ttsKeyFor(fresh.tts), 'replacement');
  assert.equal(fresh.tts.keys.fish, 'saved');
});

test('TTS presets reuse their own key but a mismatched selector cannot park a key in the wrong slot', () => {
  const cfg = fixture();
  const fish = { service: 'fish', provider: 'fish', baseUrl: ttsServiceById('fish').baseUrl };
  const next = check(cfg, { tts: fish });
  assert.equal(ttsKeyFor(next.tts), 'saved');
  assert.throws(() => check(cfg, { tts: { ...fish, baseUrl: other } }), refused);
  assert.throws(() => check(cfg, { tts: { ...fish, service: 'custom', apiKeyInput: 'replacement' } }), refused);
  assert.throws(() => check(next, { tts: { baseUrl: other, service: 'custom', provider: 'openai' } }), refused);
  assert.equal(ttsKeyFor(check(next, { tts: { voice: 'alternative' } }).tts), 'saved');
});

test('ASR respects host slots, a newly entered key and empty destinations', () => {
  const cfg = fixture();
  const target = { provider: 'openai', baseUrl: other };
  assert.equal(asrApiKey(check(cfg, { asr: target })), '');
  cfg.asr.keys = { 'openai|second.invalid': { apiKey: 'remembered' } };
  assert.throws(() => check(cfg, { asr: target }), refused);
  cfg.asr.apiKeyTargets = { 'openai|second.invalid': other };
  assert.equal(asrApiKey(check(cfg, { asr: target })), 'remembered');
  assert.equal(asrApiKey(check(cfg, { asr: { ...target, apiKey: 'new' } })), 'new');
  assert.throws(() => check(cfg, { asr: { ...target, baseUrl: other.replace('https', 'http') } }), refused);
  delete cfg.asr.keys;
  delete cfg.asr.apiKeyHost;
  assert.throws(() => check(cfg, { asr: target }), refused);
});

test('an environment ASR fallback does not follow a changed origin', () => {
  const cfg = fixture();
  process.env.ASR_API_KEY = 'fixture-env';
  try {
    assert.throws(() => check(cfg, { asr: { baseUrl: other } }), refused);
    assert.equal(asrApiKey(check(cfg, { asr: { baseUrl: other, apiKey: 'fresh' } })), 'fresh');
  } finally { delete process.env.ASR_API_KEY; }
});

test('provider-only ASR credentials cannot move between custom endpoints', () => {
  const cfg = fixture();
  cfg.asr = { provider: 'aliyun', baseUrl: first, apiKey: 'current', apiKeyProvider: 'aliyun' };
  assert.throws(() => check(cfg, { asr: { baseUrl: other } }), refused);
  assert.equal(asrApiKey(check(cfg, { asr: { baseUrl: other, apiKey: 'fresh' } })), 'fresh');
});

test('gateway checks direct and catalog keys and the active model endpoint', () => {
  const cfg = fixture();
  assert.throws(() => check(cfg, { magpie: { baseUrl: other } }), refused);
  assert.equal(check(cfg, { magpie: { baseUrl: other, apiKey: 'fresh' } }).magpie.apiKey, 'fresh');
  cfg.api.provider = 'magpie';
  assert.throws(() => check(cfg, { magpie: { baseUrl: other, apiKey: 'fresh' } }), refused);
  cfg.magpie.apiKey = '';
  cfg.providerKeys = { magpie: 'catalog' };
  assert.throws(() => check(cfg, { magpie: { baseUrl: other } }), refused);
  assert.ok(check(cfg, { magpie: { baseUrl: first + '/' } }));
  cfg.providerKeys = {};
  assert.ok(check(cfg, { magpie: { baseUrl: other } }));
});

test('image key must be entered or explicitly bound when changing destinations', () => {
  const cfg = fixture();
  cfg.imageGen = { baseUrl: first, apiKey: 'legacy' };
  assert.throws(() => check(cfg, { imageGen: { baseUrl: other } }), refused);
  cfg.imageGen.apiKeyHost = 'first.invalid';
  cfg.imageGen.keys = { 'second.invalid': 'remembered' };
  assert.throws(() => check(cfg, { imageGen: { baseUrl: other } }), refused);
  cfg.imageGen.apiKeyTargets = { 'second.invalid': other };
  const next = check(cfg, { imageGen: { baseUrl: other } });
  assert.equal(next.imageGen.apiKey, 'remembered');
  assert.equal(check(cfg, { imageGen: { baseUrl: other, apiKey: 'fresh' } }).imageGen.apiKey, 'fresh');
  assert.throws(() => check(cfg, { imageGen: { baseUrl: first.replace('https', 'http') } }), refused);
});

test('fallback model may reuse a primary credential only on its original origin', () => {
  const cfg = fixture();
  cfg.api.apiKey = 'old';
  const fallback = { model: 'fake', enabled: true, baseUrl: first.replace('https', 'http') };
  assert.throws(() => check(cfg, { api: { fallback } }), refused);
  assert.ok(check(cfg, { api: { fallback: { ...fallback, baseUrl: first + '/' } } }));
});

test('malformed nested endpoint fields cannot be coerced by outbound adapters', () => {
  const cfg = fixture();
  for (const section of ['asr', 'tts', 'imageGen', 'magpie']) {
    assert.throws(() => check(cfg, { [section]: { baseUrl: [other] } }), refused);
  }
  assert.throws(() => check(cfg, { tts: { apiKeyInput: ['value'] } }), refused);
});

test('enabling a previously disabled fallback rechecks the primary credential scope', () => {
  const cfg = fixture();
  cfg.api.fallback = { model: 'fake', enabled: false, baseUrl: first.replace('https', 'http') };
  cfg.api.apiKey = 'current';
  assert.throws(() => check(cfg, { api: { fallback: { enabled: true } } }), refused);
});

test('revealing a key does not authorize a different gateway or protocol', () => {
  const cfg = fixture();
  cfg.imageGen = { baseUrl: first, apiKey: 'picture', apiKeyHost: 'first.invalid' };
  for (const baseUrl of [other, first.replace('https', 'http')]) {
    for (const [section, field, value] of [
      ['imageGen', 'apiKey', 'picture'], ['asr', 'apiKey', 'current'],
      ['tts', 'apiKeyInput', 'current'], ['magpie', 'apiKey', 'gateway']
    ]) {
      const body = { baseUrl, [field]: value, ...(section === 'tts' ? { service: 'custom' } : {}) };
      assert.throws(() => check(cfg, { [section]: body }), refused);
      assert.ok(check(cfg, { [section]: { ...body, baseUrl: first + '/' } }));
      assert.ok(check(cfg, { [section]: { ...body, [field]: 'fresh' } }));
    }
  }
});

test('a disabled fallback cannot establish an insecure origin for an old key', () => {
  const cfg = fixture();
  cfg.api.fallback = { enabled: true, baseUrl: first, apiKey: 'old', apiKeyHost: 'first.invalid', model: 'fake' };
  for (const enabled of [true, false]) {
    const change = (baseUrl, apiKey) => check(cfg, { api: { fallback: {
      baseUrl, enabled, ...(apiKey ? { apiKey } : {})
    } } });
    const unsafe = first.replace('https', 'http');
    assert.throws(() => change(unsafe), refused);
    assert.throws(() => change(unsafe, '******'), refused);
    assert.throws(() => change(unsafe, 'old'), refused);
    assert.throws(() => change(other, 'old'), refused);
    assert.equal(change(first + '/', 'old').api.fallback.apiKeyHost, 'first.invalid');
    assert.equal(change(other, 'fresh').api.fallback.apiKeyHost, 'second.invalid');
  }
  const off = check(cfg, { api: { fallback: { enabled: false, baseUrl: other } } });
  assert.equal(off.api.fallback.apiKeyHost, 'first.invalid');
  assert.throws(() => check(off, { api: { fallback: { enabled: true, apiKey: 'old' } } }), refused);
  assert.ok(check(off, { api: { fallback: { enabled: true, baseUrl: first } } }));
});

test('credentials from an inactive slot cannot be claimed by a different slot', () => {
  const cfg = fixture();
  cfg.asr.keys = { tencent: { secretKey: 'tencent-key' }, 'openai|second.invalid': { apiKey: 'second' } };
  cfg.imageGen = { baseUrl: first, keys: { 'second.invalid': 'picture' } };
  assert.throws(() => check(cfg, { asr: { provider: 'baidu', secretKey: 'tencent-key' } }), refused);
  assert.throws(() => check(cfg, { asr: { provider: 'local', apiKey: 'current' } }), refused);
  assert.throws(() => check(cfg, { asr: { baseUrl: 'https://third.invalid/v1', apiKey: 'second' } }), refused);
  assert.throws(() => check(cfg, { tts: { service: 'custom', baseUrl: other, apiKeyInput: 'saved' } }), refused);
  assert.throws(() => check(cfg, { imageGen: { baseUrl: first, apiKey: 'picture' } }), refused);
  assert.ok(check(cfg, { asr: { provider: 'tencent', secretKey: 'tencent-key' } }));
  assert.throws(() => check(cfg, { asr: { baseUrl: other, apiKey: 'second' } }), refused);
  assert.throws(() => check(cfg, { imageGen: { baseUrl: other, apiKey: 'picture' } }), refused);
  cfg.asr.apiKeyTargets = { 'openai|second.invalid': other };
  cfg.imageGen.apiKeyTargets = { 'second.invalid': other };
  assert.ok(check(cfg, { asr: { baseUrl: other, apiKey: 'second' } }));
  assert.ok(check(cfg, { imageGen: { baseUrl: other, apiKey: 'picture' } }));
});

test('inherited fallback tracks the primary origin even without a fallback patch', () => {
  const cfg = fixture();
  const api = { baseUrl: first.replace('https', 'http') };
  for (const enabled of [true, false]) {
    cfg.api.fallback = { enabled, baseUrl: '', apiKey: 'old', apiKeyHost: 'first.invalid', model: 'fake' };
    assert.throws(() => check(cfg, { api }), refused);
    assert.ok(check(cfg, { api: { baseUrl: first + '/' } }));
  }
  delete cfg.api.fallback;
  assert.ok(check(cfg, { api: { model: 'alternative' } }));
  assert.ok(check(cfg, { api }));
});
