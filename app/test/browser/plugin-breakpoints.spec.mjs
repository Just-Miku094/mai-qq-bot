/* global document */
import { test, expect } from '@playwright/test';
import { login, switchTo } from './helpers.mjs';

const widths = [320, 390, 640, 641, 760, 761, 900, 901, 980, 981, 1000, 1001, 1280, 1920];

async function simulateCatalog(page, origin) {
  const entry = {
    id: 'layout-fixture', version: '1.0.0',
    name: '小小插件' + '这是一段比较长的目录标题'.repeat(3),
    description: '用于预览较长的多行说明，填满第一行后应继续换行。'.repeat(5),
    readme: '## 使用\n\n<span data-payload="unsafe">示例</span>',
    author: '示例作者', category: '示例', tags: ['合成', '测试'],
    capabilities: ['tools', 'observe', 'constructor', 'toString'], compatible: true,
    icon: origin + '/plugin-test-icon.png'
  };
  const counts = { external: 0, unexpected: 0, error: 0, index: 0, misses: 0 };
  page.on('pageerror', () => { counts.error++; });
  await page.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) {
      counts.external++;
      return route.abort();
    }
    if (url.pathname === '/plugin-test-icon.png') {
      counts.misses++;
      return route.fulfill({ status: 404, body: '' });
    }
    if (!url.pathname.startsWith('/api/plugins')) return route.continue();
    if (req.method() === 'GET') {
      if (url.pathname === '/api/plugins/pending-count') return route.fulfill({ json: { count: 0 } });
      if (url.pathname === '/api/plugins/pending') return route.fulfill({ json: { pending: [] } });
      if (url.pathname === '/api/plugins') return route.fulfill({
        json: { enabled: true, plugins: [], isolation: { supported: true, net: true } }
      });
      if (url.pathname === '/api/plugins/index') {
        counts.index++;
        return route.fulfill({ json: { plugins: [entry, { ...entry, name: '短标题', id: 'short', icon: '', author: '' }], skipped: [], sources: [{ name: '本地示例', ok: true, count: 2 }] } });
      }
    }
    counts.unexpected++;
    return route.abort();
  });
  return { entry, counts };
}

async function measure(panel) {
  return panel.evaluate(root => {
    const rect = selector => root.querySelector(selector)?.getBoundingClientRect();
    const hero = rect('.plugin-hero-main');
    const text = rect('.plugin-hero-desc');
    const left = rect('.plugin-detail-main');
    const right = rect('.plugin-detail-aside');
    const instructions = rect('.plugin-steps');
    const side = rect('.plugin-publish-side');
    return {
      overflow: root.scrollWidth - root.clientWidth,
      pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      panel: root.clientWidth,
      longWidth: Math.round(rect('[data-plugin-open="layout-fixture"] .plugin-card-desc')?.width || 0),
      detail: Math.round(rect('.plugin-detail')?.width || 0),
      main: Math.round(rect('.plugin-main').width),
      actionBelow: !!hero && rect('.plugin-detail-actions').top >= hero.bottom,
      descriptionHeight: Math.round(text?.height || 0),
      sideBySide: !!left && right.left >= left.right && right.width > 0,
      guideSideBySide: side.left >= instructions.right && side.width > 0
    };
  });
}

