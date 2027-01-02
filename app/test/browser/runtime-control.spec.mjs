/* global window, EventTarget, MouseEvent */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect } from '@playwright/test';

test.use({ trace: 'off', video: 'off', screenshot: 'off', serviceWorkers: 'block' });

const endpoint = '/api/runtime/commit';
const preview = '/api/runtime/preview';
const marker = 'fixture-only-private';
const poll = page => page.evaluate(async () => (await import('/app.js')).refreshStatus());
const accept = page => page.locator('.model-modal-overlay:not(.closing) [data-confirm-accept]').click();
const cancel = page => page.locator('.model-modal-overlay:not(.closing) [data-confirm-cancel]').click();

// 隔离回归可注入原版静态文件。一般 CI 则用同样缺少新契约的旧接口替身。
const older = {
  '/pages/app-banner.js': `
    export function paintSetupBanner({ state, resumePause }) {
      const banner = document.querySelector('#banner');
      banner.classList.toggle('hidden', !state.paused);
      banner.innerHTML = state.paused
        ? '<button id="banner-resume-btn">恢复</button><button id="banner-resume-read-btn">全部标读</button>' : '';
      if (state.paused) {
        banner.querySelector('#banner-resume-btn').onclick = () => resumePause({ skipBacklog: false });
        banner.querySelector('#banner-resume-read-btn').onclick = () => resumePause({ skipBacklog: true });
      }
    }`,
  '/pages/status.js': `
    import { api } from '/core/api.js';
    function noop() {}
    export { noop as ignoreUpdateVersion, noop as lifecycleAggregate, noop as loadTimeControlStatus,
      noop as pauseAutoUpdate, noop as refreshAutoUpdateStatus, noop as refreshStatusImpl,
      noop as renderLifecycleOverviewImpl, noop as renderUpdateCheckNote, noop as runManualUpdate,
      noop as runUpdateFromNotice, noop as timeControlTargetOptions, noop as updateTimeControlLiveState };
    export function resumePause() {
      return api('/api/pause', { method:'POST', body:JSON.stringify({ paused:false }) });
    }`,
  '/status-refresh.js': `
    import { QARegistry } from '/core/registry.js';
    import { api } from '/core/api.js';
    import { state } from '/core/state.js';
    import { renderBanner } from '/app.js';
    QARegistry.override('refreshStatus', async () => {
      const s = state.status = await api('/api/status');
      state.paused = s.paused;
      document.querySelector('#pause-btn').textContent = s.paused ? '恢复' : '暂停';
      const mode = document.querySelector('#runtime-mode');
      mode.disabled = false;
      mode.value = s.orchestrator.mode;
      renderBanner();
    });`,
  '/pages/app-controls.js': `
    import { api } from '/core/api.js';
    export function bindConsoleControls({ readState, refreshStatus, resumePause }) {
      document.querySelector('#pause-btn').onclick = async () => {
        if (readState().paused) return resumePause({ skipBacklog: false });
        await api('/api/pause', { method:'POST', body:JSON.stringify({ paused:true }) });
        await refreshStatus();
      };
      document.querySelector('#runtime-mode').onchange = async e => {
        const mode = e.target.value;
        await api('/api/runtime', { method:'POST', body:JSON.stringify({
          mode, confirmExclusive:mode === 'active', skipBacklog:mode === 'active' }) });
        await refreshStatus();
      };
    }`
};

