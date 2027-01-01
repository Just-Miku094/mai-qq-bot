/* global window, document, EventTarget */
import { randomUUID } from 'node:crypto';
import { test, expect } from '@playwright/test';
import { switchTo } from './helpers.mjs';

test.use({ trace: 'off', video: 'off', screenshot: 'off', serviceWorkers: 'block' });

const wsUrl = 'wss://onebot.invalid/events';
const bar = '#settings-form > .save-bar';
const matches = (input, value) => expect.poll(async () => (await input.inputValue()) === value).toBe(true);

async function prepare(page, baseURL, width, section, capable = true) {
  const origin = new URL(baseURL).origin;
  expect(['127.0.0.1', 'localhost', '[::1]']).toContain(new URL(origin).hostname);
  await page.setViewportSize({ width, height: 900 });
  const secret = randomUUID(), typed = randomUUID();
  const initial = randomUUID(), receipt = randomUUID(), readback = randomUUID();
  const headers = revision => ({
    'X-Config-Protection': 'scoped-v1', 'X-Config-Revision': revision,
    ...(capable ? { 'X-Config-Device': 'keys search blocklist' } : {})
  });
  const safe = {
    ui: { theme: 'light', refreshMs: 60000 }, runtime: { container: true },
    api: { provider: 'fixture', model: 'fixture', costGuideDismissed: true },
    allow: { groups: ['1'], private: [] },
    webSearch: { enabled: true, provider: 'deepseek', maxResults: 6, providers: [],
      deepseek: { baseUrl: 'https://search.invalid/v1', hasApiKey: true } },
    onebot: { wsUrl, httpUrl: 'https://onebot.invalid/send', hasAccessToken: true, hasHttpAccessToken: false }
  };
  const records = {
    '/api/providers': { providers: [] }, '/api/model-prices': { prices: [], current: null },
    '/api/persona-templates': { templates: [] }, '/api/vision/results': { results: {}, scanning: false },
    '/api/status': { onebot: { connected: false }, usage: { runs: 0 }, orchestrator: { mode: 'observe' } },
    '/api/chats': { chats: [] }, '/api/sessions': { sessions: [] }, '/api/incidents': { incidents: [] },
    '/api/onebot/groups': { groups: [] }, '/api/group-policy': { rows: [] },
    '/api/plugins/pending-count': { count: 0 }, '/api/integrations/status': { services: [] }
  };
  const counts = { keys: 0, posts: 0, readbacks: 0, unexpected: 0, leaks: 0, errors: 0 };
  function inspect(text) {
    if (text.includes(secret) || text.includes(typed)) counts.leaks++;
  }
  page.on('pageerror', () => { counts.errors++; });
  page.on('console', message => inspect(message.text()));
  await page.addInitScript(() => { window.EventSource = class extends EventTarget { close() {} }; });
  // Only static assets may reach the loopback server. No login, config or upstream traffic.
  await page.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    inspect(JSON.stringify([req.url(), req.headers(), req.postData()]));
    const reject = () => { counts.unexpected++; return route.abort(); };
    if (url.origin !== origin) return reject();
    const revision = req.headers()['x-config-revision'];
    if (req.method() === 'GET') {
      if (path === '/api/config') {
        if (counts.posts) counts.readbacks++;
        return route.fulfill({ json: safe, headers: headers(counts.posts ? readback : initial) });
      }
      if (path === '/api/search-key' || path === '/api/onebot-key') {
        counts.keys++;
        const search = section === 'search';
        const target = search ? '/api/search-key?field=deepseek' : '/api/onebot-key?field=ws';
        const valid = counts.posts ? [receipt, readback].includes(revision) : revision === initial;
        if (!capable || !valid || path + url.search !== target) return reject();
        return route.fulfill({ json: search ? { apiKey: secret } : { token: secret } });
      }
      if (path.startsWith('/api/')) return route.fulfill({ json: records[path] || {} });
      if (/^\/(?:[\w./-]+\.(?:js|css|svg|png|ico|woff2?))?$/.test(path)) return route.continue();
      return reject();
    }
    counts.posts++;
    if (!capable || section !== 'search' || req.method() !== 'POST' || path !== '/api/config'
      || url.search || revision !== initial || req.headers()['x-config-device-client'] !== 'mounted-v1') return reject();
    const data = req.postDataJSON().webSearch;
    if (data?.provider !== 'deepseek' || data.maxResults !== 7 || !data.deepseek
      || Object.hasOwn(data.deepseek, 'apiKey') || Object.hasOwn(data, 'providers')) return reject();
    safe.webSearch = { ...safe.webSearch, ...data };
    return route.fulfill({ json: { ok: true, config: safe }, headers: headers(receipt) });
  });
  await page.goto('/');
  await switchTo(page, 'settings');
  await page.locator('#settings-sidebar .settings-menu-item[data-section="' + section + '"]').click();
  await expect(page.locator('#settings-form')).toHaveAttribute('data-section', section);
  const id = section === 'search' ? '#cfg-ds-searchkey' : '#cfg-obtoken';
  const input = page.locator(id), toggle = page.locator(id + '-toggle');
  async function reveal() {
    await toggle.click();
    await matches(input, secret);
    await expect(input).toHaveAttribute('type', 'text');
  }
  async function check(keys, posts) {
    expect(counts).toEqual({ keys, posts, readbacks: posts, unexpected: 0, leaks: 0, errors: 0 });
    expect(await page.evaluate(values => {
      const view = JSON.stringify([document.body.innerHTML, window.localStorage, window.sessionStorage]);
      return values.some(value => view.includes(value));
    }, [secret, typed])).toBe(false);
  }
  return { input, toggle, reveal, check, typed };
}

