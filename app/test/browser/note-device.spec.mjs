/* global window, EventTarget */
import { test, expect } from '@playwright/test';
import { switchTo } from './helpers.mjs';

test.use({ trace: 'off', video: 'off', screenshot: 'off', serviceWorkers: 'block' });

async function fixture(page, baseURL, memberNotes = { 21: 'A', 22: 'B' }) {
  const { origin, hostname } = new URL(baseURL);
  expect(['127.0.0.1', 'localhost', '[::1]']).toContain(hostname);
  const config = {
    runtime: { container: true }, ui: { theme: 'light', refreshMs: 60000 },
    api: { model: 'fixture', provider: 'p', costGuideDismissed: true },
    onebot: { selfId: '99' }, allow: { groups: ['1'], private: [] },
    memory: { useChatModel: true, handoffTtlMinutes: 60 }, memberNotes,
    send: {}, proactive: {}, sticker: {}, store: {}, conversation: {}
  };
  const records = {
    '/api/status': { onebot: { connected: false }, usage: { runs: 0 }, orchestrator: { mode: 'observe' } },
    '/api/chats': { chats: [] }, '/api/sessions': { sessions: [] },
    '/api/providers': { providers: [{ id: 'p', models: ['a', 'b'], baseURL: 'https://fixture.invalid/v1' }] },
    '/api/vision/results': { results: {} }, '/api/persona-templates': { templates: [] },
    '/api/model-prices': { prices: [] }, '/api/humanize/state': { enabled: false },
    '/api/memory-files': { files: [{ chatKey: 'group:1', impressionCount: 2 }] },
    '/api/memory-files/group_1': { members: ['21', '22'].map(userId => ({
      userId, name: userId, sourceChatKeys: ['group:1'], impressions: [{ content: 'first' }]
    })) }
  };
  const log = { posts: [], reads: 0, errors: 0, denied: 0, gate: null };
  let generation = 1;
  const headers = () => ({
    'X-Config-Protection': 'scoped-v1', 'X-Config-Device': 'notes keys search blocklist',
    'X-Config-Revision': String(generation)
  });
  await page.setViewportSize({ width: 1380, height: 900 });
  page.on('pageerror', () => { log.errors++; });
  await page.addInitScript(() => { window.EventSource = class extends EventTarget { close() {} }; });
  await page.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const version = request.headers()['x-config-revision'];
    if (url.origin === origin && request.method() === 'GET') {
      if (path === '/api/config') {
        if (version === String(generation)) log.reads++;
        return route.fulfill({ json: config, headers: headers() });
      }
      if (path.startsWith('/api/')) return route.fulfill({ json: records[path] || {} });
      if (/^\/(?:[a-z0-9_./-]+\.(?:js|css|png|svg|ico|woff2?))?$/i.test(path)) return route.continue();
    }
    if (url.origin === origin && request.method() === 'POST' && ['/api/config', '/api/member-note'].includes(path)
      && request.headers()['x-config-operation'] === 'notes' && request.headers()['x-config-device-client'] === 'mounted-v1') {
      const body = request.postDataJSON();
      log.posts.push({ version, body });
      if (version !== String(generation)) return route.fulfill({
        status: 409, json: { code: 'CONFIG_STALE', error: '请刷新核对。' }
      });
      if (log.gate) await log.gate.promise;
      generation++;
      if (path === '/api/config') {
        Object.assign(config.memory, body.memory);
        return route.fulfill({ json: { ok: true, config }, headers: headers() });
      }
      const { userId, note } = body;
      const hadNote = !!config.memberNotes[userId];
      if (note) config.memberNotes[userId] = note;
      else delete config.memberNotes[userId];
      return route.fulfill({ json: { ok: true, userId, note, hadNote }, headers: headers() });
    }
    log.denied++;
    return route.abort();
  });
  await page.goto('/');
  return { log, peerEdit: () => {
    generation++;
    config.memberNotes[22] = 'peer';
    records['/api/memory-files/group_1'].members[1].name = 'second-version';
  } };
}

test('人物详情换人再切回、刷新后仍提交原草稿版本', async ({ page, baseURL }) => {
  const { log, peerEdit } = await fixture(page, baseURL);
  await switchTo(page, 'people-memory');
  const person = key => page.locator('[data-gm-key="' + key + '"]');
  await person('21').click();
  await page.locator('#gm-note-input').fill('draft');
  peerEdit();
  await page.locator('#gm-refresh').click();
  await person('22').click();
  await expect(page.locator('#gm-note-input')).toHaveValue('peer');
  await person('21').click();
  await page.locator('#gm-note-save').click();
  await expect(page.locator('#gm-note-status')).toContainText('刷新');
  await expect(page.locator('#gm-note-input')).toHaveValue('draft');
  expect(log.posts).toEqual([{ version: '1', body: { userId: '21', note: 'draft' } }]);
  expect(log.errors + log.denied).toBe(0);
});