async function controls(page, baseURL, options = {}) {
  const { hostname, origin } = new URL(baseURL);
  expect(['127.0.0.1', 'localhost', '[::1]']).toContain(hostname);
  const run = {
    mode: 'observe', paused: true, recovery: false, serial: 0,
    posts: [], errors: [], denied: [], width: 1280, ...options
  };
  const config = {
    runtime: { container: true }, ui: { theme: 'light', refreshMs: 60000, sidebarPinned: true },
    api: { model: 'fixture', provider: 'p', costGuideDismissed: true },
    onebot: { selfId: '99' }, allow: { groups: ['1'], private: [] },
    memory: { useChatModel: true, handoffTtlMinutes: 60 }, send: {}, proactive: {},
    sticker: {}, store: {}, conversation: {}
  };
  const records = {
    '/api/config': config, '/api/chats': { chats: [] }, '/api/sessions': { sessions: [] },
    '/api/providers': { providers: [] }, '/api/vision/results': { results: {} },
    '/api/persona-templates': { templates: [] }, '/api/model-prices': { prices: [] },
    '/api/humanize/state': { enabled: false }
  };
  await page.setViewportSize({ width: run.width, height: 880 });
  page.on('pageerror', e => run.errors.push(e.name));
  await page.addInitScript(() => { window.EventSource = class extends EventTarget { close() {} }; });
  await page.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    if (url.origin === origin && request.method() === 'GET') {
      if (path === '/aichan-adaptive.js' && run.oldMobile) {
        const dir = process.env.QQ_AGENT_RUNTIME_BASE_UI;
        run.loadedOld = true;
        const source = dir ? readFileSync(join(dir, 'aichan-adaptive.js')) : `
          const sheet = document.createElement('div');
          sheet.id = 'ac6-status-sheet';
          sheet.innerHTML = '<button data-ac6-action="pause">暂停回复</button>';
          sheet.querySelector('button').onclick = () => document.querySelector('#pause-btn').click();
          document.body.append(sheet);
        `;
        return route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: source });
      }
      if (path === run.oldScript && Object.hasOwn(older, path)) {
        const dir = process.env.QQ_AGENT_RUNTIME_BASE_UI;
        run.loadedOld = true;
        return route.fulfill({ contentType: 'text/javascript; charset=utf-8',
          body: dir ? readFileSync(join(dir, path.slice(1))) : older[path] });
      }
      if (path === '/api/status') {
        const { paused, mode, recovery, recoveryStage } = run;
        const version = run.version = 'status-' + ++run.serial;
        const gate = run.holdRead;
        if (gate) {
          run.holdRead = null;
          gate.started.resolve();
          await gate.promise;
        }
        if (run.unreadable) return route.fulfill({ status: 503, json: { error: marker } });
        return route.fulfill({ json: { paused, orchestrator: { mode, model: 'fixture' },
          usage: { runs: 0, totalTokens: 0 }, onebot: { connected: true },
          runtimeControl: run.legacy ? undefined : { mode, paused, recovery, recoveryStage, version, ...run.badControl },
          ...run.badStatus } });
      }
      if (path.startsWith('/api/')) return route.fulfill({ json: records[path] || {} });
      if (/^\/(?:[a-z0-9_./-]+\.(?:js|css|png|svg|ico|woff2?))?$/i.test(path)) return route.continue();
    }
    if (url.origin === origin && request.method() === 'POST' &&
        [preview, endpoint, '/api/pause', '/api/runtime'].includes(path)) {
      const body = request.postDataJSON();
      run.posts.push({ path, body });
      const { action } = body;
      const pending = action?.endsWith('-skip') ? 7 : 0;
      const deferred = action === 'activate-skip' ? 3 : 0;
      if (path === preview) return route.fulfill({ json: {
        ok: true, action, pending, deferred, ticket: 'ticket-' + body.version, ...run.badPreview
      } });
      if (run.gate) await run.gate.promise;
      if (run.fault === 'conflict') return route.fulfill({ status: 409, json: { error: marker } });
      if (path === '/api/pause') run.paused = true;
      else if (path === '/api/runtime') run.mode = 'observe';
      else if (action === 'activate-skip') run.mode = 'active';
      else if (action === 'resume' || action === 'resume-skip') run.paused = run.recovery = false;
      if (run.legacy) return route.fulfill({ json: path === '/api/pause'
        ? { ok: true, paused: run.paused } : { ok: true, mode: run.mode } });
      if (run.fault === 'disconnect') return route.abort();
      if (run.fault === 'incomplete') return route.fulfill({ json: { ok: true, raw: marker } });
      return route.fulfill({ json: { ok: true, mode: run.mode, paused: run.paused, pending, deferred, ...run.badReceipt } });
    }
    run.denied.push(request.method());
    await route.abort();
  });
  await page.goto('/');
  await poll(page);
  await expect(page.locator('#pause-btn')).toHaveText(run.paused ? '恢复' : '暂停');
  return run;
}

