/* global window, Response, HTMLMediaElement, Event */
import { test, expect } from '@playwright/test';
import { login } from './helpers.mjs';

for (const width of [320, 390, 1280]) {
  test('voice preview cancels without replaying after interruption at ' + width, async ({ page }) => {
    await page.setViewportSize({ width, height: 820 });
    await login(page);
    await page.addInitScript(() => {
      const fetch = window.fetch.bind(window);
      window.preview = { calls: 0, stops: 0, plays: 0 };
      window.fetch = (url, options) => {
        if (url !== '/api/tts/test') return fetch(url, options);
        const state = window.preview;
        state.calls++;
        if (state.calls === 2) return Promise.resolve(Response.json({ ok: true, audio: 'YQ==', format: 'mp3' }));
        return new Promise((_, reject) => options.signal.addEventListener('abort', () => {
          state.stops++;
          reject(options.signal.reason);
        }));
      };
      HTMLMediaElement.prototype.play = async () => { window.preview.plays++; throw new Error('autoplay blocked'); };
    });
    await page.goto('/');
    await expect(page.locator('#overview-page[data-ready="1"] .aichan-hero')).toBeVisible();
    await page.keyboard.press('Control+k');
    const input = page.locator('#aichan-cmdk-input');
    await expect(input).toBeFocused();
    await input.fill('tts');
    await input.press('Enter');
    const btn = page.locator('#tts-test-btn');
    const status = page.locator('#tts-test-result');
    await expect(btn).toBeVisible();
    await btn.click();
    await expect(btn).toHaveText('取消试听');
    await btn.click();
    await expect(status).toHaveText('已取消试听');
    await btn.click();
    await expect(status).toHaveText('已合成，请点播放');
    await expect(page.locator('#tts-test-player')).toBeVisible();
    await btn.click();
    await expect(btn).toHaveText('取消试听');
    await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
    await expect(btn).toHaveText('试听');
    await btn.click();
    await expect(btn).toHaveText('取消试听');
    await page.evaluate(() => window.document.querySelector('#tts-test-btn').remove());
    await expect.poll(() => page.evaluate(() => window.preview)).toEqual({ calls: 4, stops: 3, plays: 1 });
  });
}
