/* global document, window, EventTarget, requestAnimationFrame, getComputedStyle, Event */
import { test, expect } from '@playwright/test';
import { login, switchTo } from './helpers.mjs';

const widths = [320, 390, 420, 421, 560, 561, 600, 601, 720, 721, 760, 761, 900, 901, 1240, 1241, 1280, 1920];
const major = [320, 390, 1280, 1920];
const marker = 'bind-test-canary';
const pageLink = (page, id) => page.locator('#settings-sidebar .settings-menu-item[data-section="' + id + '"]');
const dirty = page => page.locator('#settings-form > .save-bar');

async function prepare(page, origin, theme) {
  await login(page);
  const config = await (await page.request.get('/api/config')).json();
  config.ui = { ...config.ui, theme, refreshMs: 60000 };
  config.allow = { groups: ['11', '22'], private: [] };
  config.store = { ...config.store, contextSliderPos: 0, sliderMode: 'probability', groupSliderPos: { 44: 5 }, unifiedTier: false };
  config.conversation = { ...config.conversation, mode: 'legacy', groupModes: { 33: 'lifecycle' }, unifiedMode: false };
  config.sticker = { ...config.sticker, promptMaxStickers: 12, maxCollectPerHour: 4 };
  config.asr = { enabled: true, mode: 'api', provider: 'openai', baseUrl: 'https://example.invalid/v1', model: 'demo' };
  config.tts = { provider: 'openai', baseUrl: '', model: '', voice: '' };
  config.imageGen = { baseUrl: '', model: '' };
  const services = [{ id: 'custom', label: '测试', provider: 'openai', baseUrl: '', hosts: [] }];
  const records = {
    '/api/config': config,
    '/api/incidents': { incidents: [], status: { active: false } }, '/api/auto-update/check': { enabled: false },
    '/api/status': {
      onebot: { connected: false, everConnected: true }, usage: { runs: 0, totalTokens: 0 },
      orchestrator: { mode: 'observe', model: 'synthetic' }, ignored: marker
    },
    '/api/backup/status': {}, '/api/group-policy': { rows: [] }, '/api/maibot/status': {},
    '/api/providers': { providers: [] }, '/api/model-prices': { prices: [], current: null },
    '/api/persona-templates': { templates: [] }, '/api/vision/results': { scanning: false, results: {} },
    '/api/chats': { chats: [] }, '/api/sessions': { sessions: [] }, '/api/usage/stats': {},
    '/api/integrations/status': { services: [] }, '/api/auto-update/status': { enabled: false, status: 'disabled' },
    '/api/snowluma/version': {}, '/api/host': {}, '/api/health': {},
    '/api/plugins/pending-count': { count: 0 }, '/api/plugins/pending': { pending: [] },
    '/api/onebot/groups': { groups: [
      { id: '11', name: '甲组' }, { id: '22', name: '乙组' }, { id: '33', name: '丙组' }, { id: '44', name: '丁组' }
    ] },
    '/api/humanize/state': { enabled: false }, '/api/tts/presets': { services }, '/api/imagegen/presets': { services }
  };
  const counts = { outside: 0, rejected: 0, errors: 0, leaks: 0, groups: 0, models: 0 };
  const unknown = new Set();
  const requests = [];
  const gates = [];
  page.on('console', msg => { if (msg.text().includes(marker)) counts.leaks++; });
  page.on('pageerror', () => { counts.errors++; });
  await page.addInitScript(() => {
    window.EventSource = class extends EventTarget { close() {} };
    // Deliver the first response even after cancellation. This exercises the
    // ownership check separately from the browser's ability to abort a fetch.
    const request = window.fetch.bind(window);
    let late = true;
    window.fetch = (resource, options) => {
      if (late && resource === '/api/asr/models' && options?.method === 'POST') {
        late = false;
        return request(resource, { ...options, signal: undefined });
      }
      return request(resource, options);
    };
  });
  await page.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (JSON.stringify([req.url(), req.headers(), req.postData()]).includes(marker)) counts.leaks++;
    if (url.origin !== origin) {
      counts.outside++;
      return route.abort();
    }
    const path = url.pathname;
    if (req.method() === 'POST' && path === '/api/asr/models' && gates.length) {
      counts.models++;
      requests.push(req.postDataJSON());
      return route.fulfill({ json: await gates.shift().promise });
    }
    if (req.method() !== 'GET') {
      counts.rejected++;
      return route.fulfill({ status: 405, json: {} });
    }
    if (!path.startsWith('/api/')) return route.continue();
    if (!Object.hasOwn(records, path)) {
      unknown.add(path);
      return route.fulfill({ status: 404, json: {} });
    }
    if (path === '/api/onebot/groups') counts.groups++;
    if (path === '/api/config') return route.fulfill({
      json: records[path], headers: { 'X-Config-Revision': 'form-read', 'X-Config-Protection': 'scoped-v1' }
    });
    return route.fulfill({ json: records[path] });
  });
  return { counts, unknown, gates, requests };
}

