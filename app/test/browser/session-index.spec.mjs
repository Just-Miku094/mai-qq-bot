/* global window, document, MessageEvent, EventTarget */
import { test, expect } from '@playwright/test';
import { login, switchTo } from './helpers.mjs';

async function boot(page, width) {
  await page.setViewportSize({ width, height: 860 });
  await login(page);
  await page.addInitScript(() => {
    window.EventSource = class extends EventTarget {
      constructor() { super(); window.eventsForTest = this; }
      close() {}
    };
  });
  await page.route('**/api/config', async route => {
    const original = await route.fetch();
    const cfg = await original.json();
    cfg.api.model = 'fixture';
    cfg.allow.groups = ['1'];
    cfg.ui = { ...cfg.ui, refreshMs: 60000 };
    await route.fulfill({ response: original, json: cfg });
  });
  await page.goto('/');
  await page.waitForFunction(() => window.eventsForTest && !document.querySelector('#loading-overlay'));
}
const event = (page, type, data) => page.evaluate(([name, detail]) => {
  window.eventsForTest.dispatchEvent(new MessageEvent(name, { data: JSON.stringify(detail) }));
}, [type, data]);

const record = i => ({
  id: 'run-' + i, chatKey: 'group:1', startedAt: 5000 - i, status: 'done', trigger: '记录 ' + i
});
const etag = 'W/"' + 'a'.repeat(32) + '"';

for (const width of [390, 1440]) {
  test('总览不拉历史，搜索可查到末尾，实时来件不截断列表 · ' + width, async ({ page }) => {
    const reads = [];
    let memoryReads = 0;
    page.on('request', r => { if (new URL(r.url()).pathname === '/api/memory-files') memoryReads++; });
    await page.route('**/api/sessions?*', route => {
      const url = new URL(route.request().url());
      reads.push([url.searchParams.get('view'), url.searchParams.get('limit')]);
      return route.fulfill({ json: { sessions: Array.from({ length: 2000 }, (_, i) => record(i)), etag } });
    });
    await boot(page, width);
    await event(page, 'session-start', { sessionId:'active', status:'waiting' });
    await event(page, 'session-end', { sessionId:'active', status:'done' });
    await expect(page.locator('#overview-page')).toHaveAttribute('aria-busy', 'false');
    expect(reads).toEqual([]);
    expect(memoryReads).toBe(0);
    await switchTo(page, 'sessions');
    const input = page.locator('#session-search');
    await expect(page.locator('#session-count')).toContainText('2000 次运行');
    expect(reads).toEqual([['list', '2000']]);
    await input.fill('记录 1901');
    const found = page.locator('#session-items [data-id="run-1901"]');
    await expect(found).toBeVisible();
    await event(page, 'session-update', { sessionId:'new', status:'running', chatKey:'group:1', startedAt: 7000 });
    await expect.poll(() => page.evaluate(async () => (await import('/core/state.js')).state.sessions[0]?.id)).toBe('new');
    await expect(found).toBeVisible();
    await expect(input).toHaveValue('记录 1901');
  });
}

test('重复刷新只取一次列表，未变化不改选中，离开页面取消在途下载', async ({ page }) => {
  let count = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let validated = false;
  await page.route('**/api/sessions?*', async route => {
    count++;
    if (count === 1) await gate;
    if (route.request().headers()['if-none-match'] === etag) {
      validated = true;
      return route.fulfill({ status: 304, headers: { etag } });
    }
    return route.fulfill({ json: { sessions: [record(1)], etag } });
  });
  await boot(page, 390);
  await switchTo(page, 'sessions');
  await expect.poll(() => count).toBe(1);
  await page.evaluate(async () => {
    const { loadSessions } = await import('/pages/sessions.js');
    for (let i = 0; i < 5; i++) void loadSessions({ quiet: true });
  });
  release();
  const row = page.locator('#session-items [data-id="run-1"]');
  await expect(row).toBeVisible();
  expect(count).toBe(1);
  await row.focus();
  await page.evaluate(async () => (await import('/pages/sessions.js')).loadSessions({ quiet: true }));
  await expect(row).toBeFocused();
  expect(validated).toBe(true);
  expect(count).toBe(2);
  let done;
  const slow = new Promise(resolve => { done = resolve; });
  await page.route('**/api/sessions?*', async route => { await slow; await route.fulfill({ json: { sessions: [record(7)] } }); });
  const started = page.waitForRequest('**/api/sessions?*');
  await page.evaluate(async () => { const m = await import('/pages/sessions.js'); void m.loadSessions(); });
  await started;
  await switchTo(page, 'chats');
  done();
  await expect(page.locator('#chat-items .chat-item').first()).toBeVisible();
  expect(await page.evaluate(async () => (await import('/core/state.js')).state.sessions[0]?.id)).toBe('run-1');
});

test('自动跟随只取一次详情，旧响应不会覆盖刚完成的结果', async ({ page }) => {
  let details = 0, ended = false, release;
  const first = new Promise(resolve => { release = resolve; });
  const current = () => ({ ...record(1), status:ended ? 'done' : 'running', rounds:1, messages:[], sent:[] });
  await page.route('**/api/sessions?*', route => route.fulfill({ json:{ sessions:[current()] } }));
  await page.route('**/api/sessions/run-1', async route => {
    details++;
    const snapshot = current();
    if (details === 1) await first;
    await route.fulfill({ json:snapshot });
  });
  await boot(page, 1440);
  await switchTo(page, 'sessions');
  await expect.poll(() => details).toBe(1);
  await expect(page.locator('#session-items .selected')).toBeVisible();
  ended = true;
  await event(page, 'session-end', { sessionId:'run-1', status:'done' });
  const read = () => page.evaluate(async () => (await import('/core/state.js')).state.sessionDetail?.status);
  await expect.poll(read).toBe('done');
  release();
  await page.evaluate(async () => (await import('/pages/sessions.js')).loadSessions({ quiet:true }));
  expect(await read()).toBe('done');
  expect(details).toBe(2);
});
