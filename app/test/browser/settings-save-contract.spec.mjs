/* global document, window, EventTarget */
import { test, expect } from '@playwright/test';
import { login, switchTo } from './helpers.mjs';

// Only the loopback fixture serves static files, authentication and read-only
// data. All mutations terminate in these routes, including unexpected writes.
const marker = 'save-fixture-' + 'canary';
const revision = marker + '-initial';
const plan = {
  ok: true, revision: marker + '-plan', changedSections: ['api', marker],
  impacts: ['credentials', marker], warnings: [marker], error: marker
};
const bar = page => page.locator('#settings-form > .save-bar');
const note = page => page.locator('#cfg-save-result');
const key = page => page.locator('#cfg-apikey');
const command = page => page.locator('#save-cfg-btn');
const preview = '/api/config/preview';
const direct = '/api/config';

async function setup({ page, baseURL }, width, theme, reduced, hold) {
  await page.setViewportSize({ width, height: 900 });
  await page.emulateMedia({ colorScheme: theme, reducedMotion: reduced ? 'reduce' : 'no-preference' });
  await login(page);
  const origin = new URL(baseURL).origin;
  const config = await (await page.request.get(direct)).json();
  config.api = { ...config.api, provider: 'fixture', temperature: 0.6, baseUrl: 'https://model.invalid/v1' };
  config.ui = { ...config.ui, theme, refreshMs: 60000 };
  config.send = { ...config.send, maxPerMinute: 80 };
  config.allow = { groups: ['11', '22'], private: [] };
  config.conversation = { ...config.conversation, mode: 'legacy', groupModes: { 22: 'lifecycle' }, unifiedMode: false };
  const counts = { rejected: 0, errors: 0, leaks: 0 };
  const posts = [];
  const gate = Promise.withResolvers();
  const sent = Promise.withResolvers();
  page.on('console', m => { if (m.text().includes(marker)) counts.leaks++; });
  page.on('pageerror', () => { counts.errors++; });
  await page.addInitScript(() => {
    window.EventSource = class extends EventTarget { close() {} };
  });
  await page.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const { pathname } = url;
    if (JSON.stringify([request.url(), request.headers()]).includes(marker)) counts.leaks++;
    if (url.origin !== origin) {
      counts.rejected++;
      return route.abort();
    }
    if (request.method() === 'GET') {
      if (pathname === direct) return route.fulfill({ json: config, headers: { 'X-Config-Revision': revision } });
      if (pathname === '/api/providers') return route.fulfill({ json: { providers: [] } });
      if (pathname === '/api/onebot/groups') return route.fulfill({ json: { groups: [] } });
      return route.continue();
    }
    const raw = request.postData() || '';
    if (pathname !== preview && raw.includes(marker)) counts.leaks++;
    if (request.method() !== 'POST' || ![direct, preview].includes(pathname) || url.search) {
      counts.rejected++;
      return route.fulfill({ status: 405, json: {} });
    }
    const data = request.postDataJSON();
    posts.push({ path: pathname, data });
    if (hold === pathname) await gate.promise;
    const json = pathname === preview ? plan : {
      ok: true, config: { ...config, send: data.send || config.send }
    };
    try { await route.fulfill({ json }); } finally { sent.resolve(); }
  });
  await page.goto('/');
  await switchTo(page, 'settings');
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
  await expect(command(page)).toHaveText('检查变更');
  expect(await page.evaluate(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches)).toBe(reduced);
  return { counts, posts, gate, sent, width, theme, reduced };
}

async function section(page, next, discard = false) {
  await page.locator('#settings-sidebar .settings-menu-item[data-section="' + next + '"]').click();
  if (discard) await page.locator('[data-confirm-accept]').click();
  await expect(page.locator('#settings-form')).toHaveAttribute('data-section', next);
  await expect(bar(page)).toHaveAttribute('data-dirty', '0');
}

async function audit(page, probe, info, paths) {
  const { posts, counts, width, theme, reduced } = probe;
  expect(posts.map(post => post.path)).toEqual(paths);
  for (const { path, data } of posts) {
    if (path !== preview) continue;
    expect(data.revision === revision && data.section === 'api').toBe(true);
    expect(data.keyIntent?.providerId === 'fixture' && data.keyIntent?.key === marker).toBe(true);
    expect(!JSON.stringify(data.patch).includes(marker) && !Object.hasOwn(data.patch.api, 'apiKey')).toBe(true);
  }
  expect(await page.evaluate(id => [document.body.innerHTML, document.title, window.localStorage, window.sessionStorage]
    .some(x => JSON.stringify(x).includes(id)), marker)).toBe(false);
  expect(counts).toEqual({ rejected: 0, errors: 0, leaks: 0 });
  await info.attach('save-check', {
    body: JSON.stringify({ save: true, width, theme, reduced, direct: paths.filter(p => p === direct).length,
      previews: paths.filter(p => p === preview).length, counts }), contentType: 'application/json'
  });
}

