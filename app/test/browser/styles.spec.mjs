/* global CSS, document, getComputedStyle */
import { test, expect } from '@playwright/test';
import { login, switchTo } from './helpers.mjs';
import { stylePaths } from '../helpers/console-css.mjs';

test('控制台加载完整样式，深浅色的状态提示都保持可读', async ({ page }) => {
  await login(page);
  await page.goto('/');
  await expect(page.locator('#view-overview.active')).toBeVisible();
  const loaded = await page.evaluate(() => [...document.styleSheets]
    .filter((sheet) => sheet.href && sheet.cssRules.length)
    .map((sheet) => new URL(sheet.href).pathname.slice(1)));
  expect(loaded).toEqual(stylePaths);
  for (const theme of ['light', 'dark']) {
    const contrast = await page.evaluate((mode) => {
      document.documentElement.dataset.theme = mode;
      const { color, backgroundColor } = getComputedStyle(document.querySelector('#banner'));
      const luminance = (rgb) => rgb.match(/\d+/g).slice(0, 3).map((n) => Number(n) / 255)
        .map((v) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
        .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
      const [a, b] = [color, backgroundColor].map(luminance).sort((x, y) => x - y);
      return (b + 0.05) / (a + 0.05);
    }, theme);
    expect(contrast).toBeGreaterThanOrEqual(4.5);
  }
});

for (const fallback of [false, true]) {
  test('进度条、标线和配色实时更新 · ' + (fallback ? '兼容模式' : '浏览器默认'), async ({ page }) => {
    if (fallback) await page.addInitScript(() => {
      const supports = CSS.supports.bind(CSS);
      CSS.supports = (...args) => !String(args[1]).includes('attr(data-n ') && supports(...args);
    });
    await login(page);
    await page.goto('/');
    await expect(page.locator('#view-overview.active')).toBeVisible();
    await page.evaluate(() => {
      const frame = document.createElement('div');
      Object.assign(frame.style, { position: 'fixed', width: '200px', height: '100px' });
      frame.innerHTML = '<div id="test-meter" data-meter-pct="37.5" data-meter-height="70" data-meter-offset="25" data-tile-hue="75" data-paint="#0088aa"></div>';
      frame.firstChild.style.position = 'absolute';
      document.body.appendChild(frame);
    });
    const meter = page.locator('#test-meter');
    await expect(meter).toHaveCSS('width', '75px');
    await expect(meter).toHaveCSS('height', '70px');
    await expect(meter).toHaveCSS('left', '50px');
    await expect(meter).toHaveCSS('background-color', 'rgb(0, 136, 170)');
    expect(await meter.evaluate((el) => Number(getComputedStyle(el).getPropertyValue('--tile-h')))).toBe(75);
    await meter.evaluate((el) => Object.assign(el.dataset, { meterPct: '120', meterOffset: '-30', paint: '#ffaa00' }));
    await expect(meter).toHaveCSS('width', '200px');
    await expect(meter).toHaveCSS('left', '0px');
    await expect(meter).toHaveCSS('background-color', 'rgb(255, 170, 0)');
    if (fallback) {
      expect(await meter.evaluate((el) => el.style.getPropertyValue('--meter-pct'))).toBe('120');
      await meter.evaluate((el) => {
        el.dataset.meterPct = 'invalid';
        delete el.dataset.paint;
      });
      await expect.poll(() => meter.evaluate((el) => [el.style.getPropertyValue('--meter-pct'),
        el.style.getPropertyValue('--swatch-color')])).toEqual(['', '']);
    }
  });
}

test('窄屏下保留预算框宽度，转写模式切换同步显隐，强调色跟随输入', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page);
  await page.goto('/');
  await switchTo(page, 'settings');
  await expect(page.locator('#cfg-budget-daily')).toHaveCSS('width', '120px');
  await page.click('.settings-menu-item[data-section="asr"]');
  for (const mode of ['local', 'api']) {
    await page.selectOption('#cfg-asr-mode', mode);
    await expect(page.locator('#asr-local-mode')).toBeVisible({ visible: mode === 'local' });
    await expect(page.locator('#asr-api-mode')).toBeVisible({ visible: mode === 'api' });
  }
  await page.click('.settings-menu-item[data-section="appearance"]');
  await page.getByRole('button', { name: '确认', exact: true }).click();
  await page.fill('#cfg-accent', '#156abc');
  await expect(page.locator('.swatch-custom')).toHaveCSS('background-color', 'rgb(21, 106, 188)');
  await page.locator('#appearance-presets [data-preset]').first().click();
  await expect(page.locator('.swatch-custom')).not.toHaveAttribute('data-paint');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test('桌面总览的运行模式按钮不会被看板娘盖住', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 860 });
  await login(page);
  await page.goto('/');
  const figure = page.locator('#aichan-dock .aichan-figure-wrap');
  const action = page.getByRole('button', { name: '去切换', exact: true });
  await expect(figure).toBeVisible();
  await expect(action).toBeVisible();
  await expect.poll(async () => {
    const [button, dock] = await Promise.all([action.boundingBox(), figure.boundingBox()]);
    return button && dock && button.x + button.width <= dock.x;
  }).toBe(true);
  await action.click();
  await expect(page.locator('#view-control')).toHaveClass(/active/);
});
