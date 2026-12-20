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

test('总览按钮在手机、窄桌面和放大字体下完整可点', async ({ page }) => {
  await login(page);
  await page.goto('/');
  const actions = page.locator('.aichan-hero-actions');
  await expect(actions.locator('button')).toHaveCount(4);
  await expect(page.locator('#overview-refresh')).toHaveAccessibleName('刷新总览');
  for (const [width, zoom, sidebarPinned] of [
    [320, 1, false], [320, 1.3, false], [390, 0.8, false], [390, 1, false],
    [375, 1.2, false], [412, 1.3, false], [621, 1.3, false], [901, 1, false], [901, 1.3, true], [1280, 1.3, false]
  ]) {
    await page.setViewportSize({ width, height: 820 });
    await page.evaluate(async (pref) => {
      const { setAppearance } = await import('/app.js');
      setAppearance({ ...pref, accentPreset: 'lagoon', accent: '', noMotion: true });
    }, { zoom, sidebarPinned });
    const metrics = await actions.evaluate((el) => {
      const rows = {};
      const buttons = [...el.querySelectorAll('button')];
      const boxes = buttons.map((button) => button.getBoundingClientRect());
      for (const box of boxes) {
        const row = Math.round(box.top);
        rows[row] = (rows[row] || 0) + 1;
      }
      return {
        heights: boxes.map((box) => Math.round(box.height)),
        rows: Object.values(rows),
        overflow: buttons.some((btn) => btn.scrollWidth > btn.clientWidth + 1),
        covered: buttons.some((btn, i) => {
          const box = boxes[i];
          return !btn.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
        })
      };
    });
    const label = JSON.stringify({ width, zoom, sidebarPinned, metrics });
    expect(metrics.overflow || metrics.covered, label).toBe(false);
    expect([[4], [2, 2]], label).toContainEqual(metrics.rows);
    if (width <= 900) {
      expect(Math.min(...metrics.heights), label).toBeGreaterThanOrEqual(44);
      const refresh = page.locator('#overview-refresh');
      await expect.poll(() => refresh.evaluate((button) => {
        const time = button.getBoundingClientRect();
        const art = document.querySelector('.aichan-hero-art').getBoundingClientRect();
        return time.right <= art.left || time.bottom <= art.top;
      }), { message: label }).toBe(true);
    }
  }
});

