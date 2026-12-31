/* global window, document, EventTarget, Response, requestAnimationFrame */
import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';

test.use({ trace: 'off', video: 'off', screenshot: 'off', serviceWorkers: 'block' });

const legacy = process.env.QQ_AGENT_GRADUATION_BASE_UI;
const launch = '#launch-living-memory-feature';
const cancel = '#lm-ungraduate';
const toggle = '#cfg-living-memory-enabled';
const note = '#experiment-launch-result';
const badge = '#living-memory-badge';
const status = '#living-memory-state';
const nav = '#tabs > .tab[data-tab="living-memory"]';
const accept = '.model-modal-overlay:not(.closing) [data-confirm-accept]';
const sentinel = 'FAKE_GRADUATION_ERROR';
const on = { enabled: true, graduated: true, mode: 'shadow' };
const off = { enabled: false, graduated: false };
const settle = page => page.evaluate(() => new Promise(resolve => {
  requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
}));
const open = page => page.evaluate(async () => (await import('/app.js')).showSettingsSection('experiments'));
const posts = page => page.evaluate(() => window.graduationTest.posts);

async function prepare({ page, baseURL }, { width, mode = 'shadow', graduated = true, oldFile = '' }) {
  const origin = new URL(baseURL).origin;
  expect(['127.0.0.1', 'localhost', '[::1]']).toContain(new URL(origin).hostname);
  const theme = mode === 'active' ? 'dark' : 'light';
  const reduced = theme === 'light' || width === 320;
  await page.setViewportSize({ width, height: 900 });
  await page.emulateMedia({ colorScheme: theme, reducedMotion: reduced ? 'reduce' : 'no-preference' });
  await page.clock.setFixedTime(new Date('2026-06-15T02:30:00Z'));
  let interceptions = 0;
  const errors = [];
  page.on('pageerror', err => errors.push(err.name));
  page.on('console', line => { if (line.text().includes(sentinel)) errors.push('console leak'); });
  await page.route('**/*', route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin || req.method() !== 'GET'
      || !(/^\/(?:[A-Za-z0-9_./-]+\.(?:js|css|png|svg|ico|woff2?))?$/.test(url.pathname))
      || url.pathname.startsWith('/api/')) {
      errors.push('network');
      return route.abort();
    }
    if (oldFile && url.pathname === '/' + oldFile) {
      interceptions++;
      return route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: fs.readFileSync(path.join(legacy, oldFile)) });
    }
    return route.continue();
  });
  await page.addInitScript(({ theme, mode, graduated, sentinel }) => {
    const mock = window.graduationTest = { posts: [], ready: false, errors: [], revision: 1, reads: 0 };
    const config = mock.config = {
      runtime: { container: true }, api: { provider: 'mock', model: 'fixture', costGuideDismissed: true },
      ui: { theme, refreshMs: 60000 }, allow: { groups: ['1'], private: [] },
      livingMemory: { enabled: graduated, graduated, mode, recallTimeoutMs: 811 },
      identityPilot: { enabled: true, graduated: true }, groupGame: { enabled: false, maxPlayers: 8 }
    };
    const fixture = {
      '/api/config': config, '/api/chats': { chats: [] }, '/api/incidents': { incidents: [] },
      '/api/status': { usage: { runs: 0 }, orchestrator: { mode: 'observe', model: 'fixture' }, onebot: { connected: false } },
      '/api/vision/results': { results: {} }, '/api/maibot/status': {}, '/api/style-distill': {}, '/api/plugins/pending-count': { count: 0 },
      '/api/usage/stats': {}, '/api/snowluma/version': {}, '/api/host': {}, '/api/health': {},
      '/api/persona-templates': { templates: [] }, '/api/providers': { providers: [] }, '/api/model-prices': { prices: [] },
      '/api/identity-pilot/status': {}, '/api/incident-pilot/status': {}, '/api/slang-pilot/status': {},
      '/api/living-memory/memories': { entries: [], total: 0 }, '/api/living-memory/graph': { nodes: [], edges: [] },
      '/api/auto-update/status': { enabled: false }, '/api/integrations/status': { services: [] },
      '/api/group-policy': { rows: [] }, '/api/onebot/groups': { groups: [] }
    };
    window.EventSource = class extends EventTarget {
      constructor() { super(); mock.ready = true; }
      close() {}
    };
    const headers = () => ({ 'X-Config-Protection': 'scoped-v1', 'X-Config-Revision': 'fake-revision-' + mock.revision });
    window.fetch = async (url, opts = {}) => {
      const target = new URL(url, window.location.href);
      const api = target.pathname;
      const method = opts.method || 'GET';
      if (target.origin === window.location.origin) {
        if (method === 'GET' && api === '/api/living-memory/status') {
          const count = ++mock.reads;
          const body = { config: { ...config.livingMemory }, status: { initialized: true, stats: { active: count } } };
          if (mock.holdRead) {
            mock.holdRead = false;
            body.config.graduated = !config.livingMemory.graduated;
            body.status.stats.active = 999;
            await new Promise(resolve => { mock.finishRead = resolve; });
          }
          return Response.json(body);
        }
        if (method === 'GET' && Object.hasOwn(fixture, api)) return Response.json(fixture[api], { headers: headers() });
        if (method === 'POST' && api === '/api/config' && !target.search) {
          const patch = JSON.parse(opts.body);
          mock.posts.push(patch);
          const outcome = mock.next;
          mock.next = '';
          if (outcome === 'conflict') return Response.json({ error: sentinel, code: 'CONFIG_CONFLICT' }, { status: 409 });
          if (outcome === 'missing') return Response.json({ ok: true, error: sentinel });
          for (const [key, changes] of Object.entries(patch)) {
            if (!['livingMemory', 'groupGame'].includes(key)) throw Error('unexpected section');
            Object.assign(config[key], changes);
          }
          mock.revision++;
          const result = Response.json({ ok: true, config }, { headers: headers() });
          if (outcome === 'slow') await new Promise(resolve => { mock.finishPost = resolve; });
          return result;
        }
      }
      mock.errors.push(method === 'GET' ? 'unexpected read' : 'unexpected write');
      throw Error('not a fixture request');
    };
  }, { theme, mode, graduated, sentinel });
  await page.goto('/');
  await page.waitForFunction(() => window.graduationTest.ready && !document.querySelector('#loading-overlay'));
  await open(page);
  await expect(page.locator('#experiment-living-memory')).toBeVisible();
  await expect(page.locator('#launch-identity-feature,#launch-incident-feature,#launch-slang-feature,#launch-auto-friend-feature')).toHaveCount(0);
  await expect(page.locator(badge)).toHaveText(graduated ? '已固化' : '实验中');
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
  expect(await page.evaluate(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches)).toBe(reduced);
  expect(interceptions).toBe(oldFile ? 1 : 0);
  return async () => {
    await settle(page);
    expect(errors).toEqual([]);
    expect(await page.evaluate(() => window.graduationTest.errors)).toEqual([]);
    await expect(page.locator('body')).not.toContainText(sentinel);
  };
}