async function open(page, section, discard = false) {
  await pageLink(page, section).click();
  if (discard) await page.locator('[data-confirm-accept]').click();
  await expect(page.locator('#settings-form')).toHaveAttribute('data-section', section);
  await expect(dirty(page)).toHaveAttribute('data-dirty', '0');
}

async function geometry(page, selector, settle = true) {
  return page.locator(selector).evaluate(async (control, settle) => {
    if (settle) {
      await document.fonts.ready;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const finite = document.getAnimations().filter(a => a.playState === 'running' &&
        Number.isFinite(a.effect?.getComputedTiming().endTime) && a.effect.getComputedTiming().endTime <= 1000);
      await Promise.allSettled(finite.map(a => a.finished));
    }
    const box = document.querySelector('#settings-form');
    const bounds = control.getBoundingClientRect();
    const style = getComputedStyle(control);
    return {
      root: document.documentElement.scrollWidth - window.innerWidth,
      form: box.clientWidth, overflow: box.scrollWidth - box.clientWidth,
      width: Math.round(bounds.width), height: Math.round(bounds.height),
      visible: style.visibility === 'visible' && bounds.height > 0 && bounds.width > 0
    };
  }, settle);
}

async function checkPosition(slider, value) {
  await expect(slider).toHaveValue(String(value));
  const { min, max, pos } = await slider.evaluate(el => ({
    min: Number(el.min), max: Number(el.max), pos: el.style.getPropertyValue('--pos')
  }));
  const ratio = Number(((value - min) / (max - min)).toFixed(4));
  expect(pos).toBe('calc(9px + ' + ratio + ' * (100% - 18px))');
}

