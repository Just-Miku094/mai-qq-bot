/* global window, document, EventTarget, Event */
import { randomUUID } from 'node:crypto';
import { test, expect } from '@playwright/test';
import { switchTo } from './helpers.mjs';

test.use({ trace: 'off', video: 'off', screenshot: 'off', serviceWorkers: 'block' });

for (const width of [320, 390, 1280]) {
  test('vision consent and task-local receipt at ' + width, async ({ page, baseURL }) => {
    const origin = new URL(baseURL).origin;
    expect(['127.0.0.1', 'localhost', '[::1]']).toContain(new URL(origin).hostname);
    await page.setViewportSize({ width, height: 900 });
    const endpoint = 'https://fixture.invalid/v1';
    const config = { ui: { theme: 'light', refreshMs: 60000 }, runtime: { container: true },
      api: { provider: 'fixture', model: 'local', baseUrl: endpoint, apiKey: '******', costGuideDismissed: true },
      allow: { groups: ['1'], private: [] } };
    const records = {
      '/api/status': { onebot: { connected: false }, usage: { runs: 0 }, orchestrator: { mode: 'observe' } },
      '/api/providers': { providers: [{ id: 'fixture', baseURL: endpoint, hasKey: true, models: ['local'] }] },
      '/api/persona-templates': { templates: [] }, '/api/model-prices': { prices: [], current: null },
      '/api/chats': { chats: [] }, '/api/sessions': { sessions: [] }, '/api/incidents': { incidents: [] },
      '/api/group-policy': { rows: [] }, '/api/plugins/pending-count': { count: 0 }, '/api/integrations/status': { services: [] }
    };
    const prior = { providerId: 'fixture', model: 'local', source: 'probe', verdict: 'vision' };
    const key = 'fixture|||local';
    const token = randomUUID(), after = randomUUID(), sentinel = randomUUID();
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    const headers = rev => ({ 'X-Config-Revision': rev, 'X-Config-Protection': 'scoped-v1', 'X-Config-Device': 'vision' });
    let unexpected = 0, errors = 0, leaks = 0, clicks = 0, polls = 0;
    const inspect = value => { if (value.includes(sentinel)) leaks++; };
    page.on('pageerror', () => errors++);
    page.on('console', msg => inspect(msg.text()));
    await page.addInitScript(() => {
      window.EventSource = class extends EventTarget { close() {} };
      const schedule = window.setTimeout.bind(window);
      window.setTimeout = (fn, ms, ...rest) => schedule(fn, ms === 1500 ? 10 : ms, ...rest);
    });
    const late = Promise.withResolvers();
    await page.route('**/*', async route => {
      const req = route.request(), url = new URL(req.url()), path = url.pathname;
      const fail = () => { unexpected++; return route.abort(); };
      if (url.origin !== origin) return fail();
      if (!path.startsWith('/api/')) return req.method() === 'GET' ? route.continue() : fail();
      const revision = req.headers()['x-config-revision'];
      const match = revision === (clicks < 2 ? token : after);
      if (req.method() === 'POST' && path === '/api/vision/scan') {
        if (!match || clicks >= 3 || req.headers()['x-config-device-client'] !== 'mounted-v1'
          || JSON.stringify(req.postDataJSON()) !== JSON.stringify({ providerIds: ['fixture'], models: ['local'] })) return fail();
        return route.fulfill({ status: 202, json: { ok: true, started: true, taskId: ids[clicks++], total: 1 } });
      }
      if (req.method() !== 'GET') return fail();
      if (path === '/api/config') return route.fulfill({ json: config, headers: headers(token) });
      if (path !== '/api/vision/results') return route.fulfill({ json: records[path] || {} });
      if (!url.search) {
        if (revision !== token) return fail();
        return route.fulfill({ json: { scanning: false, results: { [key]: prior } } });
      }
      const taskId = url.searchParams.get('taskId');
      if (ids[polls] !== taskId || revision !== (polls < 2 ? token : after)) return fail();
      const index = polls++;
      if (index === 2) {
        await late.promise;
        return route.fulfill({ status: 409, json: { error: sentinel } });
      }
      const row = index ? { ...prior, verdict: 'no-vision' } : prior;
      return route.fulfill({ json: { ok: true, taskId, total: 1, scanning: false, status: index ? 'done' : 'failed',
        results: { [key]: row } }, headers: headers(after) });
    });
    await page.goto('/');
    await switchTo(page, 'settings');
    const button = page.locator('#vision-scan-btn');
    const output = page.locator('#vision-scan-result');
    const accept = page.locator('[data-confirm-accept]').last();
    await expect(button).toBeVisible();
    await button.click();
    await expect(accept).toBeVisible();
    await page.evaluate(() => {
      const el = document.querySelector('#cfg-model');
      el.value = 'other';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.value = 'local';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await accept.click();
    await expect(button).toBeEnabled();
    expect(clicks).toBe(0);
    await page.reload();
    await switchTo(page, 'settings');
    const submit = async () => {
      await button.click();
      await expect(accept).toBeVisible();
      await accept.click();
    };
    await submit();
    await expect(output).toContainText('未能核实');
    await submit();
    await expect(output).toHaveText('扫描完成。');
    await expect(page.locator('#model-vision-hint')).toContainText('不支持');
    await submit();
    await expect.poll(() => polls).toBe(3);
    await page.evaluate(() => {
      const field = document.querySelector('#cfg-baseurl');
      field.value += '/changed';
      field.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#vision-scan-result').textContent = 'new';
    });
    const arrived = page.waitForResponse(res => res.url().includes('/api/vision/results?taskId=') && res.status() === 409);
    late.resolve();
    await (await arrived).finished();
    await page.evaluate(() => new Promise(resolve => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve))));
    await expect(output).toHaveText('new');
    inspect(await page.locator('body').innerText());
    expect({ clicks, polls, unexpected, errors, leaks }).toEqual({ clicks: 3, polls: 3, unexpected: 0, errors: 0, leaks: 0 });
  });
}
