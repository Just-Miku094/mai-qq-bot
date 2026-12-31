/* global document, window, getComputedStyle, requestAnimationFrame */
import { test, expect } from '@playwright/test';
import { login, switchTo } from './helpers.mjs';

const widths = [320, 390, 420, 421, 560, 561, 600, 601, 720, 721, 760, 761, 900, 901, 1240, 1241, 1280, 1920];
const major = [320, 390, 1280, 1920];
const order = [
  'persona', 'chat', 'messageTypes', 'mute', 'allow', 'memory', 'api', 'search', 'asr', 'token-saver',
  'moments', 'qzone-interactions', 'reminders', 'life-feed', 'groupGame', 'time-control', 'experiments',
  'platform', 'onebot', 'mcp', 'knowledge', 'memes', 'moderation', 'appearance', 'desktop'
];
const reviewed = ['api', 'asr', 'moments'];
const marker = 'settings-test-canary';
const item = (page, id) => page.locator('#settings-sidebar .settings-menu-item[data-section="' + id + '"]');

async function fixtures(page, origin, theme) {
  await login(page);
  const cfg = await (await page.request.get('/api/config')).json();
  cfg.ui = { ...cfg.ui, theme };
  cfg.timeControl = {
    enabled: false,
    schedule: { mode: 'custom', windows: [{ days: [1, 5], start: '00:00', end: '24:00' }] },
    overrides: {}
  };
  const provider = {
    id: 'mock', displayName: '演示渠道', models: ['sample'],
    modelNames: { sample: '<b data-unsafe>长名称</b>' + '很长的模型名称'.repeat(10) },
    baseURL: 'https://settings.invalid/v1', hasKey: true
  };
  Object.assign(cfg.api, {
    provider: provider.id, model: 'sample', baseUrl: provider.baseURL,
    thinking: 'low', thinkingByService: {}, thinkingParams: { low: {}, medium: {}, high: {} }
  });
  const counts = { outside: 0, writes: 0, preview: 0, errors: 0, leaks: 0 };
  page.on('console', message => { if (message.text().includes(marker)) counts.leaks++; });
  page.on('pageerror', () => { counts.errors++; });
  await page.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) {
      counts.outside++;
      return route.abort();
    }
    if (url.href.includes(marker) || req.postData()?.includes(marker)) counts.leaks++;
    if (req.method() === 'POST' && url.pathname === '/api/config/preview') {
      counts.preview++;
      return route.fulfill({ json: {
        revision: 'mock-plan', ok: true, changedSections: ['api', marker],
        impacts: ['model', marker], warnings: [marker], ignored: marker
      } });
    }
    if (req.method() !== 'GET') {
      counts.writes++;
      return route.fulfill({ status: 405, json: {} });
    }
    if (url.pathname === '/api/config') return route.fulfill({ headers: { 'x-config-protection': 'scoped-v1', 'x-config-revision': 'mock-revision' }, json: cfg });
    if (url.pathname === '/api/providers') return route.fulfill({ json: { providers: [provider] } });
    return route.continue();
  });
  return counts;
}

async function navigate(page, section) {
  const link = item(page, section);
  await link.click();
  await expect(link).toHaveAttribute('aria-current', 'page');
  const form = page.locator('#settings-form');
  await expect(form).toHaveAttribute('data-section', section);
  if (section === 'time-control') {
    await expect(form.locator('#tc-mode')).toHaveValue('custom');
    await expect(form.locator('#tc-mode option[selected]')).toHaveAttribute('value', 'custom');
    await expect(form.locator('.tc-end')).toHaveValue('24:00');
    await expect(form.locator('.tc-days input:checked')).toHaveCount(2);
  }
  await expect(form.locator(':scope > .save-bar')).toHaveCount(1);
  await expect(form.locator(':scope > .save-bar:last-child #save-cfg-btn'))
    .toHaveText(reviewed.includes(section) ? '检查变更' : '保存设置');
}

async function sidebar(page) {
  const side = page.locator('#settings-sidebar');
  const query = side.locator('input#settings-search');
  const buttons = side.locator('.settings-menu-item');
  expect(await buttons.evaluateAll(nodes => nodes.map(n => n.dataset.section))).toEqual(order);
  await expect(side.locator('.settings-menu-group')).toHaveCount(5);
  await side.locator('[data-pc7-sf="core"]').click();
  await expect(side.locator('.settings-menu-item:not(.pc7-adv-hidden)')).toHaveCount(11);
  await query.fill('  TtS ');
  await expect(item(page, 'asr')).toBeVisible();
  await expect(item(page, 'api')).toBeHidden();
  await query.fill('见闻');
  await expect(item(page, 'life-feed')).toBeVisible();
  for (const text of ['rss', 'life-feed']) {
    await query.fill(text);
    await expect(side.locator('#settings-search-empty')).toBeVisible();
    await expect(side.locator('.settings-menu-item:visible')).toHaveCount(0);
  }
  await query.fill('');
  await side.locator('[data-pc7-sf="all"]').click();
  await expect(side.locator('.settings-menu-item:not(.pc7-adv-hidden):not([hidden])')).toHaveCount(25);
  await navigate(page, 'search');
  // 旧页在搜索分区已有两个同名 ID，保留全局首命中，不让测试选错标题。
  expect(await page.locator('[id="settings-search"]').evaluateAll(nodes => nodes.map(n => n.tagName))).toEqual(['INPUT', 'H3']);
  await expect(page.locator('#settings-form h3#settings-search')).toHaveText('搜索服务');
}

