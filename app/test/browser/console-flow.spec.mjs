/* global document, getComputedStyle, requestAnimationFrame */
import { test, expect } from '@playwright/test';
import { collectPageErrors, login, switchTo } from './helpers.mjs';

// 常规冒烟在减少动效下执行。这里也走有入场、离场和连续打断的真实路径。
test.use({ reducedMotion: 'no-preference' });

async function openConsole(page, width = 1280, height = 800) {
  await page.setViewportSize({ width, height });
  await login(page);
  await page.goto('/');
  await expect(page.locator('#overview-page[data-ready="1"] .aichan-hero')).toBeVisible();
}

async function search(page, query) {
  await page.keyboard.press('Control+k');
  const input = page.locator('#aichan-cmdk-input');
  await expect(input).toBeFocused();
  await input.fill(query);
  return input;
}

test('侧栏覆盖展开，选页后让出设置栏。连点只保留最后一页可操作', async ({ page }) => {
  const errors = collectPageErrors(page);
  await openConsole(page);
  const bounds = await page.locator('#layout').boundingBox();
  const footer = await page.locator('#sidebar .side-foot').boundingBox();
  await page.locator('#tabs [data-tab="overview"]').hover();
  await expect(page.locator('#sidebar')).toHaveAttribute('data-side-open', '1');
  await expect.poll(async () => (await page.locator('#sidebar').boundingBox()).width).toBeGreaterThan(190);
  expect((await page.locator('#layout').boundingBox()).width).toBe(bounds.width);
  expect((await page.locator('#sidebar .side-foot').boundingBox()).height).toBe(footer.height);
  await switchTo(page, 'settings');
  await expect(page.locator('#sidebar')).not.toHaveAttribute('data-side-open', '1');
  const steps = await page.evaluate(async () => {
    const log = [];
    for (const name of ['overview', 'sessions', 'overview', 'sessions']) {
      document.querySelector('#tabs [data-tab="' + name + '"]').click();
      const current = document.querySelector('#layout > .view.active');
      log.push([current.id, current.inert, document.querySelector('#layout').dataset.travel]);
      await new Promise(resolve => requestAnimationFrame(resolve));
    }
    return log;
  });
  expect(steps.map(step => step[2])).toEqual(['back', 'forward', 'back', 'forward']);
  expect(steps.every(step => !step[1])).toBeTruthy();
  await expect(page.locator('#layout > .view:not([inert])')).toHaveCount(1);
  await expect(page.locator('#layout > .view:not(.active):visible')).toHaveCount(0);
  await page.locator('#session-search').fill('empty-result');
  await expect(page.locator('#session-items .list-placeholder')).toContainText('没有匹配');
  expect(errors).toEqual([]);
});

test('刷新总览保留原有星轨和内容，慢响应不会覆盖新结果', async ({ page }) => {
  await openConsole(page);
  const panel = page.locator('#overview-page');
  const hero = await panel.locator('.aichan-hero').elementHandle();
  const themeBtn = await panel.locator('[data-hero-switch-theme]').elementHandle();
  await themeBtn.focus();
  expect(await themeBtn.evaluate(el => el.isConnected && document.activeElement === el)).toBe(true);
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  await page.route('**/api/health', async route => {
    await wait;
    await route.fulfill({ json: {} });
  }, { times: 1 });
  const pending = page.waitForRequest('**/api/health');
  await page.locator('#overview-refresh').click();
  await pending;
  try {
    await expect(panel).toHaveAttribute('aria-busy', 'true');
    await expect(panel.locator('.overview-loading')).toHaveCount(0);
    await expect(panel.locator('#overview-refresh')).toBeDisabled();
    await page.locator('#tabs [data-tab="overview"]').evaluate(el => el.click());
    await expect(panel).toHaveAttribute('aria-busy', 'false');
  } finally {
    release();
  }
  await expect(panel.locator('.aichan-hero')).toHaveCount(1);
  expect(await hero.evaluate(el => el.isConnected)).toBeTruthy();
  await expect(panel.locator('#overview-refresh')).toBeEnabled();
});

test('快捷搜索有键盘跟随，中文组词不会误跳，Esc 归还焦点', async ({ page }) => {
  await openConsole(page);
  const button = page.locator('#aichan-cmdk-btn');
  await button.focus();
  const input = await search(page, '');
  await input.press('ArrowUp');
  const list = page.locator('#aichan-cmdk-list');
  const picked = list.locator('[aria-selected="true"]');
  await expect(picked).toBeInViewport({ ratio: .9 });
  expect(await input.getAttribute('aria-activedescendant')).toBe(await picked.getAttribute('id'));
  expect(await list.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true });
  await expect(input).toBeFocused();
  await input.press('Tab');
  await expect(page.locator('#aichan-cmdk-modal .cmdk-close')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(input).toBeFocused();
  await input.press('Escape');
  await expect(button).toBeFocused();
  await expect(page.locator('#aichan-cmdk-modal')).toBeHidden();
});

test('语音入口到达回复设置，跳转前可以取消并保留草稿', async ({ page }) => {
  await openConsole(page);
  const input = await search(page, 'tts');
  await input.press('Enter');
  await expect(page.locator('#settings-tts')).toBeInViewport();
  await expect(page.locator('#settings-sidebar .settings-menu-item.active')).toHaveAttribute('data-section', 'asr');
  const field = page.locator('#cfg-tts-model');
  await field.fill('unsaved-example');
  await (await search(page, '聊天设置')).press('Enter');
  await page.locator('[data-confirm-cancel]').click();
  await expect(field).toHaveValue('unsaved-example');
  await expect(page.locator('#settings-form')).toHaveAttribute('data-section', 'asr');
});

