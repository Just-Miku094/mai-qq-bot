/* global window, EventTarget, requestAnimationFrame */
import { test, expect } from '@playwright/test';
import { switchTo } from './helpers.mjs';

test.use({ trace: 'off', video: 'off', screenshot: 'off', serviceWorkers: 'block' });

const path = '/api/config';
const modal = '.model-modal-overlay:not(.closing)';
const first = '#bl-right .bl-chk:first-of-type';
const draft = '#cfg-maxpermin';
const dirty = '#settings-form > .save-bar';
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

async function setup(page, baseURL, width) {
  const { origin, hostname } = new URL(baseURL);
  expect(['127.0.0.1', 'localhost', '[::1]'].includes(hostname)).toBe(true);
  await page.setViewportSize({ width, height: 900 });
  await page.emulateMedia({ reducedMotion: width === 390 ? 'no-preference' : 'reduce' });
  const gate = Promise.withResolvers();
  const count = { writes: 0, readsAfterWrite: 0, errors: 0, unexpected: 0 };
  const initial = { 1: ['11'], 2: [22, '23', 22], 3: ['31'] };
  const cleared = { 2: initial[2], 3: initial[3] };
  const config = {
    runtime: { container: true }, ui: { theme: 'light', refreshMs: 60000 },
    api: { model: 'fixture', provider: 'fixture', costGuideDismissed: true },
    onebot: { selfId: '99' }, allow: { groups: ['1', '2'], private: [] }, blocklist: initial,
    send: { maxPerMinute: 80 }, proactive: {}, sticker: {}, store: {}, conversation: {}
  };
  const member = (userId, nickname) => ({ userId, nickname });
  const records = {
    '/api/status': { onebot: { connected: false }, usage: { runs: 0 }, orchestrator: { mode: 'observe' } },
    '/api/chats': { chats: [] }, '/api/sessions': { sessions: [] }, '/api/providers': { providers: [] },
    '/api/vision/results': { results: {} }, '/api/persona-templates': { templates: [] },
    '/api/model-prices': { prices: [] }, '/api/humanize/state': { enabled: false },
    '/api/onebot/groups': { groups: [{ id: '1', name: '甲' }, { id: '2', name: '乙' }] },
    '/api/groups/1/members': { members: [member('11', '甲'), member('12', '乙'), member('99', '自己')] },
    '/api/groups/2/members': { members: [member('23', '丙'), member('24', '丁')] }
  };
  let generation = 0, serial = 0;
  const versions = new Map();
  function headers() {
    const version = 'blocklist-fixture-' + ++serial;
    versions.set(version, generation);
    return { 'X-Config-Protection': 'scoped-v1', 'X-Config-Revision': version, 'X-Config-Device': 'keys search blocklist' };
  }
  page.on('pageerror', () => { count.errors++; });
  await page.addInitScript(() => { window.EventSource = class extends EventTarget { close() {} }; });
  // Only static files reach loopback. No authentication, directory or config API hits a server.
  await page.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) { count.unexpected++; return route.abort(); }
    if (req.method() === 'GET') {
      if (url.pathname === path) {
        if (count.writes) count.readsAfterWrite++;
        return route.fulfill({ json: config, headers: headers() });
      }
      if (url.pathname.startsWith('/api/')) return route.fulfill({ json: records[url.pathname] || {} });
      if (/^\/(?:[a-z0-9_./-]+\.(?:js|css|png|svg|ico|woff2?))?$/i.test(url.pathname)) return route.continue();
    }
    if (req.method() !== 'POST' || url.pathname !== path || url.search) {
      count.unexpected++;
      return route.fulfill({ status: 405, json: {} });
    }
    count.writes++;
    const revision = versions.get(req.headers()['x-config-revision']);
    const table = width === 1280 ? { 2: [22, 22, '24'], 3: initial[3] } : cleared;
    if (revision !== 0 || req.headers()['x-config-device-client'] !== 'mounted-v1'
        || !same(req.postDataJSON(), { blocklist: { __replace__: table } })) count.unexpected++;
    if (revision !== generation) {
      return route.fulfill({ status: 409, json: { ok: false, code: 'CONFIG_STALE', error: '配置已变化' } });
    }
    generation++;
    config.blocklist = table;
    if (width === 390) await gate.promise;
    return route.fulfill({ json: { ok: true, config }, headers: headers() });
  });
  await page.goto('/');
  await switchTo(page, 'settings');
  await page.locator('#settings-sidebar .settings-menu-item[data-section="chat"]').click();
  await expect(page.locator('#settings-form')).toHaveAttribute('data-section', 'chat');
  await page.locator(draft).fill('83');
  await expect(page.locator(dirty)).toHaveAttribute('data-dirty', '1');

  async function open() {
    await page.locator('#blocklist-btn').click();
    const dialog = page.locator(modal).filter({ has: page.locator('#bl-save') });
    await expect(dialog.locator('.bl-chk')).toHaveCount(2);
    await expect(dialog.locator('#bl-save')).toBeEnabled();
    return dialog;
  }
  async function check(readsAfterWrite) {
    await expect(page.locator(draft)).toHaveValue('83');
    await expect(page.locator(dirty)).toHaveAttribute('data-dirty', '1');
    expect(count).toEqual({ writes: 1, readsAfterWrite, errors: 0, unexpected: 0 });
    expect(generation).toBe(1);
  }
  function peerEdit() {
    config.blocklist = { ...initial, 2: ['77'] };
    generation++;
  }
  return { open, check, count, gate, peerEdit };
}

