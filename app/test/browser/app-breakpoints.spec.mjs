/* global document, window, EventTarget, MessageEvent, requestAnimationFrame */
import { test, expect } from '@playwright/test';
import { login, switchTo } from './helpers.mjs';

const main = [320, 390, 1280, 1920];
const widths = [320, 360, 361, 365, 366, 390, 600, 601, 620, 621, 640, 641, 760, 761, 899,
  900, 901, 980, 981, 1080, 1081, 1140, 1141, 1170, 1171, 1200, 1201, 1280, 1310, 1311, 1920];
const events = [
  'session-start', 'session-update', 'session-end', 'chat-update', 'message-recalled',
  'memory-update', 'living-memory-update', 'onebot-status', 'asset-update', 'identity-pilot-update',
  'slang-pilot-update', 'incident-pilot-update', 'auto-update', 'status', 'feedback'
];
const marker = 'app-test-canary';
const clickTab = (page, key) => page.locator('#tabs [data-tab="' + key + '"]').evaluate(e => e.click());

async function mock(page, origin, theme) {
  await login(page);
  const config = await (await page.request.get('/api/config')).json();
  const diag = await (await page.request.get('/api/runtime-diagnostics')).json();
  config.ui = { ...config.ui, theme, refreshMs: 60000, sidebarPinned: false };
  config.runtime = { container: true, mode: 'observe' };
  Object.assign(config.api, { temperature: 0.7, apiKey: marker, model: 'synthetic' });
  const status = {
    onebot: { connected: false, everConnected: false },
    usage: { runs: 0, totalTokens: 0 }, paused: false, orchestrator: { mode: 'observe', model: 'synthetic' },
    runtime: config.runtime, uiBuild: 'previous', ignored: marker
  };
  const records = {
    '/api/backup/status': {}, '/api/group-policy': { rows: [] }, '/api/maibot/status': {},
    '/api/config': config, '/api/status': status, '/api/providers': { providers: [] },
    '/api/persona-templates': { templates: [] }, '/api/vision/results': { scanning: false, results: {} },
    '/api/model-prices': { prices: [], current: null }, '/api/plugins/pending-count': { count: 0 },
    '/api/chats': { chats: [] }, '/api/sessions': { sessions: [] }, '/api/runtime-diagnostics': { ...diag, ignored: marker },
    '/api/integrations/status': { services: [] }, '/api/auto-update/status': { enabled: false, status: 'disabled' },
    '/api/usage/stats': {}, '/api/incidents': { incidents: [] }, '/api/snowluma/version': {},
    '/api/host': {}, '/api/health': {}
  };
  const counts = { errors: 0, outside: 0, writes: 0, leaks: 0 };
  const calls = [];
  const unknown = new Set();
  page.on('console', e => { if (e.text().includes(marker)) counts.leaks++; });
  page.on('pageerror', () => { counts.errors++; });
  await page.addInitScript(() => {
    window.streams = [];
    window.EventSource = class extends EventTarget {
      constructor(url) {
        super();
        this.url = url;
        this.names = [];
        window.streams.push(this);
      }
      addEventListener(name, ...args) {
        this.names.push(name);
        super.addEventListener(name, ...args);
      }
    };
  });
  await page.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) {
      counts.outside++;
      return route.abort();
    }
    if (JSON.stringify([req.url(), req.postData(), req.headers()]).includes(marker)) counts.leaks++;
    if (req.method() === 'POST' && url.pathname === '/api/config') {
      calls.push(req.postDataJSON());
      return route.fulfill({ json: { ok: true } });
    }
    if (req.method() !== 'GET') {
      counts.writes++;
      return route.fulfill({ status: 405, json: {} });
    }
    if (!url.pathname.startsWith('/api/')) return route.continue();
    if (!Object.hasOwn(records, url.pathname)) {
      unknown.add(url.pathname);
      return route.fulfill({ status: 404, json: {} });
    }
    return route.fulfill({ json: records[url.pathname] });
  });
  return { status, counts, calls, unknown };
}

async function trigger(page, name) {
  await page.evaluate(type => {
    const stream = window.streams[0];
    stream.dispatchEvent(new MessageEvent(type, { data: '{}' }));
  }, name);
}

async function inspect(page) {
  // Hover expansion and the shell grid can still be moving when diagnostics arrive.
  await page.mouse.move(2, 2);
  return page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const rail = document.getElementById('shell');
    const moving = rail.getAnimations().filter(a => a.playState === 'running' &&
      Number.isFinite(a.effect?.getComputedTiming().endTime));
    await Promise.allSettled(moving.map(a => a.finished));
    const rect = id => document.getElementById(id).getBoundingClientRect();
    const button = rect('control-refresh');
    const nav = rect('sidebar');
    return {
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      control: Math.round(rect('control-page').width),
      mobile: !nav.width && !nav.height,
      banner: Math.round(rect('banner').height),
      visible: button.width > 0 && button.x >= 0 && button.right <= window.innerWidth + 1,
      services: document.querySelectorAll('[data-hub-service]').length,
      tabs: document.querySelectorAll('#tabs [data-tab]').length
    };
  });
}