for (const width of [320, 390, 1280]) {
  for (const mode of ['shadow', 'active']) {
    test('长期记忆原生开关、取消与重新固化 / ' + mode + ' / ' + width, async ({ page, baseURL }) => {
      const audit = await prepare({ page, baseURL }, { width, mode });
      await expect(page.locator(status)).toContainText('运行中');
      await page.evaluate(() => { window.graduationTest.card = document.querySelector('#experiment-living-memory'); });
      for (const enabled of [false, true]) {
        await page.locator(toggle).click();
        await expect(page.locator(status)).toContainText(enabled ? '运行中' : '已停用');
        const sent = await posts(page);
        expect(sent).toHaveLength(enabled ? 2 : 1);
        expect(sent.at(-1).livingMemory).toMatchObject({ enabled, graduated: true, mode });
        expect(await page.evaluate(() => window.graduationTest.card === document.querySelector('#experiment-living-memory'))).toBe(true);
      }
      await page.locator('#lm-open-console').click();
      await expect(page.locator('#living-memory-page h2')).toHaveText('长期记忆');
      await open(page);
      await page.locator(cancel).click();
      await page.keyboard.press('Escape');
      await expect(page.locator(cancel)).toBeEnabled();
      expect(await posts(page)).toHaveLength(2);
      await page.locator(cancel).click();
      await page.locator(accept).click();
      await expect(page.locator(launch)).toBeVisible();
      await expect(page.locator(badge)).toHaveText('实验中');
      await expect(page.locator(toggle)).not.toBeChecked();
      expect((await posts(page)).slice(2)).toEqual([{ livingMemory: off }]);
      // The cockpit keeps the active-mode shortcut visible on a later frame.
      for (const phase of ['settled', 'refreshStatus', 'renderSettings']) {
        if (phase !== 'settled') await page.evaluate(async fn => (await import('/app.js'))[fn](), phase);
        await settle(page);
        expect(await page.locator(nav).evaluate(el => el.classList.contains('hidden'))).toBe(mode !== 'active');
        expect(await page.evaluate(async () => (await import('/core/state.js')).state.config.livingMemory))
          .toEqual({ ...off, mode, recallTimeoutMs: 811 });
      }
      await page.locator(launch).click();
      await page.locator(accept).click();
      await expect(page.locator(cancel)).toBeVisible();
      await expect(page.locator(badge)).toHaveText('已固化');
      await expect(page.locator(nav)).not.toHaveClass(/hidden/);
      expect((await posts(page)).slice(3)).toEqual([{ livingMemory: on }]);
      expect(await page.evaluate(async () => (await import('/core/state.js')).state.config.livingMemory))
        .toEqual({ ...on, recallTimeoutMs: 811 });
      await audit();
    });
  }

  test('过期读取、冲突、缺配置和保存后编辑 / ' + width, async ({ page, baseURL }) => {
    const audit = await prepare({ page, baseURL }, { width });
    await page.evaluate(async () => {
      const { loadExperimentalFeatureStatuses: read } = await import('/pages/features.js');
      window.graduationTest.holdRead = true;
      window.graduationTest.pendingRead = read();
      await read();
    });
    await page.evaluate(async () => {
      window.graduationTest.finishRead();
      await window.graduationTest.pendingRead;
    });
    await expect(page.locator(badge)).toHaveText('已固化');
    await expect(page.locator(status)).not.toContainText('999');
    for (const next of ['conflict', 'missing', 'slow']) {
      await page.evaluate(value => { window.graduationTest.next = value; }, next);
      await page.locator(cancel).click();
      await page.locator(accept).click();
      await settle(page);
      await expect(page.locator(cancel)).toBeVisible();
      if (next !== 'slow') {
        await expect(page.locator(note)).toContainText(/冲突|核对|核验|未知|重读/);
        await expect(page.locator(cancel)).toBeEnabled();
      }
    }
    await page.waitForFunction(() => Boolean(window.graduationTest.finishPost));
    await page.locator('#cfg-game-enabled').click();
    await page.evaluate(() => {
      document.querySelector('#experiment-launch-result').textContent = '第二份草稿';
      window.graduationTest.finishPost();
    });
    await settle(page);
    await expect(page.locator(note)).toHaveText('第二份草稿');
    await expect(page.locator('#cfg-game-enabled')).toBeChecked();
    await expect(page.locator(badge)).toHaveText('已固化');
    await expect(page.locator('#settings-form > .save-bar')).toHaveAttribute('data-dirty', '1');
    await expect(page.locator(nav)).not.toHaveClass(/hidden/);
    expect(await posts(page)).toEqual(Array.from({ length: 3 }, () => ({ livingMemory: off })));
    await audit();
  });
}

if (legacy) {
  for (const oldFile of ['pages/moments.js', 'pages/settings-bind/experiments.js']) {
    for (const graduated of [true, false]) {
      test('新旧资源混载拒绝未保护的操作 / ' + oldFile + ' / ' + graduated, async ({ page, baseURL }) => {
        const audit = await prepare({ page, baseURL }, { width: 390, oldFile, graduated });
        const action = page.locator(graduated ? cancel : launch);
        await action.click();
        await expect(page.locator(accept)).toHaveCount(0);
        await expect(page.locator(note)).toContainText('刷新');
        await page.locator('#cfg-game-enabled').click();
        await action.click();
        await settle(page);
        await expect(page.locator(accept)).toHaveCount(0);
        await expect(page.locator('#cfg-game-enabled')).toBeChecked();
        await expect(page.locator('#settings-form > .save-bar')).toHaveAttribute('data-dirty', '1');
        await expect(page.locator(note)).toContainText('刷新');
        expect(await posts(page)).toEqual([]);
        await audit();
      });
    }
  }
}
