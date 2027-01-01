/* global window, EventTarget */
import { test, expect } from '@playwright/test';
import { switchTo } from './helpers.mjs';

test.use({ trace: 'off', video: 'off', screenshot: 'off', serviceWorkers: 'block' });

// Two independent browser forms share one tiny in-memory tariff table. Only
// static assets are allowed to leave the interceptor, and only to loopback.
function fixture(baseURL) {
  const { origin, hostname } = new URL(baseURL);
  expect(['127.0.0.1', 'localhost', '[::1]']).toContain(hostname);
  const cfg = {
    runtime: { container: true }, ui: { refreshMs: 60000 },
    api: { provider: 'fixture', model: 'm', baseUrl: 'https://fixture.invalid/v1', temperature: 0.5,
      modelPrices: { m: { in: 1, out: 2 }, 'A：m': { billing: 'flat', period: 'month', amount: 30, note: 'keep' },
        'B：m': { billing: 'none' } } },
    allow: { groups: [], private: [] }
  };
  const extra = {
    '/api/status': { onebot: { connected: false }, usage: { runs: 0 }, orchestrator: { mode: 'observe' } },
    '/api/providers': { providers: [] }, '/api/chats': { chats: [] }, '/api/sessions': { sessions: [] },
    '/api/vision/results': { results: {} }, '/api/persona-templates': { templates: [] }
  };
  const count = { writes: 0, conflicts: 0, receipts: 0, probes: 0, errors: 0 };
  const gate = Promise.withResolvers();
  const stats = Promise.withResolvers();
  const issued = new Map();
  let serial = 0;
  function headers() {
    const revision = 'fixture-' + ++serial;
    issued.set(revision, count.writes);
    return { 'X-Config-Protection': 'scoped-v1', 'X-Config-Revision': revision,
      'X-Config-Device': 'keys prices feeds' };
  }
  async function mount(page, width) {
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.addInitScript(() => { window.EventSource = class extends EventTarget { close() {} }; });
    page.on('pageerror', () => { count.errors++; });
    await page.route('**/*', async route => {
      const req = route.request(), url = new URL(req.url()), path = url.pathname;
      const reject = () => { count.errors++; return route.abort(); };
      if (url.origin !== origin) return reject();
      const rev = req.headers()['x-config-revision'];
      const operation = req.headers()['x-config-operation'];
      const current = issued.get(rev) === count.writes && req.headers()['x-config-device-client'] === 'mounted-v1';
      if (req.method() === 'GET') {
        if (path === '/api/config') {
          if (rev && !current) return reject();
          if (rev && count.writes) count.receipts++;
          return route.fulfill({ json: cfg, headers: headers() });
        }
        if (path === '/api/model-prices') {
          if (!current) return reject();
          const row = cfg.api.modelPrices['A：m'];
          const currentDetail = { billing: 'token', ...row, vendor: 'A', model: 'm', source: 'channel' };
          return route.fulfill({ headers: headers(), json: {
            prices: [], currentVendor: 'A', currentDetail, channelFeeds: [], remote: {}, aliases: {}
          } });
        }
        if (path === '/api/usage/stats' && url.search === '?range=30') {
          if (count.probes === 1) { stats.resolve(); await gate.promise; }
          return route.fulfill({ json: { models: [] } });
        }
        if (path.startsWith('/api/')) return route.fulfill({ json: extra[path] || {} });
        if (/^\/(?:[\w./-]+\.(?:js|css|png|svg|ico|woff2?))?$/.test(path)) return route.continue();
      }
      if (req.method() !== 'POST' || url.search) return reject();
      if (path === '/api/model-prices/probe' && operation === 'feeds' && current) {
        count.probes++;
        const id = count.probes === 1 ? 'old' : 'fresh';
        return route.fulfill({ headers: headers(), json: {
          ok: true, vendor: 'A', modelCount: 1, prices: { [id]: { in: 1, out: 2 } }
        } });
      }
      if (path !== '/api/config' || operation !== 'prices' || !issued.has(rev)) return reject();
      if (!current) {
        count.conflicts++;
        return route.fulfill({ status: 409, json: { code: 'CONFIG_STALE', error: '配置已变化' } });
      }
      const patch = req.postDataJSON().api?.modelPrices;
      if (!patch?.['A：m']?.__replace__ || Object.keys(patch).length !== 1) return reject();
      cfg.api.modelPrices['A：m'] = patch['A：m'].__replace__;
      count.writes++;
      return route.fulfill({ headers: headers(), json: { ok: true, config: cfg } });
    });
    await page.goto('/');
    await switchTo(page, 'settings');
    await expect(page.locator('#settings-form')).toHaveAttribute('data-section', 'api');
    await page.locator('#price-advanced > summary').click();
    await expect(page.locator('#pc-effective')).toContainText('包月');
  }
  return { count, cfg, gate, stats, mount };
}