test('手机底栏保留节点，下拉抽屉可撤回或关闭，切换弹层只留下一个', async ({ page }) => {
  await openConsole(page, 390, 844);
  const more = page.locator('[data-ac6-dock="__more__"]');
  const original = await more.elementHandle();
  const sheet = page.locator('#ac6-nav-sheet');
  await more.click();
  await expect(sheet).toBeVisible();
  await expect(more).toHaveAttribute('aria-expanded', 'true');
  const head = sheet.locator('.ac6-sheet-head');
  await head.hover();
  const box = await head.boundingBox();
  const pull = async dy => {
    const x = box.x + 26;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y + dy, { steps: 4 });
    await expect(sheet).toHaveAttribute('data-dragging', '1');
    await page.mouse.up();
    await expect(sheet).not.toHaveAttribute('data-dragging', '1');
  };
  await pull(16);
  await expect(sheet).toBeVisible();
  await head.hover();
  await pull(130);
  await expect(sheet).toBeHidden();
  await expect(more).toBeFocused();
  await more.click();
  await search(page, '聊天');
  await expect(sheet).toBeHidden();
  await expect(page.locator('#ac6-sheet-backdrop')).toBeHidden();
  await page.locator('#aichan-cmdk-modal .cmdk-close').click();
  await expect(page.locator('#aichan-cmdk-modal')).toBeHidden();
  expect(await original.evaluate(el => el.isConnected)).toBeTruthy();
  await page.locator('[data-ac6-dock="sessions"]').click();
  await expect(page.locator('#ac6-bottom-dock')).toHaveAttribute('data-selected', '1');
  await expect(page.locator('#ac6-bottom-dock .is-on')).toHaveCount(1);
  await page.locator('#ac6-mob-title-btn').click();
  await expect(page.locator('#ac6-status-sheet')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#ac6-mob-title-btn')).toBeFocused();
});

test('平板单栏会话详情出错能返回原位置，再选同一条可以重试', async ({ page }) => {
  const sessions = Array.from({ length: 32 }, (_, i) => ({
    id: 'demo-' + i, chatKey: 'group:101', status: 'done', trigger: '示例 ' + i, startedAt: Date.now() - i * 1000
  }));
  let tries = 0;
  await page.route('**/api/sessions?*', route => route.fulfill({ json: { sessions } }));
  await page.route('**/api/sessions/demo-17', route => {
    tries++;
    return route.fulfill({ status: 503, json: { error: '模拟临时错误' } });
  });
  await openConsole(page, 700, 800);
  await page.locator('[data-ac6-dock="sessions"]').click();
  const item = page.locator('#session-items [data-id="demo-17"]');
  // 自动滚动定位可能在点击前调整视口。取实际按下的位置，比较返回后的同一滚动容器。
  await item.evaluate(el => {
    el.scrollIntoView({ block: 'center', behavior: 'instant' });
    el.addEventListener('pointerdown', () => {
      const list = el.closest('#session-list');
      list.dataset.atPress = String(list.scrollTop);
    });
  });
  const list = page.locator('#session-list');
  for (let i = 1; i <= 2; i++) {
    await item.click();
    const pos = Number(await list.getAttribute('data-at-press'));
    expect(pos).toBeGreaterThan(0);
    await expect(page.locator('#session-detail')).toContainText('加载失败');
    await page.locator('#session-mobile-back').click();
    await expect(item).toBeInViewport();
    expect(await list.evaluate(el => el.scrollTop)).toBe(pos);
    expect(tries).toBe(i);
  }
});

test('手机宽表独立滚动，模型行的删除按钮完整可见', async ({ page }) => {
  await openConsole(page, 320, 660);
  await switchTo(page, 'usage');
  await expect(page.locator('#usage-page .usage-head')).toBeVisible();
  for (const width of [320, 390, 700]) {
    await page.setViewportSize({ width, height: 740 });
    const pane = page.locator('#usage-page');
    await expect.poll(() => pane.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  }
  await page.setViewportSize({ width: 320, height: 660 });
  await switchTo(page, 'settings');
  await page.locator('.settings-menu-item[data-section="api"]').click();
  const row = page.locator('#settings-form .model-rows-table').first();
  await expect(row).toBeAttached();
  expect(await row.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
});

test('小屏和横屏保持按钮可达，减少动效和关闭动效都不跑切页过渡', async ({ page }) => {
  await openConsole(page, 320, 650);
  for (const [width, height] of [[320, 650], [740, 360], [901, 640], [1100, 740]]) {
    await page.setViewportSize({ width, height });
    const hero = page.locator('#overview-page .aichan-hero');
    await expect(hero).toBeVisible();
    expect(await hero.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  }
  const normal = await page.locator('#view-overview').evaluate(el => getComputedStyle(el).transitionProperty);
  expect(normal).toContain('translate');
  for (const mode of ['reduced', 'off', 'system']) {
    if (mode === 'system') await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.evaluate(m => {
      if (m === 'system') delete document.documentElement.dataset.motion;
      else document.documentElement.dataset.motion = m;
      document.querySelector('#tabs .tab[data-tab="sessions"]').click();
      document.querySelector('#tabs .tab[data-tab="overview"]').click();
    }, mode);
    expect(await page.locator('#view-overview').evaluate(el =>
      el.getAnimations().some(a => a.effect.getTiming().duration > 1))).toBe(false);
    await expect(page.locator('#view-sessions')).toBeHidden();
  }
});