async function clean(page, run) {
  await expect(page.locator('body')).not.toContainText(marker);
  expect(run.errors).toEqual([]);
  expect(run.denied).toEqual([]);
}

test('暂停、普通恢复、观察均只改目标字段，回执在途不重复提交', async ({ page, baseURL }) => {
  const run = await controls(page, baseURL, { paused: false, mode: 'active' });
  const pause = page.locator('#pause-btn');
  await pause.click();
  await expect(page.locator('#banner-resume-btn')).toBeEnabled();
  run.gate = Promise.withResolvers();
  const version = run.version;
  await page.locator('#banner-resume-btn').click();
  try {
    await expect.poll(() => run.posts.length).toBe(2);
    await poll(page);
    await expect(pause).toBeDisabled();
    await expect(page.locator('#banner-resume-read-btn')).toBeDisabled();
    await expect(page.locator('#runtime-mode')).toBeDisabled();
    await pause.evaluate(el => el.click());
  } finally { run.gate.resolve(); }
  await expect(pause).toHaveText('暂停');
  await page.locator('#runtime-mode').selectOption('observe');
  await expect(page.locator('#runtime-mode')).toHaveValue('observe');
  expect(run.posts).toEqual([
    { path: '/api/pause', body: { paused: true } },
    { path: endpoint, body: { version, action: 'resume', paused: false } },
    { path: '/api/runtime', body: { mode: 'observe' } }
  ]);
  await clean(page, run);
});

test('标读预览冻结点击版本，轮询不能换票或解锁；只标读当前可处理的未读', async ({ page, baseURL }) => {
  const run = await controls(page, baseURL);
  await page.locator('#banner-resume-read-btn').click();
  await expect(page.locator('.u-pre-wrap').filter({ hasText: '当前可处理的未读 7 条' })).toBeVisible();
  const { version } = run.posts[0].body;
  await poll(page);
  expect(run.version).not.toBe(version);
  await expect(page.locator('#pause-btn')).toBeDisabled();
  await expect(page.locator('#banner-resume-btn')).toBeDisabled();
  await accept(page);
  await expect(page.locator('#pause-btn')).toHaveText('暂停');
  await expect(page.locator('#banner')).toContainText('本次已标读可处理的未读 7 条');
  expect(run.posts).toEqual([
    { path: preview, body: { action: 'resume-skip', version } },
    { path: endpoint, body: { action: 'resume-skip', version, ticket: 'ticket-' + version } }
  ]);
  await clean(page, run);
});

test('启用取消返回最新状态，确认后不追随异地启用再观察', async ({ page, baseURL }) => {
  const run = await controls(page, baseURL, { paused: false });
  const select = page.locator('#runtime-mode');
  await select.selectOption('active');
  await expect(page.locator('.model-modal-overlay:not(.closing) [data-confirm-cancel]')).toBeVisible();
  run.mode = 'active';
  await poll(page);
  await cancel(page);
  await expect(select).toBeEnabled();
  await expect(select).toHaveValue('active');
  run.mode = 'observe';
  await poll(page);
  await select.selectOption('active');
  await expect(page.locator('.model-modal-overlay:not(.closing) [data-confirm-accept]')).toBeVisible();
  run.mode = 'active';
  await poll(page);
  run.mode = 'observe';
  await poll(page);
  await accept(page);
  await expect(page.locator('#banner')).toContainText('未提交');
  expect(run.posts.map(p => p.path)).toEqual([preview, preview]);
  await clean(page, run);
});