test('实际按钮对比度覆盖所有配色和自定义色，侧栏独立配色和减弱动效仍有效', async ({ page }) => {
  await login(page);
  await page.goto('/');
  const cta = page.locator('[data-hero-tab="sessions"]');
  await expect(cta).toBeVisible();
  const failures = await cta.evaluate(async (button) => {
    const { setAppearance } = await import('/app.js');
    const { ACCENTS } = await import('/core/appearance.js');
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const lum = (color, base) => {
      for (const fill of [base, color]) {
        ctx.fillStyle = fill;
        ctx.fillRect(0, 0, 1, 1);
      }
      return Array.from(ctx.getImageData(0, 0, 1, 1).data.slice(0, 3))
        .map((n) => n / 255).map((v) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
        .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
    };
    const bad = [];
    const nav = document.querySelector('#tabs .tab.active .ico');
    const palette = [...ACCENTS.map(({ id }) => ({ accentPreset: id, accent: '' })),
      ...['#ffffff', '#000000', '#777777', '#ffff00', '#0f84bd'].map(accent => ({ accent }))];
    for (const mode of ['light', 'dark']) {
      for (const pref of palette) {
        setAppearance({ ...pref, mode, noMotion: true, scheme: 'default', accentScope: 'global' });
        const root = getComputedStyle(document.documentElement);
        const paper = root.getPropertyValue('--bg-2');
        const style = getComputedStyle(button);
        const check = (part, ink, bg) => {
          const ratio = (Math.max(ink, bg) + 0.05) / (Math.min(ink, bg) + 0.05);
          if (ratio < 4.5) bad.push({ mode, pref, part, ratio });
        };
        check('主按钮', lum(style.color, paper), lum(style.backgroundColor, paper));
        check('侧栏图标', lum(getComputedStyle(nav).color, paper), lum(root.getPropertyValue('--accent-side-soft'), paper));
      }
    }
    setAppearance({ accentPreset: 'lagoon', accent: '', mode: 'dark', accentScope: 'sidebar', noMotion: false, reduceMotion: true });
    return bad;
  });
  expect(failures).toEqual([]);
  await cta.hover();
  await expect(cta).toHaveCSS('transform', 'none');
  await expect(page.locator('html')).toHaveAttribute('data-accent-scope', 'sidebar');
  await expect(page.locator('html')).toHaveAttribute('data-motion', 'reduced');
});

test('手机可切换星喵配色、往返会话与归档，登录后总览只保留一个刷新入口', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 810 });
  await login(page);
  await page.goto('/');
  const refresh = page.locator('#overview-refresh');
  await expect(refresh).toBeVisible();
  await refresh.focus();
  await Promise.all([page.waitForResponse('**/api/health'), refresh.press('Enter')]);
  await expect(page.locator('#overview-page')).toHaveAttribute('aria-busy', 'false');
  await expect(refresh).toBeFocused();
  await expect(page.locator('.hero-refresh #overview-refresh')).toHaveCount(1);
  await page.locator('[data-hero-switch-theme]').click();
  await page.locator('#aichan-popover [data-aichan-pick="gemini"]').click();
  await expect.poll(() => page.evaluate(() => document.documentElement.style.getPropertyValue('--accent'))).toBe('#087571');
  await page.locator('[data-hero-tab="sessions"]').click();
  await expect(page.locator('#session-list [data-ac6-peer-tab="sessions"]')).toHaveAttribute('aria-selected', 'true');
  await page.locator('#session-list [data-ac6-peer-tab="chats"]').click();
  await expect(page.locator('#chat-list [data-ac6-peer-tab="chats"]')).toHaveAttribute('aria-selected', 'true');
  await page.locator('#chat-list [data-ac6-peer-tab="sessions"]').click();
  await expect(page.locator('#session-list')).toBeVisible();
});

test.describe('触屏控制台', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 810 } });

  test('星轨背景正常解码，会话搜索框在手机上保留安全字号', async ({ page }) => {
    await login(page);
    const orbit = page.waitForResponse('**/assets/orbit.svg');
    await page.goto('/');
    const response = await orbit;
    expect(response.ok()).toBeTruthy();
    expect(response.headers()['content-type']).toContain('image/svg+xml');
    await expect(page.locator('.horizon-orbit')).toHaveCSS('background-image', /orbit\.svg/);
    expect(await page.evaluate(async () => {
      const image = document.createElement('img');
      image.src = '/assets/orbit.svg';
      await image.decode();
      return image.naturalWidth > 0;
    })).toBeTruthy();
    await page.locator('[data-hero-tab="sessions"]').tap();
    const search = page.locator('#session-search');
    await expect(search).toHaveCSS('font-size', '16px');
    await search.tap();
    await expect(search).toBeFocused();
    await page.evaluate(async () => {
      const { setAppearance } = await import('/app.js');
      setAppearance({ zoom: 0.8, noMotion: true });
    });
    await expect(search).toHaveCSS('font-size', '20px');
  });
});

test('顶栏黑白切换按钮可即时切换明暗，星喵立绘正常加载且 320px 无横向溢出', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await login(page);
  await page.goto('/');
  const dn = page.locator('#aichan-daynight-btn');
  await expect(dn).toBeVisible();
  const before = await page.locator('html').getAttribute('data-theme');
  await dn.click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', before === 'dark' ? 'light' : 'dark');
  await dn.click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', before);

  const portraitOk = await page.locator('.aichan-hero-portrait').evaluate((img) => img.complete && img.naturalWidth > 200 && img.naturalHeight > 300);
  expect(portraitOk).toBe(true);

  await page.setViewportSize({ width: 320, height: 740 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
});