async function chat(page, full) {
  const tier = page.locator('#ctx-tier-slider-g');
  const unified = page.locator('#ctx-tier-slider');
  const mode = page.locator('#conversation-group-mode');
  const group = page.locator('#tier-group-select');
  const scope = page.locator('#conversation-group-select');
  const tierState = page.locator('#tier-group-json');
  const modeState = page.locator('#conversation-group-json');
  await expect(group.locator('option').last()).toContainText('丁组');
  await expect(scope.locator('option').last()).toContainText('丙组');
  expect(await group.locator('option').evaluateAll(a => a.map(o => o.value))).toEqual(['11', '22', '44']);
  expect(await scope.locator('option').evaluateAll(a => a.map(o => o.value))).toEqual(['11', '22', '33']);
  await checkPosition(unified, 0);
  await checkPosition(tier, 0);
  await tier.focus();
  await tier.press('ArrowRight');
  await expect(tier).toBeFocused();
  await checkPosition(tier, 0.5);
  await expect(dirty(page)).toHaveAttribute('data-dirty', '1');
  expect(JSON.parse(await tierState.inputValue())).toEqual({ 11: 0.5, 44: 5 });
  expect(JSON.parse(await modeState.inputValue())).toEqual({ 33: 'lifecycle' });
  await group.selectOption('22');
  await checkPosition(tier, 0);
  if (!full) return;
  await mode.selectOption('threaded');
  expect(JSON.parse(await modeState.inputValue())).toEqual({ 11: 'threaded', 33: 'lifecycle' });
  await group.selectOption('44');
  await checkPosition(tier, 5);
  await page.locator('#tier-group-clear-btn').click();
  await checkPosition(tier, 0);
  expect(JSON.parse(await tierState.inputValue())).toEqual({ 11: 0.5 });
  await expect(mode).toHaveValue('threaded');
  await page.locator('#conversation-group-clear-btn').click();
  await expect(mode).toHaveValue('legacy');
  expect(JSON.parse(await modeState.inputValue())).toEqual({ 33: 'lifecycle' });
  await page.locator('label[for="cfg-unifiedtier"]').click();
  await expect(tier).toBeHidden();
  await expect(unified).toBeVisible();
  await unified.press('End');
  await checkPosition(unified, 100);
  await expect(page.locator('#tier-scale .on')).toHaveAttribute('data-seg', '4');
  for (const id of ['cfg-sticker-max', 'cfg-sticker-collect-max']) {
    const slider = page.locator('#' + id);
    await slider.evaluate(el => {
      el.value = '22.5';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await checkPosition(slider, 22.5);
    await expect(page.locator('#' + id + '-now')).toHaveText('23');
    await slider.press('ArrowLeft');
    await checkPosition(slider, 22);
    await expect(page.locator('#' + id + '-now')).toHaveText('22');
  }
}

async function roster(page) {
  await pageLink(page, 'allow').click();
  await page.locator('[data-confirm-cancel]').click();
  await expect(page.locator('[data-confirm-cancel]')).toHaveCount(0);
  await expect(page.locator('#settings-form')).toHaveAttribute('data-section', 'chat');
  await checkPosition(page.locator('#ctx-tier-slider'), 100);
  await open(page, 'allow', true);
  const choose = page.locator('#pick-groups-btn');
  const field = page.locator('#cfg-allowgroups');
  const pick = page.locator('.pick-item input[value="33"]');
  await choose.click();
  await pick.check();
  await page.locator('#pick-cancel').press('Enter');
  await expect(field).toHaveValue('11,22');
  await expect(dirty(page)).toHaveAttribute('data-dirty', '0');
  await choose.click();
  await expect(pick).not.toBeChecked();
  await expect(page.locator('.pick-item input:checked')).toHaveCount(2);
  await pick.check();
  const layout = await geometry(page, '#pick-apply');
  await page.locator('#pick-apply').click();
  await expect(field).toHaveValue('11,22,33');
  await expect(page.locator('#pick-result')).toContainText('已选 3 个群');
  await expect(dirty(page)).toHaveAttribute('data-dirty', '1');
  await pageLink(page, 'asr').click();
  await page.locator('[data-confirm-cancel]').click();
  await expect(page.locator('[data-confirm-cancel]')).toHaveCount(0);
  await expect(page.locator('#settings-form')).toHaveAttribute('data-section', 'allow');
  await expect(field).toHaveValue('11,22,33');
  await expect(dirty(page)).toHaveAttribute('data-dirty', '1');
  return layout;
}

async function drafts(page, probe, returnToFirst) {
  const voice = page.locator('#cfg-tts-voice');
  const image = page.locator('#cfg-img-model');
  const site = page.locator('#cfg-asr-service');
  const list = page.locator('#cfg-asr-model-pick');
  const fetchList = page.locator('#asr-fetch-models-btn');
  const original = await voice.elementHandle();
  await expect(page.locator('#cfg-tts-service')).toHaveValue('custom');
  await expect(page.locator('#cfg-img-service')).toHaveValue('custom');
  await voice.fill('voice-draft');
  await image.fill('image-draft');
  await voice.focus();
  await page.keyboard.press('End');
  await page.keyboard.press('Shift+ArrowLeft');
  await expect(voice).toBeFocused();
  const selection = () => voice.evaluate(el => [el.selectionStart, el.selectionEnd]);
  expect(await selection()).toEqual([10, 11]);
  await expect(dirty(page)).toHaveAttribute('data-dirty', '1');
  await expect(site).toHaveValue('custom');
  const gate = Promise.withResolvers();
  probe.gates.push(gate);
  const late = page.waitForResponse(r => new URL(r.url()).pathname === '/api/asr/models');
  try {
    await fetchList.click();
    await expect.poll(() => probe.counts.models).toBe(1);
    await expect(fetchList).toBeDisabled();
    await site.selectOption('siliconflow');
    await expect(page.locator('#cfg-asr-model')).toHaveValue('');
    await expect(page.locator('#cfg-asr-baseurl')).not.toHaveValue('https://example.invalid/v1');
    if (returnToFirst) {
      await site.selectOption('custom');
      await page.locator('#cfg-asr-baseurl').fill('https://example.invalid/v1');
    }
    await expect(list).toBeHidden();
    await expect(list.locator('option')).toHaveCount(0);
  } finally {
    gate.resolve({ models: ['demo-stale'], ignored: marker });
  }
  expect(await (await late).finished()).toBeNull();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(fetchList).toBeEnabled();
  await expect(list).toBeHidden();
  await expect(list.locator('option')).toHaveCount(0);
  await expect(page.locator('#asr-models-hint')).toBeHidden();
  await expect(page.locator('#cfg-asr-model')).toHaveValue('');
  expect(probe.requests).toEqual([{ baseUrl: 'https://example.invalid/v1', apiKey: '' }]);

  // Preserve the same visible-select layout measurement with a fresh result.
  const fresh = Promise.withResolvers();
  probe.gates.push(fresh);
  fresh.resolve({ models: ['demo-fresh'], ignored: marker });
  const baseUrl = await page.locator('#cfg-asr-baseurl').inputValue();
  await fetchList.click();
  await expect(list).toBeVisible();
  await expect(list.locator('option')).toHaveCount(2);
  expect(probe.requests[1]).toEqual({ baseUrl, apiKey: '' });
  await list.selectOption('demo-fresh');
  await expect(page.locator('#cfg-asr-model')).toHaveValue('demo-fresh');
  await expect(dirty(page)).toHaveAttribute('data-dirty', '1');
  await expect(voice).toHaveValue('voice-draft');
  await expect(image).toHaveValue('image-draft');
  expect(await original.evaluate(el => el === document.querySelector('#cfg-tts-voice'))).toBe(true);
  expect(await selection()).toEqual([10, 11]);
  await original.dispose();
  return geometry(page, '#cfg-asr-model-pick');
}

for (const width of widths) {
  const full = major.includes(width);
  const combos = full ? [['light', true], ['light', false], ['dark', true], ['dark', false]]
    : [[width % 2 ? 'dark' : 'light', width % 2 === 0]];
  for (const [theme, reduced] of combos) {
    test('设置绑定 ' + width + ' ' + theme + ' ' + (reduced ? 'reduce' : 'normal'), async ({ page, baseURL }, info) => {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme: theme, reducedMotion: reduced ? 'reduce' : 'no-preference' });
      const probe = await prepare(page, new URL(baseURL).origin, theme);
      await page.goto('/');
      await switchTo(page, 'settings');
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      expect(await page.evaluate(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches)).toBe(reduced);
      await open(page, 'chat');
      const first = await geometry(page, '#ctx-tier-slider-g', false);
      const layout = {
        slider: await geometry(page, '#ctx-tier-slider-g'),
        menu: await geometry(page, '#conversation-group-select')
      };
      await chat(page, full);
      if (full) {
        layout.roster = await roster(page);
        await open(page, 'asr', true);
        layout.models = await drafts(page, probe, reduced);
      }
      for (const box of Object.values(layout)) {
        expect(box.root).toBe(0);
        expect(box.visible).toBe(true);
        expect(box.width).toBeGreaterThan(0);
      }
      expect([...probe.unknown]).toEqual([]);
      expect(probe.counts).toEqual({ outside: 0, rejected: 0, errors: 0, leaks: 0, groups: full ? 4 : 2, models: full ? 2 : 0 });
      expect(await page.evaluate(key => [document.body.innerHTML, window.localStorage, window.sessionStorage]
        .some(x => JSON.stringify(x).includes(key)), marker)).toBe(false);
      await info.attach('bind-first', {
        body: JSON.stringify({ bindFirst: true, width, theme, reduced, first }), contentType: 'application/json'
      });
      await info.attach('bind-layout', {
        body: JSON.stringify({ binding: true, width, theme, reduced, full, layout, counts: probe.counts }), contentType: 'application/json'
      });
    });
  }
}
