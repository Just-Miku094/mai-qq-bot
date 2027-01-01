/* global window, EventTarget, requestAnimationFrame */
import { test, expect } from '@playwright/test';
import { switchTo } from './helpers.mjs';

test.use({ trace: 'off', video: 'off', screenshot: 'off', serviceWorkers: 'block' });

const A = { vendor: 'A', url: 'https://a.invalid/prices' };
const B = { vendor: 'B', url: 'https://b.invalid/prices' };
const moved = { vendor: 'A', url: 'https://offline.invalid/prices' };
const remoteUrl = 'https://global.invalid/prices';
const operations = new Map([
  ['/api/channel-prices', 'add'], ['/api/channel-prices/refresh', 'refresh'],
  ['/api/channel-prices/remove', 'remove'], ['/api/model-prices/refresh', 'global']
]);

// 两张表单共享模拟配置和价格，各自持有独立签发的版本。只放行回环静态资源。
function fixture(baseURL, capabilities = 'keys prices feeds') {
  const { origin, hostname } = new URL(baseURL);
  expect(['127.0.0.1', 'localhost', '[::1]']).toContain(hostname);
  const config = {
    runtime: { container: true }, ui: { refreshMs: 60000 }, allow: { groups: [], private: [] },
    api: { provider: 'fixture', model: 'm', baseUrl: 'https://fixture.invalid/v1', temperature: 0.5,
      channelPriceFeeds: [B], priceRemoteUrl: remoteUrl }
  };
  const extra = {
    '/api/status': { onebot: { connected: false }, usage: { runs: 0 }, orchestrator: { mode: 'observe' } },
    '/api/providers': { providers: [] }, '/api/chats': { chats: [] }, '/api/sessions': { sessions: [] },
    '/api/vision/results': { results: {} }, '/api/persona-templates': { templates: [] }
  };
  const count = { writes: 0, receipts: 0, conflicts: 0, errors: 0 };
  const calls = [];
  const tables = new Map([['B', { count: 20, sourceUrl: B.url }]]);
  let serial = 0, globalCount = 5, pause;
  function prices() {
    const channelFeeds = config.api.channelPriceFeeds.map(row => {
      const table = tables.get(row.vendor);
      const ok = row.url === table?.sourceUrl;
      return { ...row, ...table, ok, sourceStale: !ok && !!table };
    });
    const current = tables.get('A');
    return {
      prices: [], aliases: {}, currentVendor: 'A', channelFeeds,
      currentDetail: { model: 'm', vendor: 'A', billing: 'token', source: current ? 'channel-table' : 'remote',
        in: current?.count ?? globalCount, out: 2, cached: 0 },
      remote: { enabled: true, source: 'remote', sourceUrl: remoteUrl, ok: true, count: globalCount }
    };
  }

  async function mount(page, width = 1280) {
    const issued = new Map();
    function headers(kind) {
      const revision = 'feed-' + ++serial;
      issued.set(revision, { kind, version: count.writes });
      return { 'X-Config-Protection': 'scoped-v1', 'X-Config-Revision': revision, 'X-Config-Device': capabilities };
    }
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.addInitScript(() => { window.EventSource = class extends EventTarget { close() {} }; });
    page.on('pageerror', () => { count.errors++; });
    await page.route('**/*', async route => {
      const req = route.request(), url = new URL(req.url()), path = url.pathname;
      const reject = () => { count.errors++; return route.abort(); };
      if (url.origin !== origin) return reject();
      const revision = req.headers()['x-config-revision'];
      const owner = issued.get(revision);
      const mounted = req.headers()['x-config-device-client'] === 'mounted-v1';
      if (req.method() === 'GET') {
        if (path === '/api/config') {
          if (revision) {
            if (!mounted || owner?.kind !== 'write' || owner.version !== count.writes) return reject();
            count.receipts++;
          }
          return route.fulfill({ json: config, headers: headers('config') });
        }
        if (path === '/api/model-prices') {
          if (!mounted || owner?.kind !== 'config' || owner.version !== count.writes) return reject();
          // 在等待前冻结完整价格快照，避免旧请求意外读到下一次刷新的值。
          const result = { json: prices(), headers: headers('prices') };
          if (pause) {
            const gate = pause;
            pause = null;
            gate.request = req;
            await gate.promise;
          }
          return route.fulfill(result);
        }
        if (path.startsWith('/api/')) return route.fulfill({ json: extra[path] || {} });
        if (/^\/(?:[\w./-]+\.(?:js|css|png|svg|ico|woff2?))?$/.test(path)) return route.continue();
        return reject();
      }
      const kind = operations.get(path);
      if (!kind || req.method() !== 'POST' || url.search || !mounted || owner?.kind !== 'config'
          || req.headers()['x-config-operation'] !== 'feeds') return reject();
      const body = req.postDataJSON();
      calls.push([kind, body]);
      if (owner.version !== count.writes) {
        count.conflicts++;
        return route.fulfill({ status: 409, json: { code: 'CONFIG_STALE', error: '配置已变化' } });
      }
      const { vendor, url: address } = body;
      const rows = config.api.channelPriceFeeds;
      if (['refresh', 'remove'].includes(kind)
          && !rows.some(row => row.vendor === vendor && row.url === address)) return reject();
      const committed = kind === 'add' || kind === 'remove';
      if (committed) {
        config.api.channelPriceFeeds = rows.filter(row => row.vendor !== vendor);
        if (kind === 'add') config.api.channelPriceFeeds.push({ vendor, url: address });
        count.writes++;
      }
      if (kind === 'global') globalCount++;
      else if (kind === 'remove') tables.delete(vendor);
      else if (address !== moved.url) tables.set(vendor, { sourceUrl: address, count: (tables.get(vendor)?.count ?? 10) + 1 });
      const data = kind === 'global' ? prices() : { vendor, feeds: prices().channelFeeds };
      return route.fulfill({ headers: headers(committed ? 'write' : 'refresh'), json: {
        ...data, ok: true, committed, superseded: false, cacheWritten: kind !== 'refresh',
        refreshed: kind === 'remove' ? null : address !== moved.url
      } });
    });
    await page.goto('/');
    await switchTo(page, 'settings');
    await expect(page.locator('#settings-form')).toHaveAttribute('data-section', 'api');
    await page.locator('#price-advanced > summary').click();
    await expect(page.locator('[data-feed-refresh="B"]')).toBeVisible();
  }

  async function delayPrices(page, start, whilePending) {
    const gate = pause = Promise.withResolvers();
    try {
      await start();
      await expect.poll(() => !!gate.request).toBe(true);
      await whilePending();
      const done = page.waitForResponse(response => response.request() === gate.request);
      gate.resolve();
      await (await done).finished();
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    } finally { gate.resolve(); }
  }
  return { config, calls, count, mount, delayPrices };
}

