import { test, expect } from '@playwright/test';
import { login, switchTo, collectPageErrors } from './helpers.mjs';

test('daily writer has an independent route and can return to the shared write settings', async ({ page }) => {
  const errors = collectPageErrors(page);
  await login(page);
  // Keep this fixture local to the page. Never enable a provider, schedule or external action.
  let writer;
  await page.route('**/api/config', async route => {
    if (route.request().method() === 'POST') {
      const patch = route.request().postDataJSON();
      expect(patch.api).toBeUndefined();
      expect(patch.dailyMoments.enabled).not.toBe(true);
      writer = patch.dailyMoments.writer;
    }
    const original = await (await page.request.get('/api/config')).json();
    const defaults = { channel: 'acp', model: 'gemini-4-neon', thinking: 'medium', levels: ['low', 'medium', 'high'] };
    original.runtime.dailyWriter = { ...defaults, mode: 'auto', ...writer };
    original.api.model = defaults.model;
    original.dailyMoments.writer = writer;
    await route.fulfill({ json: route.request().method() === 'POST' ? { ok: true, config: original } : original });
  });
  await page.goto('/');
  await switchTo(page, 'settings');
  const task = page.locator('button[data-pb-task="write"]');
  await expect(task).toHaveAttribute('data-pb-target', 'gemini-4-neon');
  await task.click();
  await expect(page.locator('#pb-edit-primary')).toHaveCount(0);
  await page.locator('#daily-writer-model').fill('gemini-helium');
  await page.locator('#daily-writer-thinking').selectOption('low');
  await page.locator('#pb-apply-route').click();
  await expect(task).toHaveAttribute('data-pb-target', 'gemini-helium');
  expect(writer).toEqual({ mode: 'fixed', model: 'gemini-helium', thinking: 'low', channel: 'acp' });
  await page.locator('#settings-sidebar [data-section="moments"]').click();
  await expect(page.locator('#daily-writer-model')).toHaveValue('gemini-helium');
  await expect(page.locator('#daily-writer-thinking')).toHaveValue('low');
  await page.locator('#daily-writer-follow').check();
  await expect(page.locator('#daily-writer-model')).toBeHidden();
  await page.locator('#save-cfg-btn').click();
  await expect.poll(() => writer).toEqual({ mode: 'follow' });
  await page.reload();
  await switchTo(page, 'settings');
  await expect(task).toHaveAttribute('data-pb-target', 'gemini-4-neon');
  await expect(task).toHaveAttribute('data-pb-inherited', '1');
  expect(errors).toEqual([]);
});