test('屏蔽名单 · 对端修改另一群后保留本地差异 320', async ({ page, baseURL }) => {
  const f = await setup(page, baseURL, 320);
  const d = await f.open();
  await d.locator(first).first().uncheck();
  f.peerEdit();
  await d.locator('#bl-save').click();
  await expect(d.locator('#bl-status')).toContainText('未保存');
  await expect(d.locator('#bl-save')).toBeDisabled();
  await d.locator('#bl-diff summary').click();
  await expect(d.locator('#bl-changes > div')).toHaveCount(1);
  await d.locator('#bl-left .mm-prov').last().click();
  await expect(d.locator('#bl-status')).toContainText('刷新');
  await d.locator('#bl-cancel').click();
  await f.check(0);
});

test('屏蔽名单 · 提交中关闭并重开后旧回执只读核对 390', async ({ page, baseURL }) => {
  const f = await setup(page, baseURL, 390);
  try {
    const d = await f.open();
    await d.locator(first).first().uncheck();
    await d.locator('#bl-save').click();
    await expect.poll(() => f.count.writes).toBe(1);
    await d.locator('#bl-cancel').click();
    const next = await f.open();
    await next.locator('#bl-search').fill('乙');
    await expect(next.locator('.bl-chk')).toHaveCount(1);
    await next.locator('.bl-chk').check();
    const read = page.waitForResponse(r => r.request().method() === 'GET' && new URL(r.url()).pathname === path);
    f.gate.resolve();
    await (await read).finished();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(next.locator('#bl-search')).toHaveValue('乙');
    await expect(next.locator('.bl-chk')).toBeChecked();
    await expect(next.locator('#bl-save')).toBeEnabled();
    await next.locator('#bl-cancel').click();
    const again = await f.open();
    await expect(again.locator(first).first()).toBeChecked();
    await expect(again.locator('.bl-chk').last()).not.toBeChecked();
    await again.locator('#bl-cancel').click();
    await f.check(1);
  } finally { f.gate.resolve(); }
});

test('屏蔽名单 · 取消零写入，清空一群并保留隐含成员 1280', async ({ page, baseURL }) => {
  const f = await setup(page, baseURL, 1280);
  const old = await f.open();
  await old.locator(first).first().uncheck();
  await old.locator('#bl-cancel').click();
  const d = await f.open();
  expect(f.count.writes).toBe(0);
  await expect(d.locator(first).first()).toBeChecked();
  await d.locator(first).first().uncheck();
  await d.locator('#bl-left .mm-prov').last().click();
  await expect(d.locator('.bl-name').first()).toHaveText('丙');
  await d.locator('.bl-chk').first().uncheck();
  await d.locator('.bl-chk').last().check();
  await d.locator('#bl-save').click();
  await expect(d).toHaveCount(0);
  const again = await f.open();
  await expect(again.locator(first).first()).not.toBeChecked();
  await again.locator('#bl-left .mm-prov').last().click();
  await expect(again.locator('.bl-name').first()).toHaveText('丙');
  await expect(again.locator('.bl-chk').first()).not.toBeChecked();
  await expect(again.locator('.bl-chk').last()).toBeChecked();
  await again.locator('#bl-cancel').click();
  await f.check(1);
});