async function add(page, { vendor, url }) {
  await page.locator('#channel-feed-vendor').fill(vendor);
  await page.locator('#channel-feed-url').fill(url);
  await page.locator('#channel-feed-add').click();
}

function feedRow(page, vendor) {
  return page.locator('#channel-feeds .cf-row').filter({ has: page.locator('[data-feed-refresh="' + vendor + '"]') });
}

async function expectDraft(page, value) {
  await expect(page.locator('#cfg-temperature')).toHaveValue(value);
  await expect(page.locator('#settings-form > .save-bar')).toHaveAttribute('data-dirty', '1');
}

test('渠道新增、刷新、换址与删除只更新价表，另一页不能删除已换址的登记', async ({ page, context, baseURL }) => {
  const f = fixture(baseURL);
  await f.mount(page);
  const hint = page.locator('#channel-feed-hint');
  await page.locator('#cfg-temperature').fill('0.4');
  await add(page, A);
  await expect(hint).toContainText('配置已保存，拉取成功');
  await expect(page.locator('#channel-feed-url')).toHaveValue('');
  await expect(page.locator('#pc-effective')).toContainText('输入 11 · 输出 2');
  await expectDraft(page, '0.4');

  const peer = await context.newPage();
  await f.mount(peer, 390);
  await peer.locator('#cfg-temperature').fill('0.7');
  await page.locator('[data-feed-refresh="A"]').click();
  await expect(hint).toContainText('拉取成功，本地缓存写入失败');
  await expect(feedRow(page, 'A')).toContainText('生效中：12 条');
  await expect(page.locator('#pc-effective')).toContainText('输入 12 · 输出 2');

  await add(page, moved);
  await expect(hint).toContainText('配置已保存，拉取失败');
  await expect(page.locator('#channel-feed-url')).toHaveValue(moved.url);
  await expect(feedRow(page, 'A')).toContainText('仍在使用旧来源');
  await expect(feedRow(page, 'A')).toContainText(moved.url);
  await expect(page.locator('#pc-effective')).toContainText('输入 12 · 输出 2');
  await peer.locator('[data-feed-remove="A"]').click();
  await expect(peer.locator('#channel-feed-hint')).toContainText('保留输入并刷新');
  await expect(feedRow(peer, 'A')).toContainText(A.url);
  await expectDraft(peer, '0.7');
  expect(f.config.api.channelPriceFeeds).toEqual([B, moved]);

  await page.locator('[data-feed-remove="A"]').click();
  await expect(hint).toContainText('已删除渠道价目表');
  await expect(feedRow(page, 'A')).toHaveCount(0);
  await expect(feedRow(page, 'B')).toContainText('生效中：20 条');
  await expect(page.locator('#pc-effective')).toContainText('输入 5 · 输出 2');
  await expectDraft(page, '0.4');
  expect(f.config.api.channelPriceFeeds).toEqual([B]);
  expect(f.calls).toEqual([['add', A], ['refresh', A], ['add', moved], ['remove', A], ['remove', moved]]);
  expect(f.count).toEqual({ writes: 3, receipts: 3, conflicts: 1, errors: 0 });
});

