import { test, expect } from '@playwright/test';
import { login, switchTo } from './helpers.mjs';
import { E2E_GROUP } from './constants.mjs';

test('存档的瀑布图兼容旧记录，展示权重、缓存、发送和失败耗时', async ({ page }) => {
  await page.route('**/api/chats/decisions?*', (route) => route.fulfill({ json: { decisions: [
    { at: Date.now(), reason: '旧快照', outcome: 'skipped' },
    { at: Date.now(), reason: '已唤醒', outcome: 'replied', waterfall: {
      id: 'abc12345', total: 2210, weights: { focus: 0.62, probability: 42 }, pool: [1, 2], session: [1, 1],
      spans: [{ phase: 'debounce', offset: 0, ms: 220 }, { phase: 'model', offset: 250, ms: 1650 },
        { phase: 'tool', offset: 1900, ms: 50, failed: true }, { phase: 'text', offset: 1970, ms: 240 }]
    } }
  ] } }));
  await login(page);
  await page.goto('/');
  await switchTo(page, 'chats');
  await page.locator('#chat-items [data-key="group:' + E2E_GROUP + '"]').click();
  await page.locator('#chat-decision-history > summary').click();
  const panel = page.locator('.decision-trace');
  await panel.locator('summary').click();
  await expect(panel).toContainText('专注度 0.62');
  await expect(panel).toContainText('ACP 温驻 1/2');
  await expect(panel.locator('.decision-span svg')).toHaveCount(4);
  await expect(panel.locator('.failed')).toContainText('工具调用 失败');
  await expect(page.locator('#chat-decision-history')).toContainText('旧快照');
});
