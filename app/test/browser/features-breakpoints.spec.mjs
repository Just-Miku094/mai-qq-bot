/* global document, window, EventTarget, MessageEvent, requestAnimationFrame */
import { test, expect } from '@playwright/test';
import { login, switchTo } from './helpers.mjs';

const main = [320, 390, 1280, 1920];
const widths = [320, 360, 361, 365, 366, 390, 480, 481, 600, 601, 620, 621, 640, 641, 760, 761,
  860, 861, 899, 900, 901, 980, 981, 1000, 1001, 1080, 1081, 1140, 1141, 1170, 1171, 1200, 1201,
  1280, 1310, 1311, 1920];
const marker = 'features-test-canary';
const title = '<i title="只作文本">编号 & 别名</i> ' + '沿海长标题'.repeat(9);
const picture = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function barrier() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, release: () => resolve() };
}

async function mock(page, origin, theme) {
  await login(page);
  const config = await (await page.request.get('/api/config')).json();
  config.ui = { ...config.ui, theme, refreshMs: 60000, sidebarPinned: false };
  config.runtime = { container: true, mode: 'observe' };
  config.identityPilot = { graduated: true, incomingFriendRequest: { enabled: true } };
  config.incidentPilot = { graduated: true };
  Object.assign(config.api, { temperature: 0.7, apiKey: marker, model: 'synthetic' });
  const stamp = '2026-10-18T05:20:00.000Z';
  const person = { userId: '7001', primaryName: title, aliases: ['constructor', 'toString'], ignored: marker };
  const stickers = Array.from({ length: 32 }, (_, i) => ({
    id: i ? 'item-' + i : 'one/two', desc: i ? '合成图 ' + i : title, tags: ['风景'], ignored: marker
  }));
  const records = {
    '/api/config': config,
    '/api/status': {
      onebot: { connected: false, everConnected: true }, usage: { runs: 0, totalTokens: 0 },
      orchestrator: { mode: 'observe', model: 'synthetic' }, runtime: config.runtime, ignored: marker
    },
    '/api/backup/status': {}, '/api/group-policy': { rows: [] }, '/api/maibot/status': {},
    '/api/providers': { providers: [] }, '/api/model-prices': { prices: [], current: null },
    '/api/persona-templates': { templates: [] }, '/api/vision/results': { scanning: false, results: {} },
    '/api/chats': { chats: [] }, '/api/sessions': { sessions: [] }, '/api/usage/stats': {},
    '/api/integrations/status': { services: [] }, '/api/auto-update/status': { enabled: false, status: 'disabled' },
    '/api/snowluma/version': {}, '/api/host': {}, '/api/health': {},
    '/api/plugins': { enabled: true, plugins: [], isolation: { supported: true, net: true } },
    '/api/plugins/index': { plugins: [], sources: [], skipped: [] },
    '/api/plugins/pending-count': { count: 0 }, '/api/plugins/pending': { pending: [] },
    '/api/assets/overview': { stickers: { total: stickers.length, enabled: true }, slang: { total: 1, active: true } },
    '/api/assets/stickers': { entries: stickers },
    '/api/assets/slang': { exists: true, entries: [{ id: 'constructor', content: title, meaning: '演示', status: 'candidate' }] },
    '/api/assets/identities': { exists: true, entries: [person] },
    '/api/assets/memory': { entries: [{ userId: '7001', chatKey: 'group:3001', impressions: [{ content: title }] }] },
    '/api/identity-pilot/status': {
      active: true, people: 1, incomingFriendRequest: { enabled: true }, friendProposal: { enabled: true, mode: 'triggered' }
    },
    '/api/identity-pilot/incoming-friend-requests': {
      requests: [{ id: 'foo/bar', userId: '7002', comment: title, status: 'pending', createdAt: stamp, ignored: marker }]
    },
    '/api/identity-pilot/friend-proposals': { proposals: [] },
    '/api/identity-pilot/friend-opportunities': { opportunities: [] },
    '/api/incidents': {
      status: { active: true }, incidents: [{
        id: 'row/1', state: 'open', severity: 'warning', lastAt: stamp, message: title.repeat(4), count: 2, ignored: marker
      }]
    }
  };
  const handlers = new Map();
  const unknown = new Set();
  const reads = [];
  const writes = [];
  const counts = { outside: 0, rejected: 0, errors: 0, leaks: 0 };
  page.on('console', event => { if (event.text().includes(marker)) counts.leaks++; });
  page.on('pageerror', () => { counts.errors++; });
  await page.addInitScript(() => {
    window.streams = [];
    window.EventSource = class extends EventTarget { constructor() { super(); window.streams.push(this); } };
  });
  await page.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (JSON.stringify([req.url(), req.headers(), req.postData()]).includes(marker)) counts.leaks++;
    if (url.origin !== origin) {
      counts.outside++;
      return route.abort();
    }
    const path = url.pathname;
    if (req.method() !== 'GET') {
      const key = req.method() + ' ' + path;
      if (!handlers.has(key)) {
        counts.rejected++;
        return route.fulfill({ status: 405, json: {} });
      }
      writes.push({ key, body: req.postDataJSON() });
      const handler = handlers.get(key);
      handlers.delete(key);
      return route.fulfill({ json: await handler() });
    }
    if (!path.startsWith('/api/')) return route.continue();
    if (!Object.hasOwn(records, path)) {
      unknown.add(path);
      return route.fulfill({ status: 404, json: {} });
    }
    reads.push(path);
    return route.fulfill({ json: records[path] });
  });
  return { reads, writes, handlers, records, counts, unknown };
}

