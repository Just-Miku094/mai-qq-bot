/* global window */
import { test, expect } from '@playwright/test';
import { login, switchTo } from './helpers.mjs';

const marker = 'draft-private-canary';
const revision = 'load-private-canary';
const reviewed = 'checked-private-canary';
const endpoints = ['/api/config', '/api/config/commit', '/api/config/preview', '/api/providers/set-key'];

async function open(page, width = 1280) {
  await page.setViewportSize({ width, height: 820 });
  await login(page);
  const requests = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (request.method() === 'POST' && endpoints.includes(path)) requests.push(path);
  });
  await page.goto('/');
  await switchTo(page, 'settings');
  await expect(page.locator('#save-cfg-btn')).toHaveText('检查变更');
  return requests;
}

async function inspect(page) {
  const dialog = page.locator('#cfg-review');
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('尚未写入');
  await expect(dialog).not.toContainText('canary');
  await expect(page.locator('#cfg-review-cancel')).toBeFocused();
  expect(await dialog.evaluate(node => {
    const r = node.getBoundingClientRect();
    return node.scrollWidth <= node.clientWidth + 1 && r.left >= 0 && r.right <= window.innerWidth + 1;
  })).toBe(true);
  expect(await page.evaluate(() => [window.localStorage, window.sessionStorage]
    .some(storage => JSON.stringify(storage).includes('canary')))).toBe(false);
}

for (const width of [320, 390, 1280]) {
  test('review catalog credential, cancel and confirm once at ' + width, async ({ page }) => {
    let committed = false;
    const drafts = [];
    await page.route('**/api/providers', route => route.fulfill({ json: { providers: [{ id: 'fixture', baseURL: 'https://model.invalid/v1', models: [], hasKey: true }] } }));
    await page.route('**/api/config', async route => {
      expect(route.request().method()).toBe('GET');
      const data = await (await page.request.get('/api/config')).json();
      data.api.provider = 'fixture';
      data.api.baseUrl = 'https://model.invalid/v1';
      data.api.temperature = committed ? 0.4 : 0.6;
      await route.fulfill({ headers: { 'x-config-protection': 'scoped-v1', 'x-config-revision': committed ? 'next' : revision }, json: data });
    });
    await page.route('**/api/config/preview', async route => {
      drafts.push(route.request().postDataJSON());
      await route.fulfill({ json: { ok: true, revision: reviewed,
        changedSections: ['api', marker], impacts: ['credentials', marker], warnings: [marker], error: marker } });
    });
    await page.route('**/api/config/commit', async route => {
      expect(route.request().postDataJSON()).toEqual({ ...drafts.at(-1), revision: reviewed });
      committed = true;
      await route.fulfill({ json: { ok: true, committed: true } });
    });
    const requests = await open(page, width);
    const save = page.locator('#save-cfg-btn');
    await page.fill('#cfg-temperature', '0.4');
    await page.fill('#cfg-apikey', marker);
    await save.click();
    await inspect(page);
    expect(requests).toEqual(['/api/config/preview']);
    expect(drafts[0].revision).toBe(revision);
    expect(drafts[0].keyIntent).toEqual({ providerId: 'fixture', key: marker });
    expect(drafts[0].patch.api.temperature).toBe(0.4);
    expect(JSON.stringify(drafts[0].patch)).not.toContain(marker);
    await page.keyboard.press('Escape');
    await expect(page.locator('#cfg-review')).toHaveCount(0);
    await expect(page.locator('#cfg-apikey')).toHaveValue(marker);
    await expect(page.locator('#cfg-save-result')).toContainText('已保留');
    await save.click();
    await page.locator('#cfg-review-confirm').evaluate(node => { node.click(); node.click(); });
    await expect(page.locator('#cfg-save-result')).toHaveText('已保存 ✓');
    await expect(page.locator('#cfg-apikey')).not.toHaveValue(marker);
    await expect(page.locator('#cfg-temperature')).toHaveValue('0.4');
    expect(requests).toEqual(['/api/config/preview', '/api/config/preview', '/api/config/commit']);
  });

  test('review voice and daily changes with real revisions at ' + width, async ({ page }) => {
    const requests = await open(page, width);
    const save = page.locator('#save-cfg-btn');
    const status = page.locator('#cfg-save-result');
    for (const [section, input, check] of [
      ['asr', '#cfg-tts-speed', '语音回复'], ['moments', '#cfg-moments-source', '每日动态']
    ]) {
      await page.click('#settings-sidebar [data-section="' + section + '"]');
      const node = page.locator(input);
      const previous = await node.inputValue();
      const value = section === 'asr' ? (previous === '1.05' ? '1.1' : '1.05')
        : (previous === 'mixed' ? 'self' : 'mixed');
      if (section === 'asr') await node.fill(value);
      else await node.selectOption(value);
      await save.click();
      await inspect(page);
      await expect(page.locator('#cfg-review')).toContainText(check);
      await page.click('#cfg-review-cancel');
      await expect(node).toHaveValue(value);
      await save.click();
      await page.click('#cfg-review-confirm');
      await expect(status).toHaveText('已保存 ✓');
      await expect(node).toHaveValue(value);
    }
    expect(requests).toEqual(Array(2).fill(['/api/config/preview', '/api/config/preview', '/api/config/commit']).flat());
  });
}