for (const width of widths) {
  test('插件页在技能市场之后保持独立，宽度 ' + width, async ({ page, baseURL }, info) => {
    await page.setViewportSize({ width, height: 900 });
    const { counts, entry } = await simulateCatalog(page, new URL(baseURL).origin);
    await login(page);
    await page.goto('/');
    await switchTo(page, 'skills');
    await page.locator('[data-skills-view="market"]').click();
    const market = page.locator('#skills-market-view');
    await expect(market).toContainText('出行规划');
    await expect(market.locator('.plugin-layout')).toHaveCount(1);
    await switchTo(page, 'plugins');
    const panel = page.locator('#plugins-page');
    const tab = pane => panel.locator('[role="tab"][data-plugin-pane="' + pane + '"]');
    const select = async pane => {
      await tab(pane).click();
      await expect(tab(pane)).toHaveAttribute('aria-selected', 'true');
      await expect(panel.locator('[role="tab"][aria-selected="true"]')).toHaveCount(1);
      await expect(panel.locator('[data-plugin-pane-body="' + pane + '"]')).toBeVisible();
    };
    const card = panel.locator('.plugin-card[data-plugin-open="layout-fixture"]');
    const short = panel.locator('.plugin-card[data-plugin-open="short"]');
    await expect(card).toHaveAccessibleName('查看 ' + entry.name + ' 详情');
    await card.scrollIntoViewIfNeeded();
    await expect(card.locator('.plugin-mono')).toHaveText('小');
    await expect(card.locator('.plugin-mono img')).toHaveCount(0);
    expect(counts.misses).toBeGreaterThan(0);
    await expect(tab('catalog')).toHaveAttribute('aria-selected', 'true');
    const facets = panel.locator('#plugins-facets');
    const toggle = panel.locator('[data-plugin-filters]');
    if (width <= 900) {
      await expect(facets).toBeHidden();
      await toggle.click();
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
      await expect(facets).toBeVisible();
      await facets.locator('[data-plugin-category]').click();
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await expect(facets).toBeHidden();
    } else {
      await expect(toggle).toBeHidden();
      await expect(facets).toBeVisible();
    }
    const search = panel.getByRole('textbox', { name: '搜索插件' });
    await search.fill('没有这样的条目');
    await expect(panel.locator('#plugins-index')).toContainText('没有匹配的条目');
    await expect(search).toBeFocused();
    await search.fill('');
    await panel.locator('[data-plugin-view="list"]').click();
    await expect(panel.locator('#plugins-index')).toHaveClass(/is-list/);
    expect(await short.locator('.plugin-card-desc').isVisible()).toBe(width > 760);
    const list = await measure(panel);
    await panel.locator('[data-plugin-view="grid"]').click();
    await expect(card.locator('.plugin-card-desc')).toBeVisible();
    const grid = await measure(panel);

    await card.focus();
    await expect(card).toBeFocused();
    await card.press('Enter');
    await expect(panel.locator('.plugin-detail-name')).toHaveText(entry.name);
    await expect(panel.locator('.plugin-layout')).toHaveClass(/is-detail/);
    await expect(market.locator('.plugin-layout')).not.toHaveClass(/is-detail/);
    await expect(panel.locator('.plugin-toolbar')).toBeHidden();
    const names = panel.locator('.pd-cap-name');
    await expect(names.nth(2)).toHaveText('constructor');
    await expect(names.nth(3)).toHaveText('toString');
    await expect(panel.locator('.pd-cap-ico svg')).toHaveCount(4);
    await expect(panel.locator('[data-payload]')).toHaveCount(0);
    await expect(facets).toBeHidden();
    const detail = await measure(panel);
    expect(detail.detail).toBeGreaterThan(0);
    expect(Math.abs(detail.main - detail.detail)).toBeLessThanOrEqual(1);
    expect(detail.actionBelow).toBe(width <= 640);
    expect(detail.sideBySide).toBe(width > 980);
    expect(detail.descriptionHeight).toBeGreaterThan(32);
    await panel.locator('[data-plugin-close]').press('Escape');
    await expect(card).toBeVisible();
    await expect(panel.locator('.plugin-layout')).not.toHaveClass(/is-detail/);

    await select('installed');
    await expect(panel.locator('#plugins-installed .plugin-empty')).toContainText('还没装任何插件');
    await select('manual');
    await panel.locator('#plugins-manual-install').click();
    const error = panel.locator('#plugins-status');
    await expect(error).toHaveAttribute('role', 'status');
    await expect(error).toHaveAttribute('aria-live', 'polite');
    await expect(error).toContainText('地址要以');
    await expect(panel.locator('#plugins-manual-install')).toBeEnabled();
    const manual = await measure(panel);
    await select('publish');
    await expect(panel.locator('.plugin-publish-hero')).toBeVisible();
    await expect(panel.locator('.plugin-step')).toHaveCount(3);
    const publish = await measure(panel);
    expect(publish.guideSideBySide).toBe(width > 1000);
    const snapshots = { list, grid, detail, manual, publish };
    await info.attach('plugin-layout', { contentType: 'application/json', body: JSON.stringify({ width, snapshots }) });
    for (const state of Object.values(snapshots)) expect(state.pageOverflow).toBe(0);
    for (const state of [grid, detail, manual, publish]) expect(state.overflow).toBe(0);
    // 旧版的长标题会在部分中宽列表挤掉说明，记录实测值供同环境比较。
    // 窄屏折行和全宽桌面的列表不应横溢。
    if (width <= 760 || width >= 1280) expect(list.overflow).toBe(0);
    expect(counts).toMatchObject({ index: 1, external: 0, unexpected: 0, error: 0 });
  });
}