test('两张表单从同一版改价，包月切回按量，过期删除保留草稿', async ({ page, context, baseURL }) => {
  const f = fixture(baseURL);
  const peer = await context.newPage();
  await f.mount(peer, 390);
  await peer.locator('#pc-price-btn').click();
  await peer.locator('#price-dialog-amount').fill('77');
  await f.mount(page, 1280);
  await page.locator('#cfg-temperature').fill('0.4');
  await page.locator('#pc-price-btn').click();
  await page.locator('#price-dialog-channel').selectOption('');
  await expect(page.locator('#price-dialog-in')).toHaveValue('1');
  await page.locator('#price-dialog-channel').selectOption('A');
  await expect(page.locator('#price-dialog-billing')).toHaveValue('flat');
  await page.locator('#price-dialog-billing').selectOption('token');
  await page.locator('#price-dialog-in').fill('7');
  await page.locator('#price-dialog-out').fill('9');
  await page.locator('#price-dialog-cached').fill('0');
  await page.locator('#price-dialog-save').click();
  await expect(page.locator('#price-dialog')).not.toBeVisible();
  await expect(page.locator('#pc-effective')).toContainText('输入 7 · 输出 9 · 缓存命中 0');
  await expect(page.locator('#cfg-temperature')).toHaveValue('0.4');
  await expect(page.locator('#settings-form > .save-bar')).toHaveAttribute('data-dirty', '1');
  await peer.locator('#price-dialog-delete').click();
  await expect(peer.locator('#price-dialog-result')).toContainText('刷新');
  await expect(peer.locator('#price-dialog-amount')).toHaveValue('77');
  expect(f.cfg.api.modelPrices['A：m']).toEqual({ in: 7, out: 9, cached: 0, note: 'keep' });
  expect(f.count).toEqual({ writes: 1, conflicts: 1, receipts: 1, probes: 0, errors: 0 });
});

test('探测等待统计时改地址又改回，晚到的预览不能替代新表', async ({ page, baseURL }) => {
  const f = fixture(baseURL);
  await f.mount(page, 390);
  const url = page.locator('#probe-url');
  const original = await url.inputValue();
  await page.locator('#probe-btn').click();
  await f.stats.promise;
  try {
    await url.fill('https://other.invalid/');
    await url.fill(original);
    await page.locator('#probe-btn').click();
    await expect(page.locator('#probe-result tbody')).toContainText('fresh');
    const late = page.waitForResponse(r => new URL(r.url()).pathname === '/api/usage/stats');
    f.gate.resolve();
    await (await late).finished();
    await page.evaluate(() => new Promise(resolve => window.requestAnimationFrame(() => resolve())));
    await expect(page.locator('#probe-result tbody')).toContainText('fresh');
    await expect(page.locator('#probe-result tbody')).not.toContainText('old');
    await url.fill('https://other.invalid/');
    await expect(page.locator('#probe-apply-all')).toHaveCount(0);
    expect(f.count).toEqual({ writes: 0, conflicts: 0, receipts: 0, probes: 2, errors: 0 });
  } finally { f.gate.resolve(); }
});
