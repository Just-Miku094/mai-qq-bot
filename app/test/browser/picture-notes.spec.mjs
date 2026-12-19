/* global document, innerWidth */
import { expect, test } from '@playwright/test';
import { login, switchTo } from './helpers.mjs';

for (const width of [390, 1440]) {
  test('存档中的看图笔记可以展开并按纯文字显示 · ' + width, async ({ page }) => {
    await page.setViewportSize({ width, height: 870 });
    await login(page);
    await page.route('**/api/chats/*/messages*', async route => {
      const original = await route.fetch();
      const value = await original.json();
      const row = value.messages.find(x => !x.self);
      if (row) {
        row.eventKind = 'message';
        row.text = '[图片]';
        row.pictureNote = { topic: '模型船', detail: '两张帆 <b>蓝白</b>', labels: ['细节', '船身'] };
      }
      await route.fulfill({ response: original, json: value });
    });
    await page.goto('/');
    await switchTo(page, 'chats');
    const item = page.locator('#chat-items .chat-item').first();
    await expect(item).toBeVisible();
    await item.click();
    const note = page.locator('.chat-picture-note').first();
    await expect(note).toBeVisible();
    await expect(note.locator('p')).not.toBeVisible();
    await note.locator('summary').click();
    await expect(note.locator('p')).toBeVisible();
    await expect(note.locator('p')).toHaveText('两张帆 <b>蓝白</b>');
    await expect(note.locator('b')).toHaveCount(0);
    await expect(note.locator('li')).toHaveCount(2);
    await expect(note.locator('small')).toContainText('可能有误');
    await note.locator('summary').press('Enter');
    await expect(note.locator('p')).not.toBeVisible();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThan(4);
  });
}
