import { test, expect } from '@playwright/test';
import { collectPageErrors, login, switchTo } from './helpers.mjs';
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
  await expect(page.locator('.decision-summary')).toHaveCount(0);
});

test('表达统计区分旧记录、暂停、文字回退、实际语音和推荐表情', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const errors = collectPageErrors(page);
  const items = [
    { outcome: 'skipped' },
    { outcome: 'interaction' },
    { outcome: 'noreply', waterfall: { expression: { paused: true } } },
    { outcome: 'replied', waterfall: { expression: { voice: 'discussion' } } },
    { outcome: 'replied', waterfall: { expression: { voice: 'balance' } } },
    { outcome: 'replied', waterfall: { expression: { voice: 'limited' } } },
    { outcome: 'replied', waterfall: { expression: { voice: 'writing' } } },
    { outcome: 'replied', waterfall: { expression: { voice: 'hint', textFallback: true, stickers: true, candidates: 1 } } },
    { outcome: 'replied', waterfall: { expression: { voice: 'available', voiceSent: true, followIncomplete: true } } },
    { outcome: 'replied', waterfall: { expression: { voice: 'text', stickers: true, candidates: 2, matched: true, stickerSent: true } } }
  ];
  await page.route('**/api/chats/decisions?*', route => route.fulfill({ json: { decisions: items.map(item => ({ at: Date.now(), ...item })) } }));
  await login(page);
  await page.goto('/');
  await switchTo(page, 'chats');
  await page.locator('#chat-items [data-key="group:' + E2E_GROUP + '"]').click();
  await page.locator('#chat-decision-history > summary').click();
  const history = page.locator('#chat-decision-history');
  const summary = history.locator('.decision-summary');
  await expect(summary).toContainText('最近 10 轮中有 7 轮');
  for (const text of ['近期发过语音，先聊几轮文字', '本轮适合打字', '语音额度受限或合成中，暂用文字']) {
    await expect(history).toContainText(text);
  }
  await expect(history).toContainText('转述或讨论语音，本轮用文字');
  await expect(summary).toContainText('语音提示 1 轮 · 发出语音 1 轮 · 改发文字 1 轮');
  await expect(summary).toContainText('推荐表情 2 轮 · 采用推荐 1 轮');
  for (const label of ['按要求暂停', '已互动', '附言未完整确认', '按对方偏好暂停语音', '已发推荐表情']) {
    await expect(history).toContainText(label);
  }
  await expect(summary).toBeVisible();
  expect(await summary.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
  expect(errors).toEqual([]);
});
