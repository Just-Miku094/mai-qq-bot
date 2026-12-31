/* global window, document, EventTarget, requestAnimationFrame, MutationObserver */
import fs from 'node:fs';
import pathModule from 'node:path';
import { randomUUID } from 'node:crypto';
import { test, expect } from '@playwright/test';
import { login, switchTo } from './helpers.mjs';

test.use({ trace: 'off', video: 'off', screenshot: 'off', serviceWorkers: 'block' });

const first = 'https://gateway.invalid/a/v1';
const second = 'https://gateway.invalid/b/v1';
const presetUrl = 'https://api.deepseek.com/v1';
const actions = ['test-chat', 'fetch-models', 'probe-thinking'];
const listButton = '#fetch-current-models-btn';

async function prepare(page, baseURL, width, theme, reduced, holdFirstList = false, variant = 'current') {
  const origin = new URL(baseURL).origin;
  expect(['localhost', '127.0.0.1', '[::1]']).toContain(new URL(origin).hostname);
  await page.setViewportSize({ width, height: 900 });
  await page.emulateMedia({ colorScheme: theme, reducedMotion: reduced ? 'reduce' : 'no-preference' });
  await login(page);
  const config = await (await page.request.get('/api/config')).json();
  config.ui = { ...config.ui, theme, refreshMs: 60000 };
  config.api = { ...config.api, provider: 'fixture-a', baseUrl: first, model: 'local-model', apiKey: '******' };
  const provider = { id: 'fixture-a', baseURL: first, displayName: '演练甲', models: ['local-model'], hasKey: true };
  const records = {
    '/api/config': config, '/api/providers': { providers: [provider] },
    '/api/status': { onebot: { connected: false, everConnected: true }, usage: { runs: 0, totalTokens: 0 },
      orchestrator: { mode: 'observe', model: 'synthetic' } },
    '/api/incidents': { incidents: [], status: { active: false } },
    '/api/auto-update/check': { enabled: false }, '/api/auto-update/status': { enabled: false, status: 'disabled' },
    '/api/model-prices': { prices: [], current: null }, '/api/persona-templates': { templates: [] },
    '/api/vision/results': { scanning: false, results: {} }, '/api/group-policy': { rows: [] },
    '/api/chats': { chats: [] }, '/api/sessions': { sessions: [] }, '/api/integrations/status': { services: [] },
    '/api/plugins/pending-count': { count: 0 }, '/api/plugins/pending': { pending: [] },
    '/api/onebot/groups': { groups: [] }, '/api/humanize/state': { enabled: false },
    '/api/tts/presets': { services: [] }, '/api/imagegen/presets': { services: [] }
  };
  const keys = [randomUUID(), randomUUID()];
  const requests = [];
  const counters = { outside: 0, unexpected: 0, errors: 0, leaks: 0 };
  const barrier = Promise.withResolvers();
  const inspect = value => { if (keys.some(key => value.includes(key))) counters.leaks++; };
  page.on('console', msg => inspect(msg.text()));
  page.on('pageerror', () => { counters.errors++; });
  await page.addInitScript(hold => {
    window.EventSource = class extends EventTarget { close() {} };
    if (!hold) return;
    // A completed transport can still deliver a reply after cancellation.
    const request = window.fetch.bind(window);
    let pending = true;
    window.fetch = async (resource, options) => {
      if (!pending || resource !== '/api/providers/fetch-models') return request(resource, options);
      pending = false;
      const res = await request(resource, { ...options, signal: undefined });
      const parse = res.json.bind(res);
      res.json = async () => {
        const data = await parse();
        window.oldListRead = true;
        return data;
      };
      return res;
    };
    new MutationObserver(() => {
      if (document.querySelector('#ma-right')?.textContent.includes('old-fixture')) window.oldListShown = true;
    }).observe(document, { childList: true, subtree: true });
  }, holdFirstList);

  await page.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    inspect(JSON.stringify([req.url(), req.headers()]));
    if (url.origin !== origin) {
      counters.outside++;
      return route.abort();
    }
    const path = url.pathname;
    if (variant === 'legacy-client' && path === '/core/api.js') {
      return route.fulfill({ contentType: 'text/javascript', body: fs.readFileSync(pathModule.join(process.env.QQ_AGENT_CONFIG_BASE_UI, 'core/api.js')) });
    }
    if (req.method() === 'POST' && actions.some(op => path === '/api/providers/' + op)) {
      if (req.headers()['x-config-revision'] !== 'form-read') counters.unexpected++;
      const { baseUrl, apiKey, providerId, ...other } = req.postDataJSON();
      inspect(JSON.stringify([baseUrl, providerId, other]));
      // Never put submitted credentials in an assertion diff, attachment or log.
      const owner = !apiKey ? 'anonymous' : apiKey === keys[0] ? 'A' : apiKey === keys[1] ? 'B' : 'unknown';
      const target = baseUrl === first ? 'A' : baseUrl === second ? 'B' : baseUrl === presetUrl ? 'preset' : 'unknown';
      const op = path.split('/').pop();
      if (apiKey && other.keyTarget !== baseUrl) counters.unexpected++;
      const n = requests.push([op, target, owner, Boolean(providerId && target !== 'A')]);
      if (op === 'fetch-models') {
        const late = holdFirstList && n === 1;
        if (late) await barrier.promise;
        return route.fulfill({ json: { models: [late ? 'old-fixture' : 'fresh-fixture'] } });
      }
      return route.fulfill({ json: { result: { ok: true, latencyMs: 3, canDisable: true, note: '核验完成-' + n } } });
    }
    inspect(req.postData() || '');
    if (req.method() !== 'GET' || (path.startsWith('/api/providers') && path !== '/api/providers')) {
      counters.unexpected++;
      return route.fulfill({ status: 405, json: {} });
    }
    if (!path.startsWith('/api/')) return route.continue();
    if (path === '/api/config') return route.fulfill({
      json: records[path], headers: variant === 'legacy-server' ? { 'X-Config-Revision': 'form-read' } : { 'X-Config-Revision': 'form-read', 'X-Config-Protection': 'scoped-v1' }
    });
    return route.fulfill({ json: records[path] || {} });
  });
  const notices = [];
  page.on('dialog', dialog => { notices.push(dialog.message()); return dialog.dismiss(); });
  await page.goto('/');
  await switchTo(page, 'settings');
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
  expect(await page.evaluate(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches)).toBe(reduced);
  await expect(page.locator('#cfg-baseurl')).toHaveValue(first);
  const keyBox = page.locator('#cfg-apikey');
  await expect(keyBox).toHaveValue('******');
  async function enter(i) {
    await keyBox.fill(keys[i]);
    expect(await keyBox.inputValue() === keys[i]).toBe(true);
  }
  async function check() {
    expect(counters).toEqual({ outside: 0, unexpected: 0, errors: 0, leaks: 0 });
    expect(await page.evaluate(values => {
      const view = JSON.stringify([document.body.innerHTML, window.localStorage, window.sessionStorage]);
      return values.some(value => view.includes(value));
    }, keys)).toBe(false);
  }
  return { enter, check, requests, barrier, keyBox, notices };
}

