/* global document, window */
import { test, expect } from '@playwright/test';
import { collectPageErrors, login, switchTo } from './helpers.mjs';

const overview = '#pc7-overview-deck';
const usage = '#pc7-usage-deck';
const refresh = '[data-pc7-refresh]';

function quota(percent, offset = 0) {
  const fetchedAt = Date.parse('2026-01-01T01:02:03Z') + offset * 1000;
  return {
    available: true, reason: 'ok', fetchedAt, attemptedAt: fetchedAt,
    gemini: { remainingPct: percent, resetCountdown: '35分钟' },
    claude: { remainingPct: 100, resetCountdown: '未知', minutesToReset: null },
    weekly: {
      gemini: { source: 'google_official', remainingPct: 60, resetCountdown: '2天' },
      claude: { source: 'google_official', remainingPct: 22, resetCountdown: '1天' }
    }
  };
}

function barrier() {
  let ready;
  const wait = new Promise(resolve => { ready = resolve; });
  return { wait, ready };
}

async function simulated(page, initial, respond) {
  const requests = [];
  const errors = collectPageErrors(page);
  const data = { quota: initial, isAcp: true };
  await login(page);
  for (const prefix of ['', 'maibot/']) {
    await page.route('**/api/' + prefix + 'status', async route => {
      const response = await route.fetch();
      const body = await response.json();
      await route.fulfill({ response, json: { ...body, proTurbo: { ...body.proTurbo, ...data } } });
    });
  }
  await page.route('**/api/maibot/pro-turbo/refresh', async route => {
    requests.push(route.request().postDataJSON());
    const q = await respond(requests.length);
    if (q === 'offline') return route.abort('failed');
    data.quota = q;
    await route.fulfill({ json: { ok: Boolean(q?.available && !q.stale), proTurbo: data } });
  });
  await page.goto('/');
  await expect(page.locator(overview)).toBeVisible();
  return { requests, errors, data };
}

test('首次打开只看缓存，手动查询共用一笔请求，用量页与设置页同步结果', async ({ page }) => {
  const gate = barrier();
  const { requests, errors } = await simulated(page, null, async index => {
    if (index === 1) await gate.wait;
    return quota(70 - index, index);
  });
  const deck = page.locator(overview);
  await expect(deck.locator('.pc7-sync')).toContainText('点击「刷新额度」');
  expect(requests).toHaveLength(0);
  await deck.locator(refresh).click();
  try {
    await expect(deck.locator('.pc7-sync')).toContainText('正在同步额度');
    await expect(deck.locator(refresh)).toHaveAttribute('aria-busy', 'true');
    await deck.locator(refresh).evaluate(b => { b.click(); b.click(); });
    expect(requests).toEqual([{ manual: true }]);
  } finally { gate.ready(); }
  await expect(deck.locator('.pc7-sync')).toContainText('上次同步');
  await expect(deck.locator('.is-gemini .pc7-gauge-val')).toHaveText('69.0%');
  await expect(deck.locator('.is-claude .pc7-gauge-foot')).toContainText('未提供重置时间');
  await deck.locator('[data-pc7-jump="usage"]').click();
  const detail = page.locator(usage);
  await expect(detail).toBeVisible();
  await expect(detail.locator('.is-gemini .pc7-gauge-val')).toHaveText('69.0%');
  await detail.locator(refresh).press('Enter');
  await expect(detail.locator('.is-gemini .pc7-gauge-val')).toHaveText('68.0%');
  await expect(detail.locator(refresh)).toBeFocused();
  await expect(page.locator('#usage-label')).toContainText('G4 68%');
  await switchTo(page, 'settings');
  await page.locator('#settings-sidebar [data-section="api"]').click();
  const panel = page.locator('#maibot-pro-turbo-box');
  await expect(panel).toBeVisible();
  await expect(panel).toContainText('68.0%');
  await page.locator('#cfg-acp-model').fill('draft-value');
  await panel.locator('#maibot-pro-refresh').click();
  await expect(panel).toContainText('67.0%');
  await expect(page.locator('#cfg-acp-model')).toHaveValue('draft-value');
  await expect(page.locator('#usage-label')).toContainText('G4 67%');
  await expect(detail.locator('.is-gemini .pc7-gauge-val')).toHaveText('67.0%');
  expect(requests).toEqual([{ manual: true }, { manual: true }, { manual: true }]);
  expect(errors).toEqual([]);
});