for (const width of [320, 390]) {
  test('手机 ' + width + ' 快捷启用保留独占确认、待处理和延迟范围，两处入口共用忙状态', async ({ page, baseURL }) => {
    const run = await controls(page, baseURL, { width, paused: false });
    await page.locator('#ac6-mob-title-btn').click();
    const sheet = page.locator('#ac6-status-sheet');
    await sheet.locator('[data-ac6-mode="active"]').click();
    await expect(sheet).toBeHidden();
    await expect(page.locator('.u-pre-wrap').filter({ hasText: '旧实例已停用' })).toContainText('待处理 7 条、延迟 3 条');
    const { version } = run.posts[0].body;
    await poll(page);
    run.gate = Promise.withResolvers();
    await accept(page);
    try {
      await page.locator('[data-ac6-dock="__more__"]').click();
      await expect(page.locator('#ac6-nav-sheet [data-ac6-action="pause"]')).toBeDisabled();
      await expect(page.locator('#ac6-nav-sheet [data-ac6-mode="observe"]')).toBeDisabled();
    } finally { run.gate.resolve(); }
    const pause = page.locator('#ac6-nav-sheet [data-ac6-action="pause"]');
    await expect(pause).toBeEnabled();
    await expect(page.locator('#banner')).toContainText('本次已标读待处理 7 条、延迟 3 条');
    await pause.click();
    await expect(page.locator('#banner-resume-btn')).toBeEnabled();
    expect(run.posts).toEqual([
      { path: preview, body: { version, action: 'activate-skip' } },
      { path: endpoint, body: { action: 'activate-skip', version, ticket: 'ticket-' + version,
        mode: 'active', confirmExclusive: true, skipBacklog: true } },
      { path: '/api/pause', body: { paused: true } }
    ]);
    await clean(page, run);
  });
}

test('不完整预览和旧端禁用危险按钮，仍可紧急暂停和观察', async ({ page, baseURL }) => {
  const run = await controls(page, baseURL, { badPreview: { deferred: 1, ticket: marker } });
  await page.locator('#banner-resume-read-btn').click();
  await expect(page.locator('#banner')).toContainText('未提交');
  run.legacy = true;
  await poll(page);
  await expect(page.locator('#banner-resume-read-btn')).toBeDisabled();
  await expect(page.locator('#pause-btn')).toBeDisabled();
  run.paused = false;
  run.mode = 'active';
  await poll(page);
  await page.locator('#pause-btn').click();
  await expect(page.locator('#pause-btn')).toHaveText('恢复');
  await page.locator('#runtime-mode').selectOption('observe');
  await expect(page.locator('#runtime-mode')).toHaveValue('observe');
  expect(run.posts.map(p => p.path)).toEqual([preview, '/api/pause', '/api/runtime']);
  await clean(page, run);
});

test('恢复待核实时保留普通恢复，无标读、无启用', async ({ page, baseURL }) => {
  const run = await controls(page, baseURL, { recovery: true });
  await expect(page.locator('#banner')).toContainText('请先核对');
  await expect(page.locator('#banner-resume-read-btn')).toBeDisabled();
  await expect(page.locator('#runtime-mode')).toBeDisabled();
  await page.locator('#pause-btn').click();
  await expect(page.locator('.model-modal-overlay:not(.closing)')).toContainText('恢复后仍为观察模式，不会启用回复');
  await cancel(page);
  await page.locator('#banner-resume-btn').click();
  await accept(page);
  await expect(page.locator('#pause-btn')).toHaveText('暂停');
  expect(run.posts).toEqual([{ path: endpoint, body: { version: expect.any(String), action: 'resume', paused: false } }]);
  await clean(page, run);
});

for (const fault of ['incomplete', 'disconnect', 'conflict']) {
  test(fault + ' 只读核对实际状态，不回显错误原文或重试', async ({ page, baseURL }) => {
    const run = await controls(page, baseURL, { fault });
    await page.locator('#banner-resume-btn').click();
    const notice = page.locator('#banner [role="status"]');
    await expect(notice).toContainText('未自动重试');
    await expect(notice).toContainText(fault === 'conflict' ? '已暂停' : '未暂停');
    await poll(page);
    expect(run.posts.map(p => p.path)).toEqual([endpoint]);
    await clean(page, run);
  });
}