async function sse(page, name, payload = {}) {
  await page.evaluate(([type, data]) => {
    window.streams[0].dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data) }));
  }, [name, payload]);
}

async function inspect(page, selector, stable = true) {
  return page.evaluate(async ({ selector, stable }) => {
    if (stable) {
      await document.fonts.ready;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const finite = document.getAnimations().filter(a => a.playState === 'running' &&
        Number.isFinite(a.effect?.getComputedTiming().endTime) && a.effect.getComputedTiming().endTime <= 1000);
      await Promise.allSettled(finite.map(a => a.finished));
    }
    const pane = document.querySelector('.view.active .asset-pane');
    const child = document.querySelector(selector);
    const box = child.getBoundingClientRect();
    return {
      overflow: document.documentElement.scrollWidth - window.innerWidth, pane: pane.clientWidth,
      scroll: child.scrollWidth - child.clientWidth, width: Math.round(box.width),
      cards: pane.querySelectorAll('.settings-card').length, visible: box.width > 0 && box.height > 0
    };
  }, { selector, stable });
}

async function tab(page, name) {
  await page.locator('#tabs .tab[data-tab="' + name + '"]').evaluate(el => el.click());
  await expect(page.locator('#view-' + name)).toHaveClass(/active/);
}

const firstEdit = '#asset-content .asset-sticker:first-child .asset-edit';
const firstDelete = '#asset-content .asset-sticker:first-child .asset-delete';
const batchRows = '#sticker-batch-list .sticker-batch-row';

async function saveAndDelete(page, probe) {
  const { reads, writes, handlers, records } = probe;
  const pane = page.locator('#asset-page');
  const start = reads.filter(p => p === '/api/assets/overview').length;
  await page.locator(firstEdit).click();
  const field = page.locator('#asset-sticker-desc');
  await expect(field).toHaveValue(title);
  await field.fill('第一张');
  await field.press('Tab');
  await expect(page.locator('#asset-sticker-note')).toBeFocused();
  const top = await pane.evaluate(el => { el.scrollTop = 125; return el.scrollTop; });
  expect(top).toBe(125);
  const pending = barrier();
  handlers.set('PUT /api/assets/stickers/one%2Ftwo', async () => {
    await pending.promise;
    records['/api/assets/stickers'].entries[0].desc = '第一张';
    return {};
  });
  try {
    await page.locator('#asset-editor-save').click();
    await expect.poll(() => writes.length).toBe(1);
    await expect(page.locator('#asset-editor-save')).toBeDisabled();
    await sse(page, 'asset-update');
    await expect(field).toHaveValue('第一张');
    expect(writes[0].body).toEqual({ desc: '第一张', localNote: '', tags: ['风景'], usage: '' });
  } finally { pending.release(); }
  await expect(field).toHaveCount(0);
  await expect(pane.locator('.asset-sticker-body strong').first()).toHaveText('第一张');
  expect(await pane.evaluate(el => el.scrollTop)).toBe(top);
  expect(reads.filter(p => p === '/api/assets/overview').length).toBe(start + 1);
  const card = await page.locator('.asset-sticker').nth(1).elementHandle();
  const other = barrier();
  handlers.set('DELETE /api/assets/stickers/one%2Ftwo', async () => {
    await other.promise;
    records['/api/assets/stickers'].entries.shift();
    records['/api/assets/overview'].stickers.total--;
    return {};
  });
  const payload = { action: 'delete', kind: 'stickers', id: 'one/two' };
  try {
    await page.locator(firstDelete).click();
    await page.locator('[data-confirm-accept]').click();
    await expect.poll(() => writes.length).toBe(2);
    await sse(page, 'asset-update', payload);
    await expect(page.locator('.asset-sticker')).toHaveCount(32);
    expect(writes[1].body).toEqual({ confirm: true });
  } finally { other.release(); }
  await expect(page.locator('.asset-sticker')).toHaveCount(31);
  await sse(page, 'asset-update', payload);
  await expect(page.locator('#asset-page .asset-summary-item strong').first()).toHaveText('31');
  expect(await card.evaluate(el => el.isConnected)).toBe(true);
  expect(reads.filter(p => p === '/api/assets/overview').length).toBe(start + 1);
}