test('手机端登录失效会标出上次成功时间，轮询不抹掉提示，手动重试可恢复', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  const prev = quota(53.4);
  const { requests, errors } = await simulated(page, prev, index => index === 1
    ? { ...prev, attemptedAt: prev.fetchedAt + 5000, stale: true, lastError: 'quota_login_required' }
    : quota(48.8, 9));
  expect(requests).toHaveLength(0);
  const deck = page.locator(overview);
  await deck.locator(refresh).click();
  const label = deck.locator('.pc7-sync');
  await expect(label).toContainText('检查 agy 登录');
  await expect(label).toContainText('上次同步');
  await expect(label).toContainText('09:02:03');
  await expect(deck.locator('.is-gemini .pc7-gauge-val')).toHaveText('53.4%');
  await page.evaluate(() => window.QARegistry.dispatch('refreshStatus', { light: true }));
  await expect(page.locator('#usage-label')).toContainText('额度待同步');
  await expect(label).toHaveClass(/is-warning/);
  await expect(page.locator('#console-login')).not.toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
  await deck.locator(refresh).click();
  await expect(label).toContainText('上次同步');
  await expect(label).toContainText('09:02:12');
  await expect(deck.locator('.is-gemini .pc7-gauge-val')).toHaveText('48.8%');
  await expect(page.locator('#usage-label')).not.toContainText('额度待同步');
  expect(requests).toHaveLength(2);
  expect(errors).toEqual([]);
});

test('旧轮询晚于手动刷新返回仍使用新额度，断网不清空最近成功值', async ({ page }) => {
  const { requests } = await simulated(page, quota(75), i => i === 1 ? quota(55, 7) : 'offline');
  const gate = barrier();
  const started = barrier();
  await page.route('**/api/status', async route => {
    const response = await route.fetch();
    const body = await response.json();
    started.ready();
    await gate.wait;
    await route.fulfill({ response, json: { ...body, proTurbo: { ...body.proTurbo, isAcp: true, quota: quota(75) } } });
  }, { times: 1 });
  const poll = page.evaluate(() => window.QARegistry.dispatch('refreshStatus', { light: true }));
  const deck = page.locator(overview);
  const value = deck.locator('.is-gemini .pc7-gauge-val');
  try {
    await started.wait;
    await deck.locator(refresh).click();
    await expect(value).toHaveText('55.0%');
  } finally {
    gate.ready();
    await poll;
  }
  await expect(page.locator('#usage-label')).toContainText('G4 55%');
  await expect(value).toHaveText('55.0%');
  await deck.locator(refresh).click();
  await expect(deck.locator('.pc7-sync')).toContainText('检查控制台连接');
  await expect(value).toHaveText('55.0%');
  await expect(deck.locator(refresh)).toBeEnabled();
  expect(requests).toHaveLength(2);
});

test('打开过期记录、切页、切换可见性、后台缓存重置和轻量轮询均不发起查询', async ({ page }) => {
  const { requests, data, errors } = await simulated(page, { ...quota(76), stale: true }, () => quota(32, 50));
  const deck = page.locator(overview);
  await expect(deck.locator('.is-gemini .pc7-gauge-val')).toHaveText('76.0%');
  await expect(deck.locator('.pc7-sync')).toContainText('请手动刷新');
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await deck.locator('[data-pc7-jump="usage"]').click();
  await expect(page.locator(usage)).toBeVisible();
  await switchTo(page, 'overview');
  data.quota = null;
  for (let i = 0; i < 3; i++) {
    await page.evaluate(() => window.QARegistry.dispatch('refreshStatus', { light: true }));
  }
  await expect(deck.locator('.pc7-sync')).toContainText('点击「刷新额度」');
  expect(requests).toHaveLength(0);
  await deck.locator(refresh).click();
  await expect(deck.locator('.is-gemini .pc7-gauge-val')).toHaveText('32.0%');
  expect(requests).toEqual([{ manual: true }]);
  expect(errors).toEqual([]);
});

test('手动查询处于冷却时保留原时间并给出明确提示', async ({ page }) => {
  const q = quota(35);
  const { requests } = await simulated(page, q, () => ({ ...q, throttled: true }));
  const deck = page.locator(overview);
  await deck.locator(refresh).click();
  await expect(deck.locator('.pc7-sync')).toContainText('查询间隔未满');
  await expect(deck.locator('.pc7-sync')).toContainText('09:02:03');
  await expect(deck.locator('.is-gemini .pc7-gauge-val')).toHaveText('35.0%');
  expect(requests).toEqual([{ manual: true }]);
});