test('a later save invalidates both a checked draft and its original form', async ({ page }) => {
  const requests = await open(page, 320);
  await page.fill('#cfg-temperature', '0.7');
  await page.click('#save-cfg-btn');
  await inspect(page);
  // Another authenticated client persists the same effective config. Even an
  // unchanged disk payload must not revive a token from the earlier generation.
  const other = await page.request.post('/api/config', { data: {} });
  expect(other.ok()).toBe(true);
  const read = await page.request.get('/api/config');
  expect(read.headers()['x-config-revision']).toBeTruthy();
  const conflict = page.waitForResponse(r => r.url().endsWith('/config/commit'));
  await page.click('#cfg-review-confirm');
  expect((await conflict).status()).toBe(409);
  const status = page.locator('#cfg-save-result');
  await expect(status).toContainText('草稿已保留');
  await expect(page.locator('#cfg-temperature')).toHaveValue('0.7');
  await expect(page.locator('#cfg-dirty-note')).toContainText('未保存');
  const stale = page.waitForResponse(r => r.url().endsWith('/config/preview'));
  await page.click('#save-cfg-btn');
  expect((await stale).status()).toBe(409);
  await expect(status).toContainText('草稿已保留');
  await expect(page.locator('#cfg-review')).toHaveCount(0);
  await page.click('#reload-cfg-btn');
  await expect(page.locator('#reload-cfg-btn')).toContainText('再点');
  await expect(page.locator('#cfg-temperature')).toHaveValue('0.7');
  expect(requests).toEqual(['/api/config/preview', '/api/config/commit', '/api/config/preview']);
});

test('late preview, direct draft edits and empty plans cannot submit', async ({ page }) => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  let calls = 0;
  await page.route('**/api/config/preview', async route => {
    calls++;
    if (calls === 1) { started(); await pending; }
    await route.fulfill({ json: {
      ok: true, revision: reviewed, changedSections: calls === 3 ? [] : ['api'], impacts: ['model']
    } }).catch(() => {});
  });
  const requests = await open(page, 390);
  const field = page.locator('#cfg-temperature');
  const status = page.locator('#cfg-save-result');
  await field.fill('0.3');
  // Keep the pointer down across the 120 ms keyboard dismissal.
  await page.click('#save-cfg-btn', { delay: 250 });
  await expect.poll(() => calls).toBe(1);
  await ready;
  await field.fill('0.4');
  release();
  await expect(status).toContainText('重新检查');
  await expect(page.locator('#cfg-review')).toHaveCount(0);
  await page.click('#save-cfg-btn');
  await inspect(page);
  await field.evaluate(el => { el.value = '0.5'; });
  await page.click('#cfg-review-confirm');
  await expect(status).toContainText('重新检查');
  await expect(field).toHaveValue('0.5');
  await page.click('#save-cfg-btn');
  await expect(page.locator('#cfg-review-heading')).toHaveText('没有变更');
  await expect(page.locator('#cfg-review-confirm')).toBeHidden();
  await page.click('#cfg-review-cancel');
  expect(requests).toEqual(Array(3).fill('/api/config/preview'));
});