async function geometry(page) {
  return page.locator('#settings-form').evaluate(async form => {
    await document.fonts.ready;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const menu = document.querySelector('#settings-sidebar .settings-menu');
    const current = menu.querySelector('[aria-current="page"]');
    const button = form.querySelector('#save-cfg-btn');
    const bounds = button.getBoundingClientRect();
    const dock = document.querySelector('.ac6-bottom-dock')?.getBoundingClientRect();
    const r = current.getBoundingClientRect();
    const view = menu.getBoundingClientRect();
    return {
      menu: getComputedStyle(menu).flexDirection,
      revealed: r.left >= view.left - 1 && r.right <= view.right + 1,
      scrollable: menu.scrollWidth > menu.clientWidth + 1,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      inside: form.scrollWidth - form.clientWidth,
      obstructed: bounds.bottom > (dock?.height ? dock.top : window.innerHeight) + 1,
      clickable: button.contains(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2))
    };
  });
}

async function dialogsAndDraft(page) {
  const form = page.locator('#settings-form');
  const bar = form.locator(':scope > .save-bar');
  await expect(bar).toHaveAttribute('data-dirty', '0');
  await page.locator('#cfg-model-pick').click();
  const modal = page.locator('.model-modal');
  await expect(modal.locator('#mm-left .mm-prov')).toHaveText('演示渠道');
  await expect(modal.locator('#mm-right .mm-model')).toContainText('<b data-unsafe>');
  await expect(modal.locator('[data-unsafe]')).toHaveCount(0);
  await modal.locator('#mm-cancel').focus();
  await expect(modal.locator('#mm-cancel')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(modal).toHaveCount(0);
  const advanced = form.locator('#thinking-advanced');
  if (!await advanced.evaluate(d => d.open)) await advanced.locator('summary').click();
  await expect(advanced).toHaveJSProperty('open', true);
  const seg = form.locator('#thinking-seg');
  await expect(seg.locator('.seg-pill')).toHaveCount(1);
  const low = seg.locator('[data-v="low"]');
  await expect(low).toBeVisible();
  await low.focus();
  await expect(low).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(seg.locator('[data-v="medium"]')).toBeFocused();
  await expect(seg.locator('.seg-item.selected')).toHaveAttribute('data-v', 'medium');
  const field = form.locator('#cfg-temperature');
  await field.fill('0.43');
  await expect(bar).toHaveAttribute('data-dirty', '1');
  await item(page, 'api').click();
  await expect(field).toHaveValue('0.43');
  await expect(page.locator('[data-confirm-cancel]')).toHaveCount(0);
  await form.locator('#save-cfg-btn').click();
  await expect(page.locator('#cfg-review-cancel')).toBeFocused();
  await expect(page.locator('#cfg-review')).not.toContainText(marker);
  await page.keyboard.press('Escape');
  await expect(page.locator('#cfg-review')).toHaveCount(0);
  await item(page, 'chat').click();
  await page.locator('[data-confirm-cancel]').click();
  await expect(page.locator('[data-confirm-cancel]')).toHaveCount(0);
  await expect(field).toHaveValue('0.43');
  await item(page, 'chat').click();
  await page.locator('[data-confirm-accept]').click();
  await expect(page.locator('[data-confirm-accept]')).toHaveCount(0);
  await expect(form).toHaveAttribute('data-section', 'chat');
  await expect(bar).toHaveAttribute('data-dirty', '0');
  await expect(form).toHaveJSProperty('scrollTop', 0);
}

for (const width of widths) {
  for (const theme of major.includes(width) ? ['light', 'dark'] : [width % 2 ? 'dark' : 'light']) {
    test('设置页布局与导航 ' + width + ' ' + theme, async ({ page, baseURL }, info) => {
      const reduced = theme === 'light';
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme: theme, reducedMotion: reduced ? 'reduce' : 'no-preference' });
      const counts = await fixtures(page, new URL(baseURL).origin, theme);
      await page.goto('/');
      await switchTo(page, 'settings');
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      expect(await page.evaluate(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches)).toBe(reduced);
      await sidebar(page);
      const full = major.includes(width);
      const sections = full ? order : ['desktop'];
      for (const section of sections) await navigate(page, section);
      const desktop = await geometry(page);
      await navigate(page, 'api');
      const api = await geometry(page);
      for (const result of [desktop, api]) {
        expect(result.menu).toBe(width <= 900 ? 'row' : 'column');
        expect(result.scrollable).toBe(width <= 900);
        expect(result.overflow).toBe(0);
        expect(result.inside).toBeLessThanOrEqual(1);
        expect(result.obstructed).toBe(false);
        expect(result.clickable).toBe(true);
        if (result.scrollable) expect(result.revealed).toBe(true);
      }
      if (full) await dialogsAndDraft(page);
      expect(await page.evaluate(key => [document.body.innerHTML, window.localStorage, window.sessionStorage]
        .some(x => JSON.stringify(x).includes(key)), marker)).toBe(false);
      expect(counts).toEqual({ outside: 0, writes: 0, preview: Number(full), errors: 0, leaks: 0 });
      await info.attach('settings-layout', {
        body: JSON.stringify({ width, theme, full, desktop, api, counts }), contentType: 'application/json'
      });
    });
  }
}
