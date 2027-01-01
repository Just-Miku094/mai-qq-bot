/* global document, window, EventTarget */
import { test, expect } from '@playwright/test';
import { login, switchTo } from './helpers.mjs';

const catalog = '/api/search-providers';
const customProbe = catalog + '/test';
const chainProbe = '/api/web-search/test';
const marker = 'search-fixture-' + 'canary';
const endpoint = 'https://second.invalid/Search';
const first = { id: 'first', name: '原服务', type: 'openai', baseUrl: 'https://first.invalid/q', hasApiKey: true };
const second = { id: 'second', name: '新服务', type: 'openai', baseUrl: endpoint, model: '', hasApiKey: true };
const selector = page => page.locator('#cfg-searchprovider');
const hint = page => page.locator('#add-search-provider-hint');
const action = page => page.locator('#search-provider-action-hint');
const add = page => page.locator('#add-search-provider-btn');
const key = page => page.locator('#new-sp-apikey');
const bar = page => page.locator('#settings-form > .save-bar');

async function openSearch(page, baseURL, width, { legacy = false, holdRead = false } = {}) {
  const { origin, hostname } = new URL(baseURL);
  expect(['127.0.0.1', 'localhost', '[::1]']).toContain(hostname);
  await page.setViewportSize({ width, height: 900 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await login(page);
  const config = await (await page.request.get('/api/config')).json();
  config.ui = { ...config.ui, refreshMs: 60000 };
  config.webSearch = { ...config.webSearch, provider: 'custom:first', providers: [first] };
  const ws = config.webSearch;
  const counters = { errors: 0, leaks: 0, unexpected: 0, invalid: 0 };
  const calls = [];
  const gate = Promise.withResolvers();
  let generation = 0;
  let reads = 0;
  const revision = () => 'synthetic-search-' + generation;
  const headers = () => ({
    'X-Config-Device': legacy ? 'keys blocklist' : 'keys search blocklist',
    'X-Config-Protection': 'scoped-v1', 'X-Config-Revision': revision()
  });
  const records = {
    '/api/status': { onebot: { connected: false }, usage: { runs: 0, totalTokens: 0 }, orchestrator: { mode: 'observe' } },
    '/api/providers': { providers: [] }, '/api/onebot/groups': { groups: [] },
    '/api/persona-templates': { templates: [] }, '/api/integrations/status': { services: [] },
    '/api/tts/presets': { services: [] }, '/api/imagegen/presets': { services: [] },
    '/api/plugins/pending-count': { count: 0 }, '/api/plugins/pending': { pending: [] },
    '/api/chats': { chats: [] }, '/api/sessions': { sessions: [] },
    '/api/group-policy': { rows: [] }, '/api/model-prices': { prices: [], current: null },
    '/api/vision/results': { scanning: false, results: {} }, '/api/humanize/state': { enabled: false },
    '/api/incidents': { incidents: [], status: { active: false } }, '/api/auto-update/status': { enabled: false }
  };
  page.on('pageerror', () => counters.errors++);
  page.on('console', event => { if (event.text().includes(marker)) counters.leaks++; });
  await page.addInitScript(() => { window.EventSource = class extends EventTarget { close() {} }; });
  // 只有静态资源能透传给本机夹具。所有页面 API 都在这里终止，探测不会连接任何上游。
  await page.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    const method = req.method();
    if (JSON.stringify([req.url(), req.headers()]).includes(marker)) counters.leaks++;
    if (url.origin !== origin) {
      counters.unexpected++;
      return route.abort();
    }
    if (method === 'GET') {
      if (!path.startsWith('/api/')) return route.continue();
      if (path === '/api/config') {
        if (generation > 0) {
          reads++;
          if (holdRead) await gate.promise;
        }
        return route.fulfill({ json: config, headers: headers() });
      }
      return route.fulfill({ json: records[path] || {} });
    }
    const adding = method === 'POST' && path === catalog;
    const removing = method === 'DELETE' && path === catalog;
    const probing = method === 'POST' && [customProbe, chainProbe].includes(path);
    if (!adding && (req.postData() || '').includes(marker)) counters.leaks++;
    if (url.search || !(adding || removing || probing)) {
      counters.unexpected++;
      return route.fulfill({ status: 405, json: {} });
    }
    calls.push(method + ' ' + path);
    const body = req.postDataJSON();
    const valid = req.headers()['x-config-device-client'] === 'mounted-v1'
      && req.headers()['x-config-revision'] === revision();
    if (legacy || !valid) {
      counters.invalid++;
      return route.fulfill({ status: 409, json: { code: 'CONFIG_STALE' } });
    }
    if (probing) {
      if (body.providerId !== ws.provider || (path === chainProbe && body.query !== '测试词')) counters.invalid++;
      const json = path === customProbe ? { ok: true, result: { ok: true, count: 1, latencyMs: 2 } }
        : { ok: true, sources: ['本地假源'], count: 0, results: [] };
      return route.fulfill({ json });
    }
    if (adding) {
      if (body.select !== true || body.name !== second.name || body.type !== second.type
        || body.baseUrl !== endpoint || body.apiKey !== marker || generation !== 0) counters.invalid++;
      ws.provider = 'custom:second';
      ws.providers = [first, second];
    } else {
      if (body.id !== second.id || ws.provider !== 'custom:second') counters.invalid++;
      ws.providers = [first];
      ws.provider = 'bing';
    }
    generation++;
    const receipt = adding ? { provider: second } : { deletedId: second.id };
    return route.fulfill({ headers: headers(), json: { ok: true, selected: ws.provider, ...receipt } });
  });
  await page.goto('/');
  await switchTo(page, 'settings');
  await page.locator('#settings-sidebar [data-section="search"]').click();
  await expect(page.locator('#settings-form')).toHaveAttribute('data-section', 'search');
  await expect(selector(page)).toHaveValue('custom:first');
  return { calls, counters, reads: () => reads, gate };
}