test('untrusted error text and lost commit responses stay out of the UI', async ({ page }) => {
  let calls = 0;
  await page.route('**/api/config/preview', async route => {
    if (!calls++) return route.fulfill({ status: 400,
      json: { ok: false, committed: false, error: marker, code: marker, control: marker } });
    await route.fulfill({ json: { ok: true, revision: reviewed, changedSections: ['api'], impacts: ['model'] } });
  });
  await page.route('**/api/config/commit', route => route.abort('failed'));
  const requests = await open(page);
  const status = page.locator('#cfg-save-result');
  await page.fill('#cfg-temperature', '0.6');
  await page.click('#save-cfg-btn');
  await expect(status).toContainText('配置不符合要求');
  await expect(page.locator('body')).not.toContainText(marker);
  await page.click('#save-cfg-btn');
  await inspect(page);
  const readback = page.waitForResponse(r => r.url().endsWith('/api/config') && r.request().method() === 'GET');
  await page.click('#cfg-review-confirm');
  expect((await readback).ok()).toBe(true);
  await expect(status).toContainText('未自动重试');
  await page.click('#save-cfg-btn');
  await expect(status).toContainText('草稿已保留');
  await expect(page.locator('#cfg-temperature')).toHaveValue('0.6');
  expect(requests).toEqual(['/api/config/preview', '/api/config/preview', '/api/config/commit']);
});

test('delayed presets preserve typed drafts but switching providers resets credentials', async ({ page }) => {
  const requests = await open(page, 390);
  const gate = Promise.withResolvers();
  const services = [
    { id: 'custom', provider: 'openai', label: 'Custom', creds: ['key'] },
    { id: 'next', provider: 'openai', label: 'Next', creds: ['key'], baseUrl: 'https://next.invalid/v1' }
  ];
  let calls = 0;
  for (const name of ['tts', 'imagegen']) {
    await page.route('**/api/' + name + '/presets', async route => {
      calls++;
      await gate.promise;
      await route.fulfill({ json: { services } });
    });
  }
  await page.click('#settings-sidebar [data-section="asr"]');
  await expect.poll(() => calls).toBe(2);
  const kinds = ['tts', 'img'];
  try {
    for (const name of kinds) await page.locator('#cfg-' + name + '-key').fill(marker + name);
  } finally {
    gate.resolve();
  }
  for (const name of kinds) {
    const key = page.locator('#cfg-' + name + '-key');
    const service = page.locator('#cfg-' + name + '-service');
    await expect(service.locator('option')).toHaveCount(2);
    await expect(key).toHaveValue(marker + name);
    await service.selectOption('next');
    await expect(key).toHaveValue('');
  }
  expect(requests).toEqual([]);
});

