/* global document, HTMLCanvasElement */
import { test, expect } from '@playwright/test';
import { login, switchTo } from './helpers.mjs';

for (const fallback of [false, true]) {
  test('星图 · 七天回放、暂停、筛选和实时恢复 · ' + (fallback ? '窄屏无 WebGL' : '桌面'), async ({ page }) => {
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));
    if (fallback) {
      await page.setViewportSize({ width: 390, height: 860 });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.addInitScript(() => {
        const get = HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext = function (type, options) {
          return type === 'webgl2' ? null : get.call(this, type, options);
        };
      });
    }
    await page.route('**/api/social-topology/status', (route) => route.fulfill({ json: {
      ok: true, settings: {}, stats: {}, constellation: [
        { uin: '10001', name: '小云', totalScore: 40, channels: ['like'], profileLikes: 2 },
        { uin: '10002', name: '夏日', totalScore: 30, channels: ['qzone'], qzoneFeeds: 1 }
      ],
      timeline: { start: 1800000000000, events: [
        { hour: 0, channel: 'like', uin: '10001', count: 2 },
        { hour: 167, channel: 'qzone', uin: '10002', count: 1 }
      ] }
    } }));
    const cards = [
      { id: 'snap_test', at: Date.now(), title: '<b>海风</b>', seekSec: 12, terms: ['企鹅'], mediaSource: 'local', sampled: 3 },
      { id: 'snap_cloud', at: Date.now() - 5000, title: '雪山', terms: ['Cloud'] }
    ];
    await page.route('**/api/social-topology/diary', (route) => {
      const { id } = route.request().postDataJSON();
      const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
      return route.fulfill({ json: { items: id ? cards.filter((c) => c.id === id).map((c) => ({ ...c, image })) : cards } });
    });
    await login(page);
    await page.goto('/');
    await switchTo(page, 'social');
    const panel = page.locator('.st6-timeline');
    const output = panel.locator('output');
    await expect(output).toContainText('共 3 条');
    await panel.locator('[data-play]').click();
    await expect(panel.locator('[data-play]')).toHaveText('暂停');
    await panel.locator('[data-play]').click();
    await panel.locator('input').press('Home');
    await expect(output).toContainText('2 条');
    await panel.locator('input').press('ArrowRight');
    await expect(output).toContainText('0 条');
    await panel.locator('[data-live]').click();
    await page.locator('[data-st6-filter="like"]').click();
    await expect(output).toContainText('共 2 条');
    await page.locator('[data-st6-filter="chat"]').click();
    await expect(panel.locator('input')).toBeDisabled();
    if (fallback) await expect(page.locator('.st6-bloom')).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1)).toBe(true);
    await page.locator('[data-st6-diary=""]').click();
    await expect(page.locator('.st6-diary-preview')).toContainText('<b>海风</b> · 第 12 秒 · 从 3 帧中精选 · 已在本机转写 · 企鹅');
    await expect(page.locator('.st6-diary-preview b')).toHaveCount(0);
    const search = page.getByRole('searchbox', { name: '搜索截图标题或关键词' });
    await search.fill('雪 ＣＬＯＵＤ');
    await expect(page.locator('.st6-diary-search output')).toHaveText('1 / 2 张');
    await expect(page.locator('.st6-diary-preview')).toContainText('雪山');
    await search.fill('企鹅 雪');
    await expect(page.locator('.st6-diary-preview')).toHaveText('没有匹配的截图');
    await expect(page.locator('.st6-diary-preview img')).toHaveCount(0);
    await page.locator('[data-diary-clear]').click();
    await expect(page.locator('.st6-diary-search output')).toHaveText('2 / 2 张');
    await expect(page.locator('.st6-diary-preview')).toContainText('企鹅');
    expect(errors).toEqual([]);
  });
}
