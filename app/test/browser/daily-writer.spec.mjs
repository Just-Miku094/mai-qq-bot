import { test, expect } from '@playwright/test';
import { login, switchTo, collectPageErrors } from './helpers.mjs';

test('daily writer has an independent route and can return to the shared write settings', async ({ page }) => {
  const errors = collectPageErrors(page);
  await login(page);
  // Keep this fixture local to the page. Never enable a provider, schedule or external action.
  let writer;
  await page.route('**/api/providers', route => route.fulfill({ json: { providers: [] } }));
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
    await route.fulfill({ headers: { 'x-config-protection': 'scoped-v1', 'x-config-revision': 'fixture-get' }, json: route.request().method() === 'POST' ? { ok: true, config: original } : original });
  });
  await page.route('**/api/config/preview', async route => {
    const draft = route.request().postDataJSON();
    expect(draft.section).toBe('moments');
    expect(draft.revision).toBe('fixture-get');
    expect(draft.patch.dailyMoments.writer).toEqual({ mode: 'follow' });
    await route.fulfill({ json: { ok: true, revision: 'fixture-reviewed', changedSections: ['dailyMoments'], impacts: ['writer'] } });
  });
  await page.route('**/api/config/commit', async route => {
    const draft = route.request().postDataJSON();
    expect(draft.revision).toBe('fixture-reviewed');
    expect(draft.patch.api).toBeUndefined();
    expect(draft.patch.dailyMoments.enabled).not.toBe(true);
    writer = draft.patch.dailyMoments.writer;
    await route.fulfill({ json: { ok: true, committed: true } });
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
  await page.locator('#cfg-review-confirm').click();
  await expect(page.locator('#cfg-save-result')).toHaveText('已保存 ✓');
  await expect.poll(() => writer).toEqual({ mode: 'follow' });
  await page.reload();
  await switchTo(page, 'settings');
  await expect(task).toHaveAttribute('data-pb-target', 'gemini-4-neon');
  await expect(task).toHaveAttribute('data-pb-inherited', '1');
  expect(errors).toEqual([]);
});