async function batch(page, probe, full) {
  await page.locator('#asset-sticker-batch').click();
  await page.locator('#sticker-batch-files').setInputFiles(['a.png', 'b.png'].map(name => ({
    name, mimeType: 'image/png', buffer: Buffer.from(picture.split(',')[1], 'base64')
  })));
  const rows = page.locator(batchRows);
  await expect(rows).toHaveCount(2);
  const geometry = await inspect(page, batchRows);
  if (full) {
    const analysis = 'POST /api/assets/stickers/analyze';
    const second = barrier();
    probe.handlers.set(analysis, () => {
      probe.handlers.set(analysis, async () => {
        await second.promise;
        return { metadata: { desc: '未选' } };
      });
      return { metadata: { desc: '第一张' } };
    });
    try {
      await page.locator('#sticker-batch-analyze').click();
      await expect.poll(() => probe.writes.length).toBe(4);
      await expect(page.locator('#sticker-batch-progress')).toHaveJSProperty('value', 1);
      await expect(page.locator('#sticker-batch-progress')).toHaveJSProperty('max', 2);
    } finally { second.release(); }
    await expect(page.locator('#sticker-batch-progress')).toHaveJSProperty('value', 2);
    await rows.last().locator('[data-field=selected]').uncheck();
    await rows.first().locator('[data-field=tags]').fill('甲，乙');
    probe.handlers.set('POST /api/assets/stickers', () => ({}));
    await page.locator('#sticker-batch-import').click();
    await expect(rows).toHaveCount(0);
    expect(probe.writes[4].body).toEqual({
      desc: '第一张', tags: ['甲', '乙'], localNote: '', usage: '', imageDataUrl: picture
    });
  } else {
    await page.locator('#sticker-batch-cancel').click();
    await expect(rows).toHaveCount(0);
  }
  return geometry;
}

async function friendFlow(page, probe) {
  const remark = page.locator('#identity-incoming-friend-requests .incoming-friend-remark');
  await remark.fill('   说明   ');
  await page.locator('#identity-incoming-friend-requests [data-decision=reject]').click();
  await page.locator('[data-confirm-cancel]').click();
  await expect(page.locator('[data-confirm-cancel]')).toHaveCount(0);
  expect(probe.writes.length).toBe(5);
  probe.handlers.set('POST /api/identity-pilot/incoming-friend-requests/foo%2Fbar/decision', () => ({ note: '已处理合成样本' }));
  await page.locator('#identity-incoming-friend-requests [data-decision=approve]').click();
  await expect(page.locator('#friend-feature-save-result')).toHaveText('已处理合成样本');
  expect(probe.writes[5].body).toEqual({ decision: 'approve', remark: '说明' });
}

async function focusFlow(page, probe) {
  const input = page.locator('#identity-feature-query');
  await input.fill('甲乙');
  // Chromium may leave a selection after fill. Establish the caret before testing an SSE refresh.
  await input.press('End');
  await input.press('ArrowLeft');
  await expect(input).toBeFocused();
  const old = await input.elementHandle();
  expect(await old.evaluate(el => [el.selectionStart, el.selectionEnd])).toEqual([1, 1]);
  const updated = page.waitForResponse(r => r.url().includes('/api/assets/identities?'));
  await sse(page, 'identity-pilot-update');
  await updated;
  await inspect(page, '#identity-feature-people');
  expect(await old.evaluate(el => [el.isConnected, document.activeElement === el, el.selectionStart, el.selectionEnd]))
    .toEqual([true, true, 1, 1]);
  probe.records['/api/assets/identities'].entries[0].primaryName = '筛选后';
  await input.press('Enter');
  await expect(page.locator('#identity-feature-people')).toContainText('筛选后');
  await expect(input).toBeFocused();
  await expect(input).toHaveValue('甲乙');
  expect(await old.evaluate(el => el.isConnected)).toBe(false);
  expect(await input.evaluate(el => el.selectionStart)).toBe(2);
}

