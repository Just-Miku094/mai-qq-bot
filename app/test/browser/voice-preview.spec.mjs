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

for (const width of [320, 390, 1280]) {
  test('saved media previews ignore replaced drafts and late playback at ' + width, async ({ page }) => {
    await page.setViewportSize({ width, height: 820 });
    await login(page);
    await page.addInitScript(() => {
      const fetch = window.fetch.bind(window);
      const preview = window.preview = { calls: [], plays: 0, saves: 0 };
      window.fetch = (url, options) => {
        if (url === '/api/config' && options?.method === 'POST') preview.saves++;
        if (url !== '/api/tts/test' && url !== '/api/imagegen/test') return fetch(url, options);
        const voice = url === '/api/tts/test';
        const input = JSON.parse(options.body);
        return new Promise((resolve, reject) => {
          preview.calls.push({
            versioned: Boolean(options.headers['x-config-revision']),
            sample: voice && input.text === 'sample' && input.emotion === 'soft',
            aborted: () => options.signal.aborted,
            complete: () => resolve(Response.json(voice
              ? { ok: true, audio: 'YQ==', format: 'mp3' }
              : { ok: true, image: 'data:image/jpeg;base64,/9j/4A==', bytes: 4 })),
            fail: () => reject(new Error('fixture'))
          });
        });
      };
      HTMLMediaElement.prototype.play = () => new Promise(resolve => {
        preview.plays++;
        preview.finishPlay = resolve;
      });
    });
    await page.goto('/');
    await expect(page.locator('#overview-page[data-ready="1"] .aichan-hero')).toBeVisible();
    await page.keyboard.press('Control+k');
    const input = page.locator('#aichan-cmdk-input');
    await expect(input).toBeFocused();
    await input.fill('tts');
    await input.press('Enter');
    const voice = page.locator('#tts-test-btn');
    const result = page.locator('#tts-test-result');
    const image = page.locator('#img-test-btn');
    const picture = page.locator('#img-test-result img');
    await expect(voice).toBeVisible();
    const sample = page.locator('#tts-test-text');
    await sample.fill('sample');
    await page.locator('#tts-test-emotion').selectOption('soft');
    await voice.click();
    await expect(voice).toHaveText('取消试听');
    await sample.fill('next');
    await expect(voice).toHaveText('试听');
    await voice.click();
    await page.evaluate(() => window.preview.calls[0].complete());
    await expect(voice).toHaveText('取消试听');
    expect(await page.evaluate(() => window.preview.plays)).toBe(0);
    await page.evaluate(() => window.preview.calls[1].complete());
    await expect.poll(() => page.evaluate(() => window.preview.plays)).toBe(1);
    await voice.click();
    await voice.click();
    await page.evaluate(() => window.preview.finishPlay());
    await expect(result).toHaveText('合成中…');
    await expect(voice).toHaveText('取消试听');
    await voice.click();
    await page.evaluate(() => window.preview.calls[2].fail());
    await expect(result).toHaveText('已取消试听');

    await image.click();
    await expect(image).toBeDisabled();
    const model = page.locator('#cfg-img-model');
    const original = await model.inputValue();
    await model.fill('different');
    await model.fill(original);
    await expect(image).toBeEnabled();
    await image.click();
    await page.evaluate(() => window.preview.calls[3].complete());
    await expect(image).toBeDisabled();
    await expect(picture).toHaveCount(0);
    await page.evaluate(() => window.preview.calls[4].complete());
    await expect(picture).toHaveCount(1);
    await expect(image).toBeEnabled();
    expect(await page.evaluate(() => {
      const { calls, saves } = window.preview;
      return { saves, count: calls.length, sample: calls[0].sample, versioned: calls.every(c => c.versioned),
        aborted: calls.filter(c => c.aborted()).length };
    })).toEqual({ saves: 0, count: 5, sample: true, versioned: true, aborted: 4 });
  });
}