test('unresolved voice presets cannot reassign typed keys to a fallback provider', async ({ page }) => {
  const requests = await open(page, 320);
  const gate = Promise.withResolvers();
  await page.route('**/api/tts/presets', async route => {
    await gate.promise;
    await route.fulfill({ status: 503, json: { error: marker } });
  });
  await page.click('#settings-sidebar [data-section="asr"]');
  const key = page.locator('#cfg-tts-key');
  const service = page.locator('#cfg-tts-service');
  const save = page.locator('#save-cfg-btn');
  const status = page.locator('#cfg-save-result');
  try {
    await key.fill(marker);
    await save.click();
    await expect(status).toContainText('语音服务预设加载中');
  } finally {
    gate.resolve();
  }
  await expect(service).toHaveAttribute('data-preset-status', 'failed');
  await save.click();
  await expect(status).toContainText('语音服务预设加载失败');
  await expect(status).not.toContainText(marker);
  await expect(key).toHaveValue(marker);
  await expect(service).toHaveValue('');
  expect(requests).toEqual([]);
});

test('a late keyless image preset cannot silently submit a typed credential', async ({ page }) => {
  const requests = await open(page, 390);
  const gate = Promise.withResolvers();
  await page.route('**/api/imagegen/presets', async route => {
    await gate.promise;
    await route.fulfill({ json: { services: [{ id: 'custom', label: 'Public', creds: [] }] } });
  });
  await page.click('#settings-sidebar [data-section="asr"]');
  const key = page.locator('#cfg-img-key');
  const save = page.locator('#save-cfg-btn');
  const status = page.locator('#cfg-save-result');
  try {
    await key.fill(marker);
    await expect(page.locator('#cfg-tts-service')).not.toHaveAttribute('data-preset-status', 'loading');
    await save.click();
    await expect(status).toContainText('图片服务预设加载中');
  } finally {
    gate.resolve();
  }
  await expect(page.locator('#cfg-img-service')).toHaveAttribute('data-preset-status', 'no-key');
  await save.click();
  await expect(status).toContainText('当前图片服务不需要密钥');
  await expect(key).toHaveValue(marker);
  await key.clear();
  expect(requests).toEqual([]);
});

test('revealed keys never become a new grant and a late reveal cannot erase typing', async ({ page }) => {
  const requests = await open(page, 390);
  const drafts = [];
  await page.route('**/api/config/preview', async route => {
    drafts.push(route.request().postDataJSON());
    await route.fulfill({ json: { ok:true, revision:reviewed, changedSections:['api'], impacts:['model'] } });
  });
  const gate = Promise.withResolvers();
  let reads = 0;
  await page.route('**/api/fallback-key', async route => {
    if (++reads === 2) await gate.promise;
    await route.fulfill({ json:{ apiKey:marker } });
  });
  const toggle = page.locator('#cfg-fallback-apikey-toggle');
  const field = page.locator('#cfg-fallback-apikey');
  await toggle.click();
  await expect(field).toHaveValue(marker);
  await page.locator('#cfg-temperature').fill('0.49');
  await page.locator('#save-cfg-btn').click();
  await inspect(page);
  expect(JSON.stringify(drafts)).not.toContain(marker);
  expect(drafts[0].patch.api.fallback).not.toHaveProperty('apiKey');
  await page.click('#cfg-review-cancel');
  const address = page.locator('#cfg-fallback-baseurl');
  const initial = await address.inputValue();
  await address.fill('https://other.invalid/v1');
  await expect(field).toHaveValue('');
  await expect(field).toHaveAttribute('type','password');
  await toggle.click();
  expect(reads).toBe(1);
  await address.fill(initial);
  const returned = page.waitForResponse('**/api/fallback-key');
  try {
    await toggle.click();
    await expect.poll(() => reads).toBe(2);
    await field.fill('new-input');
  } finally {
    gate.resolve();
  }
  await (await returned).finished();
  await expect(field).toHaveValue('new-input');
  await address.fill('https://other.invalid/v1');
  await expect(field).toHaveValue('');
  await field.fill('new-input');
  await page.locator('#save-cfg-btn').click();
  await inspect(page);
  await expect(field).toHaveValue('new-input');
  expect(drafts[1].patch.api.fallback.apiKey).toBe('new-input');
  expect(requests).toEqual(['/api/config/preview','/api/config/preview']);
});
