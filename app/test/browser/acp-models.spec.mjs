import { test, expect } from '@playwright/test';
import { login, switchTo, collectPageErrors } from './helpers.mjs';

test('ACP offers the current Helium name and reflects the configured drift switch', async ({ page }) => {
  const errors = collectPageErrors(page);
  await login(page);
  const reply = await page.request.get('/api/maibot/status');
  expect(reply.ok()).toBe(true);
  const original = await reply.json();
  let explicit = false;
  await page.route('**/api/maibot/status*', async route => {
    const state = structuredClone(original);
    state.heartflow ??= {};
    state.heartflow.config ??= {};
    if (explicit) state.heartflow.config.driftEnabled = true;
    else delete state.heartflow.config.driftEnabled;
    await route.fulfill({ json: state });
  });
  await page.goto('/');
  await switchTo(page, 'settings');
  await expect(page.locator('#cfg-acp-model-list option[value="gemini-helium"]')).toHaveCount(1);
  await expect(page.locator('#cfg-acp-model-list option[value="gemini-4-helium"]')).toHaveCount(0);
  await page.locator('#settings-sidebar [data-section="experiments"]').click();
  const drift = page.locator('#cfg-maibot-hf-drift');
  await expect(drift).toHaveCount(1);
  await expect(drift).not.toBeChecked();
  explicit = true;
  await page.reload();
  await switchTo(page, 'settings');
  await page.locator('#settings-sidebar [data-section="experiments"]').click();
  await expect(drift).toBeChecked();
  expect(errors).toEqual([]);
});