test('按号保存期间输入又改回，迟到回执不能清空新草稿', async ({ page, baseURL }) => {
  const { log } = await fixture(page, baseURL);
  await switchTo(page, 'people-memory');
  await page.locator('.gm-anynote:not(#gm-newimp) > summary').click();
  const save = page.locator('#gm-anynote-save');
  await expect(save).toBeEnabled();
  await page.locator('#gm-anynote-qq').fill('21');
  const text = page.locator('#gm-anynote-text');
  await text.fill('changed');
  const gate = log.gate = Promise.withResolvers();
  try {
    await save.click();
    await expect.poll(() => log.posts.length).toBe(1);
    await text.fill('second');
    await text.fill('changed');
    gate.resolve();
    await expect.poll(() => log.reads).toBe(1);
    await expect(text).toHaveValue('changed');
    await expect(page.locator('#gm-anynote-status')).toContainText('尚未保存');
    expect(log.errors + log.denied).toBe(0);
  } finally { gate.resolve(); }
});

test('记忆模型只写三个字段，保留交接草稿和未保存提示', async ({ page, baseURL }) => {
  const { log } = await fixture(page, baseURL);
  await switchTo(page, 'settings');
  await page.locator('#settings-sidebar [data-section="memory"]').click();
  await page.locator('#cfg-mem-handoff-ttl').fill('85');
  await page.locator('#cfg-mem-usechat').uncheck();
  await page.locator('#cfg-mem-model-pick').click();
  await page.locator('#mm-right [data-model="b"]').click();
  await expect(page.locator('#cfg-mem-model')).toHaveValue('b');
  await expect(page.locator('#cfg-mem-usechat')).not.toBeChecked();
  await expect(page.locator('#cfg-mem-handoff-ttl')).toHaveValue('85');
  await expect(page.locator('#settings-form > .save-bar')).toHaveAttribute('data-dirty', '1');
  expect(log.posts).toEqual([{ version: '1', body: { memory: { provider: 'p', model: 'b', useChatModel: false } } }]);
  expect(log.reads).toBe(1);
  expect(log.errors + log.denied).toBe(0);
});

test('两个原备注相同的人物复用控件时，未保存文本只跟本人走', async ({ page, baseURL }) => {
  const { log } = await fixture(page, baseURL, {});
  await switchTo(page, 'people-memory');
  const person = key => page.locator('[data-gm-key="' + key + '"]');
  const input = page.locator('#gm-note-input');
  await person('21').click();
  await input.fill('first-draft');
  await person('22').click();
  await expect(input).toHaveValue('');
  await input.fill('second-draft');
  await person('21').click();
  await expect(input).toHaveValue('first-draft');
  await person('22').click();
  await expect(input).toHaveValue('second-draft');
  const save = page.locator('#gm-note-save');
  await save.click();
  await expect(page.locator('#gm-note-status')).toHaveText('已保存');
  await input.fill('second-update');
  await save.click();
  await expect.poll(() => log.reads).toBe(2);
  await expect(page.locator('#gm-note-status')).toHaveText('已保存');
  expect(log.posts).toEqual([
    { version: '1', body: { userId: '22', note: 'second-draft' } },
    { version: '2', body: { userId: '22', note: 'second-update' } }
  ]);
  expect(log.errors + log.denied).toBe(0);
});

test('输入框聚焦未打字时异端更新，轮询不会替仍在显示的旧内容换版', async ({ page, baseURL }) => {
  const { log, peerEdit } = await fixture(page, baseURL);
  await switchTo(page, 'people-memory');
  const person = page.locator('[data-gm-key="22"]');
  await person.click();
  const input = page.locator('#gm-note-input');
  await input.focus();
  await expect(input).toHaveValue('B');
  peerEdit();
  await page.evaluate(() => window.dispatchEvent(new window.Event('focus')));
  // 同一轮 Promise.all 先收下新配置再画列表。列表换名就是轮询已经结束的屏障。
  await expect(person).toContainText('second-version');
  await expect(input).toBeFocused();
  await expect(input).toHaveValue('B');
  await input.fill('first-keystroke');
  await page.locator('#gm-note-save').click();
  await expect(page.locator('#gm-note-status')).toContainText('刷新');
  await expect(input).toHaveValue('first-keystroke');
  expect(log.posts).toEqual([{ version: '1', body: { userId: '22', note: 'first-keystroke' } }]);
  expect(log.reads).toBe(0);
  expect(log.errors + log.denied).toBe(0);
});