test('搜索密钥隐藏恢复掩码，显示期间保存只提交其他改动 320', async ({ page, baseURL }) => {
  const f = await prepare(page, baseURL, 320, 'search');
  await f.reveal();
  await f.toggle.click();
  await matches(f.input, '******');
  await f.reveal();
  await page.locator('#cfg-search-maxresults').fill('7');
  await page.locator('#save-cfg-btn').click();
  await expect(page.locator('#cfg-save-result')).toContainText('已保存');
  await expect(page.locator(bar)).toHaveAttribute('data-dirty', '0');
  await matches(f.input, '******');
  await expect(f.input).toHaveAttribute('type', 'password');
  await f.reveal();
  await f.toggle.click();
  await f.check(3, 1);
});

test('OneBot 继承令牌随 HTTP 换址收起，WS 改回和放弃均不带走草稿 390', async ({ page, baseURL }) => {
  const f = await prepare(page, baseURL, 390, 'onebot');
  await f.reveal();
  await f.toggle.click();
  await matches(f.input, '');
  await f.reveal();
  await page.locator('#cfg-httpurl').fill('https://other.invalid/send');
  await matches(f.input, '');
  await expect(f.input).toHaveAttribute('type', 'password');
  await f.input.fill(f.typed);
  await page.locator('#cfg-wsurl').fill('wss://other.invalid/events');
  await page.locator('#cfg-wsurl').fill(wsUrl);
  await matches(f.input, '');
  await f.input.fill(f.typed);
  await page.locator('#discard-cfg-btn').click();
  await expect(page.locator(bar)).toHaveAttribute('data-dirty', '0');
  await expect(page.locator('#cfg-httpurl')).toHaveValue('https://onebot.invalid/send');
  await matches(f.input, '');
  await f.check(2, 0);
});

test('缺少设备保护能力头时提示刷新，不发密钥读取或保存请求 1280', async ({ page, baseURL }) => {
  const f = await prepare(page, baseURL, 1280, 'search', false);
  await f.toggle.click();
  await expect(page.locator('#deepseek-search-fields .key-toggle-note')).toContainText('刷新');
  await matches(f.input, '******');
  await page.locator('#cfg-search-maxresults').fill('7');
  await page.locator('#save-cfg-btn').click();
  await expect(page.locator('#cfg-save-result')).toContainText('刷新');
  await expect(page.locator(bar)).toHaveAttribute('data-dirty', '1');
  await expect(page.locator('#cfg-search-maxresults')).toHaveValue('7');
  await f.check(0, 0);
});