async function interactions(page, probe, theme) {
  const { calls, status } = probe;
  const banner = page.locator('#banner');
  const original = await page.locator('#control-refresh').elementHandle();
  const renewed = page.waitForResponse(r => r.url().endsWith('/api/runtime-diagnostics'));
  await trigger(page, 'auto-update');
  await renewed;
  expect(await original.evaluate(el => el.isConnected && el === document.querySelector('#control-refresh'))).toBe(true);
  status.paused = true;
  await trigger(page, 'status');
  await expect(banner).toContainText('机器人已暂停');
  await expect(banner.locator('button')).toHaveCount(2);
  status.paused = false;
  status.onebot.everConnected = true;
  await trigger(page, 'status');
  await expect(banner).toHaveClass(/hidden/);

  const top = page.locator('#aichan-daynight-btn');
  const next = theme === 'light' ? 'dark' : 'light';
  await top.evaluate(e => e.click());
  await expect(page.locator('html')).toHaveAttribute('data-theme', next);
  await expect(top).toHaveAttribute('aria-pressed', String(next === 'dark'));
  await expect(top).toHaveAttribute('aria-label', next === 'dark' ? '切换至白天模式' : '切换至黑夜模式');
  await expect.poll(() => calls.length).toBe(1);
  const pin = page.locator('#side-pin-btn');
  await pin.evaluate(e => e.click());
  await expect(pin).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => calls.length).toBe(2);
  expect(calls).toEqual([{ ui: { theme: next } }, { ui: { sidebarPinned: true } }]);

  await switchTo(page, 'settings');
  const form = page.locator('#settings-form');
  const field = form.locator('#cfg-temperature');
  await expect(field).toHaveValue('0.7');
  const handle = await field.elementHandle();
  await field.fill('0.4');
  await expect(form.locator('.save-bar')).toHaveAttribute('data-dirty', '1');
  status.uiBuild = 'updated';
  await trigger(page, 'status');
  await expect(page.locator('#ui-build-banner')).toContainText('点击刷新');
  await clickTab(page, 'settings');
  await clickTab(page, 'overview');
  await page.locator('[data-confirm-cancel]').click();
  await expect(page.locator('[data-confirm-cancel]')).toHaveCount(0);
  await expect(field).toHaveValue('0.4');
  expect(await handle.evaluate(e => e.isConnected && e === document.getElementById('cfg-temperature'))).toBe(true);
  await clickTab(page, 'control');
  await page.locator('[data-confirm-accept]').click();
  await expect(page.locator('#view-control')).toHaveClass(/active/);
  await expect(page.locator('#ui-build-banner')).toHaveCount(1);
  await expect(form.locator('.save-bar')).toHaveCount(1);
  expect(calls.length).toBe(2);
}

for (const width of widths) {
  for (const theme of main.includes(width) ? ['light', 'dark'] : [width % 2 ? 'dark' : 'light']) {
    test('入口、横幅与切页 ' + width + ' ' + theme, async ({ page, baseURL }, info) => {
      const full = main.includes(width);
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme: theme, reducedMotion: theme === 'light' ? 'reduce' : 'no-preference' });
      const probe = await mock(page, new URL(baseURL).origin, theme);
      await page.goto('/');
      await expect(page.locator('#loading-overlay')).toHaveCount(0);
      await expect(page.locator('#overview-page')).toHaveAttribute('aria-busy', 'false');
      await expect(page.locator('#banner')).toContainText('OneBot 还没连上');
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      expect(await page.evaluate(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches)).toBe(theme === 'light');
      await expect(page.locator('#side-pin-btn')).toHaveAttribute('aria-pressed', 'false');
      await expect.poll(() => page.evaluate(() => window.streams.length)).toBe(1);
      expect(await page.evaluate(() => [window.streams[0].url, window.streams[0].names])).toEqual(['/api/events', events]);
      await switchTo(page, 'control');
      await expect(page.locator('#runtime-state')).toContainText('只读快照');
      await expect(page.locator('#tabs .tab[aria-current="page"]')).toHaveAttribute('data-tab', 'control');
      const geometry = await inspect(page);
      expect(geometry.overflow).toBe(0);
      expect(geometry.visible).toBe(true);
      expect(geometry.tabs).toBe(16);
      expect(geometry.mobile).toBe(width <= 900);
      expect(geometry.banner).toBeGreaterThan(0);
      expect(geometry.services).toBeGreaterThan(0);
      if (full) await interactions(page, probe, theme);
      expect(await page.evaluate(key => JSON.stringify([
        document.documentElement.outerHTML, window.localStorage, window.sessionStorage
      ]).includes(key), marker)).toBe(false);
      expect(await page.evaluate(() => window.streams.length)).toBe(1);
      expect([...probe.unknown]).toEqual([]);
      expect(probe.calls.length).toBe(full ? 2 : 0);
      expect(probe.counts).toEqual({ errors: 0, outside: 0, writes: 0, leaks: 0 });
      await info.attach('entry-layout', {
        body: JSON.stringify({ entry: true, width, theme, full, geometry, counts: probe.counts }),
        contentType: 'application/json'
      });
    });
  }
}