async function fillNew(page) {
  await page.locator('#new-sp-name').fill(second.name);
  await page.locator('#new-sp-baseurl').fill(endpoint);
  await key(page).fill(marker);
}

async function check(page, probe, calls, reads) {
  expect(probe.calls).toEqual(calls);
  expect(probe.reads()).toBe(reads);
  expect(probe.counters).toEqual({ errors: 0, leaks: 0, unexpected: 0, invalid: 0 });
  expect(await page.evaluate(value => [document.body.innerHTML, window.localStorage, window.sessionStorage]
    .some(item => JSON.stringify(item).includes(value)), marker)).toBe(false);
}

test('搜索服务 320 改地址须重新输入密钥，单次添加并选中，双路测试和确认删除', async ({ page, baseURL }) => {
  const probe = await openSearch(page, baseURL, 320);
  await fillNew(page);
  const address = page.locator('#new-sp-baseurl');
  await address.fill('https://wrong.invalid/Search');
  await add(page).click();
  await expect(hint(page)).toContainText('重新输入');
  await address.fill(endpoint);
  await add(page).click();
  await expect(hint(page)).toContainText('重新输入');
  expect(probe.calls).toHaveLength(0);
  await key(page).clear();
  await key(page).fill(marker);
  await add(page).click();
  await expect(page.locator('#cfg-save-result')).toContainText('已添加并选中');
  await expect(selector(page)).toHaveValue('custom:second');
  await expect(bar(page)).toHaveAttribute('data-dirty', '0');
  expect((await key(page).inputValue()).length).toBe(0);
  await page.locator('#test-search-provider-btn').click();
  await expect(action(page)).toContainText('可用');
  await page.locator('#cfg-search-test-query').fill('测试词');
  await page.locator('#cfg-search-test-btn').click();
  await expect(page.locator('#cfg-search-test-result')).toContainText('本地假源');
  await page.locator('#del-search-provider-btn').click();
  await expect(page.getByText(/确定删除搜索服务「新服务」/)).toBeVisible();
  await page.locator('[data-confirm-cancel]').click();
  await expect(page.locator('[data-confirm-accept]')).toHaveCount(0);
  expect(probe.calls).toHaveLength(3);
  await page.locator('#del-search-provider-btn').click();
  await page.locator('[data-confirm-accept]').click();
  await expect(page.locator('#cfg-save-result')).toContainText('已删除');
  await expect(selector(page)).toHaveValue('bing');
  await expect(selector(page).locator('option[value="custom:first"]')).toHaveCount(1);
  await expect(selector(page).locator('option[value="custom:second"]')).toHaveCount(0);
  await check(page, probe, ['POST ' + catalog, 'POST ' + customProbe, 'POST ' + chainProbe, 'DELETE ' + catalog], 2);
});

test('搜索服务 390 添加读回期间重复点击只写一次，迟到结果保留新输入', async ({ page, baseURL }) => {
  const probe = await openSearch(page, baseURL, 390, { holdRead: true });
  await fillNew(page);
  let readback;
  try {
    await add(page).click();
    await expect.poll(probe.reads).toBe(1);
    await add(page).click();
    await page.locator('#new-sp-name').fill('新的草稿');
    await expect(hint(page)).toContainText('草稿已变化');
    readback = page.waitForResponse(res => new URL(res.url()).pathname === '/api/config'
      && res.request().method() === 'GET');
  } finally {
    probe.gate.resolve();
  }
  await (await readback).finished();
  await page.evaluate(() => new Promise(resolve => window.requestAnimationFrame(() => resolve())));
  await expect(page.locator('#new-sp-name')).toHaveValue('新的草稿');
  await expect(bar(page)).toHaveAttribute('data-dirty', '1');
  await expect(selector(page)).toHaveValue('custom:first');
  await expect(page.locator('#cfg-save-result')).not.toContainText('已添加');
  expect((await key(page).inputValue()) === marker).toBe(true);
  await check(page, probe, ['POST ' + catalog], 1);
});

test('搜索服务 1280 旧服务端缺少搜索保护能力时添加、删除和两条探测均不发请求', async ({ page, baseURL }) => {
  const probe = await openSearch(page, baseURL, 1280, { legacy: true });
  await page.locator('#test-search-provider-btn').click();
  await expect(action(page)).toContainText('刷新');
  await page.locator('#cfg-search-test-query').fill('测试词');
  await page.locator('#cfg-search-test-btn').click();
  await expect(page.locator('#cfg-search-test-result')).toContainText('刷新');
  await page.locator('#del-search-provider-btn').click();
  await expect(page.locator('[data-confirm-accept]')).toHaveCount(0);
  await fillNew(page);
  await add(page).click();
  await expect(hint(page)).toContainText('刷新');
  await expect(bar(page)).toHaveAttribute('data-dirty', '1');
  expect((await key(page).inputValue()) === marker).toBe(true);
  await check(page, probe, [], 0);
});