test('中断仅显示最后一次确认的进度，进度换代后旧确认作废', async ({ page, baseURL }) => {
  const run = await controls(page, baseURL, { recovery: true, mode: 'active' });
  const banner = page.locator('#banner');
  for (const [recoveryStage, progress] of [
    ['prepared', '操作已准备'], ['history', '已关闭历史排除区间'],
    ['config', '已保存配置'], ['committed', '已完成提交，待收尾']
  ]) {
    run.recoveryStage = recoveryStage;
    await poll(page);
    await expect(banner).toContainText('最后确认的进度为“' + progress + '”');
    await expect(banner).not.toContainText('未提交');
    await expect(page.locator('#banner-resume-read-btn')).toBeDisabled();
  }
  await page.locator('#pause-btn').click();
  run.recoveryStage = marker;
  await poll(page);
  await expect(banner).not.toContainText('最后确认');
  await accept(page);
  await expect(banner).toContainText('确认已失效');
  await page.locator('#runtime-mode').selectOption('observe');
  await expect(page.locator('#runtime-mode')).toBeDisabled();
  expect(run.posts).toEqual([{ path: '/api/runtime', body: { mode: 'observe' } }]);
  await clean(page, run);
});

test('状态字段缺失或不一致均禁止恢复、跳过与启用，仍可紧急停止', async ({ page, baseURL }) => {
  const run = await controls(page, baseURL);
  const pause = page.locator('#pause-btn');
  const mode = page.locator('#runtime-mode');
  for (const badControl of [
    { version: ' ' }, { recovery: undefined }, { recovery: 'false' }, { mode: 'active' }, { paused: false }
  ]) {
    run.badControl = badControl;
    await poll(page);
    await expect(pause).toBeDisabled();
    await expect(mode).toBeDisabled();
    await expect(page.locator('#banner-resume-btn')).toBeDisabled();
    await expect(page.locator('#banner-resume-read-btn')).toBeDisabled();
  }
  run.badStatus = { paused: undefined, orchestrator: undefined };
  await poll(page);
  await expect(pause).toHaveText('紧急暂停');
  await expect(mode.locator('[value="active"]')).toBeDisabled();
  await pause.click();
  await expect.poll(() => run.posts.length).toBe(1);
  await mode.selectOption('observe');
  await expect.poll(() => run.posts.length).toBe(2);
  expect(run.posts).toEqual([
    { path: '/api/pause', body: { paused: true } },
    { path: '/api/runtime', body: { mode: 'observe' } }
  ]);
  await clean(page, run);
});