async function queryAll(page, requests, target, owner) {
  const before = requests.length;
  await page.locator('#test-provider-btn').click();
  await expect(page.locator('#provider-test-result')).toContainText('核验完成-' + (before + 1));
  await page.locator(listButton).click();
  await expect(page.locator('#ma-right')).toContainText('fresh-fixture');
  await page.locator('#ma-cancel').click();
  const probe = page.locator('#probe-thinking-btn');
  if (!(await probe.isVisible())) await page.locator('#thinking-advanced > summary').click();
  await probe.click();
  await expect(page.locator('#probe-thinking-result')).toContainText('核验完成-' + (before + 3));
  expect(requests.slice(before)).toEqual(actions.map(op => [op, target, owner, false]));
}

for (const width of [320, 390, 1280, 1920]) {
  for (const theme of ['light', 'dark']) {
    for (const reduced of [false, true]) {
      const preset = reduced === (theme === 'dark');
      const mode = preset ? 'preset' : 'same-host';
      test('provider ownership ' + [width, theme, reduced ? 'reduce' : 'normal', mode].join(' '), async ({ page, baseURL }) => {
        const f = await prepare(page, baseURL, width, theme, reduced);
        await f.enter(0);
        const address = page.locator('#cfg-baseurl');
        if (preset) await page.locator('#new-service-preset').selectOption('deepseek');
        else await address.fill(second);
        await expect(address).toHaveValue(preset ? presetUrl : second);
        expect((await f.keyBox.inputValue()).length).toBe(0);
        const hints = await page.locator('#new-service-note, #provider-action-hint').allInnerTexts();
        expect(hints.some(text => /重新|重填|请填|请.*输入/.test(text) && /Key|密钥/i.test(text))).toBe(true);
        expect(f.requests).toHaveLength(0);
        await queryAll(page, f.requests, preset ? 'preset' : 'B', 'anonymous');
        await f.enter(1);
        await queryAll(page, f.requests, preset ? 'preset' : 'B', 'B');
        await f.check();
      });
    }
  }
}

test('late provider list never opens a modal after switching targets', async ({ page, baseURL }) => {
  const f = await prepare(page, baseURL, 390, 'dark', true, true);
  try {
    await f.enter(0);
    await page.locator(listButton).click();
    await expect.poll(() => f.requests.length).toBe(1);
    expect(f.requests[0]).toEqual(['fetch-models', 'A', 'A', false]);
    await page.locator('#cfg-baseurl').fill(second);
    await f.enter(1);
  } finally {
    f.barrier.resolve();
  }
  await page.waitForFunction(() => window.oldListRead);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  expect(await page.evaluate(() => Boolean(window.oldListShown))).toBe(false);
  await expect(page.locator('#ma-right')).toHaveCount(0);
  await expect(page.locator(listButton)).toBeEnabled();
  await page.locator(listButton).click();
  await expect(page.locator('#ma-right')).toContainText('fresh-fixture');
  await page.locator('#ma-cancel').click();
  expect(f.requests.slice(1)).toEqual([['fetch-models', 'B', 'B', false]]);
  await f.check();
});

for (const width of [320, 390, 1280, 1920]) {
  const modes = ['current', 'legacy-server'];
  if (process.env.QQ_AGENT_CONFIG_BASE_UI) modes.push('legacy-client');
  for (const mode of modes) {
    test('form revision / ' + mode + ' / ' + width, async ({ page, baseURL }) => {
      const f = await prepare(page, baseURL, width, 'light', true, false, mode);
      await f.enter(0);
      const button = page.locator('#test-provider-btn');
      await button.focus();
      await button.press('Enter');
      if (mode === 'current') await expect(page.locator('#provider-test-result')).toContainText('核验完成-1');
      else await expect.poll(async () => f.notices.some(s => s.includes('刷新')) || (await page.locator('#provider-action-hint, #new-service-note').allTextContents()).some(s => s.includes('刷新'))).toBe(true);
      await expect(button).toBeEnabled();
      if (mode !== 'current') await button.click();
      await expect(button).toBeEnabled();
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      expect(f.requests.length).toBe(mode === 'current' ? 1 : 0);
      expect((await f.keyBox.inputValue()).length).toBe(36);
      await f.check();
    });
  }
}