test('普通保存的旧回执与新分区草稿 320', async ({ page, baseURL }, info) => {
  const probe = await setup({ page, baseURL }, 320, 'light', true, direct);
  try {
    await section(page, 'chat');
    await page.locator('#cfg-maxpermin').fill('83');
    await command(page).click();
    await expect.poll(() => probe.posts.length).toBe(1);
    expect(probe.posts[0].data.send.maxPerMinute).toBe(83);
    await section(page, 'api', true);
    await page.locator('#cfg-temperature').fill('0.4');
    await expect(bar(page)).toHaveAttribute('data-dirty', '1');
  } finally { probe.gate.resolve(); }
  await expect(page.locator('#cfg-save-stale')).toContainText('核对');
  await expect(note(page)).not.toContainText('已保存');
  await expect(bar(page)).toHaveAttribute('data-dirty', '1');
  await expect(page.locator('#cfg-temperature')).toHaveValue('0.4');
  await key(page).fill(marker);
  await command(page).click();
  await expect(page.locator('#cfg-review')).toBeVisible();
  await page.locator('#cfg-review-cancel').click();
  await audit(page, probe, info, [direct, preview]);
});

test('分群覆盖正常输入与隐藏 JSON 损坏对照 390', async ({ page, baseURL }, info) => {
  const probe = await setup({ page, baseURL }, 390, 'dark', false);
  await section(page, 'chat');
  const hidden = page.locator('#conversation-group-json');
  await expect(hidden).toHaveAttribute('type', 'hidden');
  await page.locator('#conversation-group-mode').selectOption('threaded');
  await command(page).click();
  await expect(note(page)).toHaveText('已保存 ✓');
  const replacement = i => probe.posts[i].data.conversation.groupModes.__replace__;
  expect(replacement(0)).toEqual({ 11: 'threaded', 22: 'lifecycle' });
  // Fault injection only: the visible control does not accept JSON text.
  await hidden.evaluate(input => { input.value = '{'; });
  await page.locator('#cfg-maxpermin').fill('81');
  await command(page).click();
  await expect.poll(() => probe.posts.length).toBe(2);
  await expect(bar(page)).toHaveAttribute('data-dirty', '0');
  expect(replacement(1)).toEqual({});
  await audit(page, probe, info, [direct, direct]);
});

test('模型预检未返回就切换分区 1280', async ({ page, baseURL }, info) => {
  const probe = await setup({ page, baseURL }, 1280, 'light', false, preview);
  const finished = page.waitForEvent('requestfailed', request => new URL(request.url()).pathname === preview);
  try {
    await key(page).fill(marker);
    await command(page).click();
    await expect.poll(() => probe.posts.length).toBe(1);
    await section(page, 'chat', true);
  } finally { probe.gate.resolve(); }
  await Promise.all([finished, probe.sent.promise]);
  await expect(page.locator('#cfg-review')).toHaveCount(0);
  await expect(page.locator('#settings-form')).toHaveAttribute('data-section', 'chat');
  await audit(page, probe, info, [preview]);
});

test('模型预检取消与确认前草稿再次比对 1920', async ({ page, baseURL }, info) => {
  const probe = await setup({ page, baseURL }, 1920, 'dark', true);
  await key(page).fill(marker);
  const modal = page.locator('#cfg-review');
  await command(page).click();
  await expect(modal).toBeVisible();
  expect((await modal.innerText()).includes(marker)).toBe(false);
  await page.locator('#cfg-review-cancel').click();
  await expect(note(page)).toContainText('已保留');
  expect((await key(page).inputValue()) === marker).toBe(true);
  await command(page).click();
  await expect(modal).toBeVisible();
  await page.locator('#cfg-temperature').evaluate(el => { el.value = '0.4'; });
  await page.locator('#cfg-review-confirm').click();
  await expect(note(page)).toContainText('重新检查');
  await expect(modal).toHaveCount(0);
  await expect(bar(page)).toHaveAttribute('data-dirty', '1');
  await audit(page, probe, info, [preview, preview]);
});