test('暂停与观察连续触发只写一次，停止回执不全明确提示未核实持久化', async ({ page, baseURL }) => {
  const run = await controls(page, baseURL, { mode: 'active', paused: false, fault: 'incomplete' });
  const pause = page.locator('#pause-btn');
  const mode = page.locator('#runtime-mode');
  run.gate = Promise.withResolvers();
  try {
    await pause.evaluate(button => { button.click(); button.click(); });
    await expect.poll(() => run.posts.length).toBe(1);
    await poll(page);
    await expect(pause).toBeDisabled();
    await expect(mode).toBeDisabled();
    await mode.evaluate(select => {
      select.value = 'observe';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await expect(mode).toHaveValue('active');
  } finally { run.gate.resolve(); }
  const notice = page.locator('#banner [role="status"]');
  await expect(notice).toContainText('未核实停用是否已保存');
  await expect(notice).toContainText('已暂停');
  await pause.evaluate(button => button.dispatchEvent(new MouseEvent('click', { detail: 2, bubbles: true })));
  await poll(page);
  expect(run.posts).toEqual([{ path: '/api/pause', body: { paused: true } }]);
  await clean(page, run);
});

test('恢复回执后等新一轮读取，不沿用写入前已发出的轮询', async ({ page, baseURL }) => {
  const run = await controls(page, baseURL);
  const gate = run.holdRead = { ...Promise.withResolvers(), started: Promise.withResolvers() };
  const version = run.version;
  const oldRead = poll(page);
  try {
    await gate.started.promise;
    await page.locator('#banner-resume-btn').click();
    await expect.poll(() => run.paused).toBe(false);
    await expect(page.locator('#pause-btn')).toBeDisabled();
  } finally { gate.resolve(); }
  await oldRead;
  await expect(page.locator('#pause-btn')).toHaveText('暂停');
  await expect(page.locator('#pause-btn')).toBeEnabled();
  await expect(page.locator('#banner')).toBeHidden();
  expect(run.posts).toEqual([{ path: endpoint, body: { version, action: 'resume', paused: false } }]);
  await clean(page, run);
});

test('恢复后状态读失败不自动重试，可再紧急暂停并只读核实', async ({ page, baseURL }) => {
  const run = await controls(page, baseURL, { mode: 'active' });
  run.unreadable = true;
  await page.locator('#banner-resume-btn').click();
  await expect(page.locator('#banner')).toContainText('操作结果待核实');
  const pause = page.locator('#pause-btn');
  await expect(pause).toHaveText('紧急暂停');
  await expect(page.locator('#runtime-mode [value="active"]')).toBeDisabled();
  run.unreadable = false;
  await pause.click();
  await expect(pause).toHaveText('恢复');
  await poll(page);
  expect(run.posts.map(p => p.path)).toEqual([endpoint, '/api/pause']);
  expect(run.posts[1].body).toEqual({ paused: true });
  await clean(page, run);
});

test('标读回执的两类数量不能相抵，实际启用也不算标读已核实', async ({ page, baseURL }) => {
  const run = await controls(page, baseURL, { paused: false, badReceipt: { pending: 8, deferred: 2 } });
  await page.locator('#runtime-mode').selectOption('active');
  await accept(page);
  await expect(page.locator('#banner [role="status"]')).toContainText('未自动重试');
  await expect(page.locator('#banner [role="status"]')).toContainText('启用模式，未暂停');
  await poll(page);
  expect(run.posts.map(p => p.path)).toEqual([preview, endpoint]);
  await clean(page, run);
});

test('预览缺票、动作不符或数量无效均不打开确认，不提交', async ({ page, baseURL }) => {
  const run = await controls(page, baseURL);
  for (const badPreview of [
    { ticket: undefined }, { action: 'activate-skip' }, { pending: -1 }, { pending: 0.5 },
    { deferred: undefined }, { ok: undefined }
  ]) {
    run.badPreview = badPreview;
    await page.locator('#banner-resume-read-btn').click();
    await expect(page.locator('#banner')).toContainText('未提交');
    await expect(page.locator('[data-confirm-accept]')).toHaveCount(0);
  }
  expect(run.posts.map(p => p.path)).toEqual(Array(6).fill(preview));
  await clean(page, run);
});

for (const oldScript of Object.keys(older)) {
  test('交错加载 ' + oldScript + ' 旧脚本时暂停不会误发恢复，观察不带跳过', async ({ page, baseURL }) => {
    const run = await controls(page, baseURL, { oldScript, mode: 'active', paused: false, legacy: oldScript === '/pages/app-banner.js' });
    expect(run.loadedOld).toBe(true);
    const pause = page.locator('#pause-btn');
    const mode = page.locator('#runtime-mode');
    await pause.click();
    await expect(pause).toHaveText('恢复');
    await expect(pause).toBeDisabled();
    await expect(page.locator('#banner-resume-read-btn')).toBeDisabled();
    await mode.selectOption('observe');
    await expect(mode).toHaveValue('observe');
    await expect(mode).toBeDisabled();
    expect(run.posts.map(p => p.path)).toEqual(['/api/pause', '/api/runtime']);
    expect(run.posts[0].body).toEqual({ paused: true });
    expect(run.posts[1].body.mode).toBe('observe');
    expect(run.posts[1].body.skipBacklog).toBeFalsy();
    await clean(page, run);
  });
}

test('旧手机快捷按钮遇到旧后端可以暂停，不能反向触发恢复', async ({ page, baseURL }) => {
  const run = await controls(page, baseURL, { oldMobile: true, width: 390, legacy: true, mode: 'active', paused: false });
  expect(run.loadedOld).toBe(true);
  if (process.env.QQ_AGENT_RUNTIME_BASE_UI) await page.locator('#ac6-mob-title-btn').click();
  const shortcut = page.locator('#ac6-status-sheet [data-ac6-action="pause"]');
  await shortcut.evaluate(button => button.click());
  await expect(page.locator('#pause-btn')).toHaveText('恢复');
  await expect(page.locator('#pause-btn')).toBeDisabled();
  await shortcut.evaluate(button => button.click());
  await poll(page);
  expect(run.posts).toEqual([{ path: '/api/pause', body: { paused: true } }]);
  await clean(page, run);
});

test('手机从中断的启用模式恢复前提示可能发送与补处理，取消不写入', async ({ page, baseURL }) => {
  const run = await controls(page, baseURL, { width: 320, mode: 'active', recovery: true, recoveryStage: 'config' });
  const sheet = page.locator('#ac6-status-sheet');
  const question = page.locator('.model-modal-overlay:not(.closing) [class="u-pre-wrap"]');
  await page.locator('#ac6-mob-title-btn').click();
  await expect(sheet.locator('[data-ac6-mode="active"]')).toBeDisabled();
  await expect(sheet.locator('[data-ac6-mode="observe"]')).toBeEnabled();
  await sheet.locator('[data-ac6-action="pause"]').click();
  await expect(sheet).toBeHidden();
  await expect(question).toContainText('当前为启用模式，恢复后可能发送回复并补处理尚未标读的消息');
  await expect(question).toContainText('本次不会额外标读积压');
  await cancel(page);
  await expect(page.locator('#banner-resume-btn')).toBeEnabled();
  expect(run.posts).toEqual([]);
  await page.locator('#banner-resume-btn').click();
  await accept(page);
  await expect(page.locator('#pause-btn')).toHaveText('暂停');
  expect(run.posts).toEqual([{ path: endpoint, body: { version: expect.any(String), action: 'resume', paused: false } }]);
  await clean(page, run);
});

test('旧横幅与新后端交错时独立展示停用回执和中断进度，不允许恢复或标读', async ({ page, baseURL }) => {
  const run = await controls(page, baseURL, {
    oldScript: '/pages/app-banner.js', mode: 'active', paused: false, fault: 'incomplete'
  });
  const notice = page.locator('#runtime-compat-notice[role="status"]');
  await expect(notice).toBeVisible();
  await expect(notice).toContainText('控制台版本不一致');
  await page.locator('#pause-btn').click();
  await expect(notice).toContainText('未核实停用是否已保存');
  await expect(notice).toContainText('当前为启用模式，已暂停');
  await expect(page.locator('#pause-btn')).toBeDisabled();
  await expect(page.locator('#banner-resume-read-btn')).toBeDisabled();
  await expect(page.locator('#banner')).toBeHidden();
  run.recovery = true;
  run.recoveryStage = 'config';
  await poll(page);
  await expect(notice).toContainText('最后确认的进度为“已保存配置”');
  await page.locator('#runtime-mode').selectOption('observe');
  await expect(notice).toContainText('当前为观察模式，已暂停');
  await expect(page.locator('#runtime-mode')).toBeDisabled();
  expect(run.posts).toEqual([
    { path: '/api/pause', body: { paused: true } }, { path: '/api/runtime', body: { mode: 'observe' } }
  ]);
  await clean(page, run);
});

test('重新打开页面仍提示停用配置未确认保存，原因变化后不回显原文', async ({ page, baseURL }) => {
  const run = await controls(page, baseURL, { mode: 'active', badStatus: { pauseReason: 'runtime-save-failed' } });
  const banner = page.locator('#banner');
  await expect(banner).toContainText('当前进程已暂停，停用设置未能确认保存。重启前请先核对配置。');
  await expect(banner).not.toContainText('runtime-save-failed');
  await page.reload();
  await poll(page);
  await expect(banner).toContainText('重启前请先核对配置');
  run.badStatus = { pauseReason: marker };
  await poll(page);
  await expect(banner).not.toContainText('未能确认保存');
  expect(run.posts).toEqual([]);
  await clean(page, run);
});