async function incidentFlow(page, probe) {
  const ack = page.locator('[data-incident-ack]');
  const pending = barrier();
  probe.handlers.set('POST /api/incidents/row%2F1/acknowledge', async () => {
    await pending.promise;
    probe.records['/api/incidents'].incidents[0].state = 'acknowledged';
    return {};
  });
  try {
    await ack.click();
    await expect.poll(() => probe.writes.length).toBe(7);
    await expect(ack).toBeDisabled();
    expect(probe.writes[6].body).toEqual({});
  } finally { pending.release(); }
  await expect(ack).toHaveCount(0);
  await expect(page.locator('[data-incident-resolve]')).toHaveCount(1);
}

for (const width of widths) {
  for (const theme of main.includes(width) ? ['light', 'dark'] : [width % 2 ? 'dark' : 'light']) {
    test('资产、好友、人物与告警 ' + width + ' ' + theme, async ({ page, baseURL }, info) => {
      const full = main.includes(width);
      const reduced = theme === 'light';
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme: theme, reducedMotion: reduced ? 'reduce' : 'no-preference' });
      const probe = await mock(page, new URL(baseURL).origin, theme);
      await page.goto('/');
      await expect(page.locator('#loading-overlay')).toHaveCount(0);
      await expect(page.locator('#overview-page')).toHaveAttribute('aria-busy', 'false');
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      expect(await page.evaluate(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches)).toBe(reduced);
      if (full) {
        if (reduced) {
          await switchTo(page, 'settings');
          await expect(page.locator('#cfg-temperature')).toHaveValue('0.7');
        } else {
          await switchTo(page, 'plugins');
          await expect(page.locator('#plugins-page [data-plugin-pane="catalog"]')).toHaveCount(1);
        }
      }
      await page.mouse.move(2, 2);
      await tab(page, 'assets');
      await expect(page.locator('#asset-content .asset-sticker')).toHaveCount(32);
      const grid = '#asset-content .asset-sticker-grid';
      const first = await inspect(page, grid, false);
      const assets = await inspect(page, grid);
      await expect(page.locator('#asset-page .asset-sticker-body strong').first()).toHaveAttribute('title', title);
      if (full) await saveAndDelete(page, probe);
      const modal = await batch(page, probe, full);
      await page.locator('.asset-kinds [data-asset-kind=slang]').click();
      const table = '#asset-content .asset-table-wrap';
      await expect(page.locator(table + ' tbody strong')).toHaveText(title);
      const slang = await inspect(page, table);
      await expect(page.locator(table + ' th.actions-col')).toHaveCSS('text-align', width <= 600 ? 'left' : 'right');
      await tab(page, 'friends');
      await expect(page.locator('#friend-manual-review')).toHaveCount(1);
      await expect(page.locator('#identity-incoming-friend-requests')).toContainText(title);
      const friend = await inspect(page, '#identity-incoming-friend-requests');
      if (full) await friendFlow(page, probe);
      await tab(page, 'identity');
      await expect(page.locator('#identity-feature-people')).toContainText(title);
      await expect(page.locator('#identity-feature-memories')).toContainText(title);
      const people = '#identity-feature-people .asset-table-wrap';
      const identity = await inspect(page, people);
      if (identity.scroll > 0) {
        expect(await page.locator(people).evaluate(el => { el.scrollLeft = el.scrollWidth; return el.scrollLeft; })).toBeGreaterThan(0);
      }
      if (full) await focusFlow(page, probe);
      await tab(page, 'incidents');
      await expect(page.locator('#incident-page .incident-table')).toContainText(title);
      await expect(page.locator('#incident-page')).toContainText('异常处理基础设施运行中');
      const incident = await inspect(page, '#incident-page .table-wrap');
      if (full) await incidentFlow(page, probe);
      const geometry = { assets, modal, slang, friend, identity, incident };
      for (const row of Object.values(geometry)) {
        expect(row.visible).toBe(true);
        expect(row.pane).toBeGreaterThan(0);
        expect(row.overflow).toBe(0);
      }
      expect(await page.evaluate(key => JSON.stringify([
        document.documentElement.outerHTML, window.localStorage, window.sessionStorage
      ]).includes(key), marker)).toBe(false);
      expect(await page.evaluate(() => window.streams.length)).toBe(1);
      expect([...probe.unknown]).toEqual([]);
      expect(probe.handlers.size).toBe(0);
      expect(probe.writes.length).toBe(full ? 7 : 0);
      expect(probe.counts).toEqual({ outside: 0, rejected: 0, errors: 0, leaks: 0 });
      await info.attach('features-first', {
        body: JSON.stringify({ featureFirst: true, width, theme, first }), contentType: 'application/json'
      });
      await info.attach('features-layout', {
        body: JSON.stringify({ features: true, width, theme, full, geometry, counts: probe.counts, writes: probe.writes.length }),
        contentType: 'application/json'
      });
    });
  }
}
