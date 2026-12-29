import { settingsPage, settingsDom } from './helpers/settings-behavior.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const {
  MAGPIE_DEFAULT_BASE_URL,
  MAGPIE_PROVIDER_ID,
  clearMagpieCache,
  fetchLiveMagpieProvider,
  normalizeMagpieBaseUrl,
  normalizeMagpieConfig
} = await import('../src/core/magpie-provider.js');
const { resolveApiKey } = await import('../src/llm/llm.js');
const { modelServiceOfBaseUrl, thinkingPatchFor } = await import('../src/core/provider-presets.js');

test('normalizeMagpieBaseUrl 规范化网关路径并兜底非法输入', () => {
  assert.equal(normalizeMagpieBaseUrl(''), MAGPIE_DEFAULT_BASE_URL);
  assert.equal(normalizeMagpieBaseUrl('http://127.0.0.1:3425/'), 'http://127.0.0.1:3425/v1');
  assert.equal(normalizeMagpieBaseUrl('http://127.0.0.1:3425/v1/messages'), 'http://127.0.0.1:3425/v1');
  assert.equal(normalizeMagpieBaseUrl('http://127.0.0.1:3425/v1/chat/completions'), 'http://127.0.0.1:3425/v1');
  assert.equal(normalizeMagpieBaseUrl('not-a-url'), MAGPIE_DEFAULT_BASE_URL);
  assert.deepEqual(normalizeMagpieConfig({ enabled: true, apiKey: '******' }), {
    enabled: true,
    baseUrl: MAGPIE_DEFAULT_BASE_URL,
    apiKey: '',
    quotaAlertEnabled: true
  });
  assert.equal(normalizeMagpieConfig({}).quotaAlertEnabled, true);
  assert.equal(normalizeMagpieConfig({ enabled: true, quotaAlertEnabled: false }).quotaAlertEnabled, false);
});

test('fetchLiveMagpieProvider 开启时动态解析模型列表，支持缓存/强刷、关闭静默与故障降级', async () => {
  clearMagpieCache();
  let calls = 0;
  const mockFetch = async (url) => {
    calls += 1;
    assert.equal(url, 'http://127.0.0.1:3425/v1/models');
    return {
      ok: true,
      json: async () => ({
        data: [
          { id: 'agy-cli/gemini-4-hydrogen', magpie_label: 'Gemini 4 Hydrogen · Antigravity', reasoning_levels: ['low', 'medium', 'high', 'xhigh'] },
          { id: 'agy-cli/claude-sonnet-5-5', display_name: 'Claude Sonnet 5.5', reasoning_levels: ['low', 'high'] }
        ]
      })
    };
  };

  const off = await fetchLiveMagpieProvider({ magpie: { enabled: false } }, { fetchImpl: mockFetch });
  assert.equal(off.enabled, false);
  assert.equal(off.provider, null);
  assert.equal(calls, 0);

  const cfgOn = { magpie: { enabled: true, baseUrl: 'http://127.0.0.1:3425/v1' } };
  const first = await fetchLiveMagpieProvider(cfgOn, { fetchImpl: mockFetch });
  assert.equal(calls, 1);
  assert.equal(first.status.ok, true);
  assert.equal(first.status.count, 2);
  assert.equal(first.provider.id, MAGPIE_PROVIDER_ID);
  assert.equal(first.provider.managedByMagpie, true);
  assert.deepEqual(first.provider.models, ['agy-cli/gemini-4-hydrogen', 'agy-cli/claude-sonnet-5-5']);
  assert.equal(first.provider.modelNames['agy-cli/gemini-4-hydrogen'], 'Gemini 4 Hydrogen · Antigravity');

  await fetchLiveMagpieProvider(cfgOn, { fetchImpl: mockFetch });
  assert.equal(calls, 1, 'TTL 内应命中短缓存');

  await fetchLiveMagpieProvider(cfgOn, { force: true, fetchImpl: mockFetch });
  assert.equal(calls, 2, 'force=true 应跳过缓存实时拉取');

  clearMagpieCache();
  const down = await fetchLiveMagpieProvider(
    { magpie: { enabled: true, baseUrl: 'http://127.0.0.1:3425/v1' }, api: { provider: 'magpie', model: 'agy-cli/gemini-4-hydrogen' } },
    { force: true, fetchImpl: async () => { throw new Error('ECONNREFUSED'); } }
  );
  assert.equal(down.status.ok, false);
  assert.match(down.status.error, /ECONNREFUSED/);
  assert.deepEqual(down.provider.models, ['agy-cli/gemini-4-hydrogen']);
});

test('resolveApiKey 与 Magpie 思考档位映射正确工作', () => {
  assert.equal(resolveApiKey({ api: { provider: 'magpie' } }), 'magpie-local');
  assert.equal(resolveApiKey({ api: { provider: 'magpie' }, magpie: { apiKey: 'custom-k' } }), 'custom-k');
  const svc = modelServiceOfBaseUrl('http://127.0.0.1:3425/v1');
  assert.equal(svc?.id, 'magpie');
  assert.deepEqual(thinkingPatchFor('magpie', 'high')?.patch, { reasoning_effort: 'high' });
  assert.deepEqual(thinkingPatchFor('magpie', 'max')?.patch, { reasoning_effort: 'xhigh' });
  assert.deepEqual(thinkingPatchFor('magpie', 'off')?.patch, { reasoning_effort: 'none' });
});

test('Magpie 额度提醒控制台开关在渲染与保存页均有映射', settingsDom, t => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const uiMagpie = fs.readFileSync(path.join(root, 'ui/pages/settings-magpie.js'), 'utf8');
  assert.ok(uiMagpie.includes('id="cfg-magpie-quota-alert"'));
  const { field, patch } = settingsPage(t, 'api');
  for (const enabled of [true, false]) {
    field('cfg-magpie-quota-alert').checked = enabled;
    assert.equal(patch().magpie.quotaAlertEnabled, enabled);
  }
});