test('新增后等待价格读回时地址改回原值，旧回执不能清空输入或更新草稿版本', async ({ page, baseURL }) => {
  const f = fixture(baseURL);
  await f.mount(page, 390);
  const url = page.locator('#channel-feed-url');
  await f.delayPrices(page, () => add(page, A), async () => {
    await url.fill(moved.url);
    await url.fill(A.url);
  });
  await expect(url).toHaveValue(A.url);
  await expect(page.locator('#channel-feed-hint')).not.toContainText('拉取成功');
  await expect(feedRow(page, 'A')).toHaveCount(0);
  await page.locator('[data-feed-refresh="B"]').click();
  await expect(page.locator('#channel-feed-hint')).toContainText('保留输入并刷新');
  await expect(url).toHaveValue(A.url);
  expect(f.config.api.channelPriceFeeds).toEqual([B, A]);
  expect(f.calls).toEqual([['add', A], ['refresh', B]]);
  expect(f.count).toEqual({ writes: 1, receipts: 1, conflicts: 1, errors: 0 });
});

test('同版价格读回逆序完成，同渠道和另一渠道的旧快照都不能回滚新表', async ({ page, baseURL }) => {
  const f = fixture(baseURL);
  await f.mount(page);
  await add(page, A);
  await expect(feedRow(page, 'A')).toContainText('生效中：11 条');
  const refresh = vendor => page.locator('[data-feed-refresh="' + vendor + '"]').click();
  for (const [vendor, latest] of [['B', 12], ['A', 14]]) {
    await f.delayPrices(page, () => refresh(vendor), async () => {
      await refresh('A');
      await expect(feedRow(page, 'A')).toContainText('生效中：' + latest + ' 条');
    });
    await expect(feedRow(page, 'A')).toContainText('生效中：' + latest + ' 条');
    await expect(feedRow(page, 'B')).toContainText('生效中：21 条');
    await expect(page.locator('#pc-effective')).toContainText('输入 ' + latest + ' · 输出 2');
  }
  expect(f.calls).toEqual([['add', A], ['refresh', B], ['refresh', A], ['refresh', A], ['refresh', A]]);
  expect(f.count).toEqual({ writes: 1, receipts: 1, conflicts: 0, errors: 0 });
});

test('全局立即拉取只使用已保存地址，未保存设置阻止下一次拉取', async ({ page, baseURL }) => {
  const f = fixture(baseURL);
  await f.mount(page);
  const refresh = page.locator('#price-feed-refresh-btn');
  const status = page.locator('#price-feed-status');
  await expect(status).toContainText('远程表生效中：5 条');
  await refresh.click();
  await expect(status).toContainText('远程表生效中：6 条');
  await expect(status).toContainText(remoteUrl);
  await expect(page.locator('#pc-effective')).toContainText('输入 6 · 输出 2');
  await expect(feedRow(page, 'B')).toContainText('生效中：20 条');
  await page.locator('#cfg-temperature').fill('0.3');
  await page.locator('#cfg-price-remote-url').fill(moved.url);
  await refresh.click();
  await expect(status).toContainText('请先检查并保存当前分区的改动');
  await expect(page.locator('#cfg-price-remote-url')).toHaveValue(moved.url);
  await expectDraft(page, '0.3');
  expect(f.calls).toEqual([['global', {}]]);
  expect(f.count).toEqual({ writes: 0, receipts: 0, conflicts: 0, errors: 0 });
});

test('仅支持自定义价时禁止渠道及全局刷新', async ({ page, baseURL }) => {
  const f = fixture(baseURL, 'keys prices');
  await f.mount(page);
  await page.locator('#price-feed-refresh-btn').click();
  await expect(page.locator('#price-feed-status')).toContainText('刷新核对');
  await add(page, A);
  await expect(page.locator('#channel-feed-hint')).toContainText('保留输入并刷新');
  await expect(page.locator('#channel-feed-url')).toHaveValue(A.url);
  expect(f.calls).toEqual([]);
  expect(f.count).toEqual({ writes: 0, receipts: 0, conflicts: 0, errors: 0 });
});
