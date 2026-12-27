import { test, expect } from '@playwright/test';
import { collectPageErrors, login, switchTo } from './helpers.mjs';

for (const width of [1280, 390]) {
  test(`read-only runtime panel loads authenticated counters and preserves expanded ranges at ${width}px`, async ({ page }) => {
    const errors = collectPageErrors(page);
    await page.setViewportSize({ width, height: 860 });
    await login(page);
    await page.goto('/');
    await switchTo(page, 'control');
    const card = page.locator('#runtime-diagnostics');
    await expect(card.locator('#runtime-state')).toContainText('进程已运行');
    await expect(card.locator('#runtime-panel')).toContainText('OneBot');
    await expect(card.locator('#runtime-panel')).toContainText('媒体槽位');
    await card.locator('[data-rt="media"] > summary').click();
    await card.locator('[data-rt="queue"] > summary').click();
    await card.locator('[data-rt="db"] > summary').click();
    await expect(card.getByText('Fish 语音')).toBeVisible();
    const calls = [];
    await page.route('**/api/runtime-diagnostics', async route => {
      calls.push(route.request().method());
      const response = await route.fetch();
      const snapshot = await response.json();
      const buckets = snapshot.media.stages.queue.buckets.map((_n, i) => Number(i === snapshot.media.boundsMs.length));
      Object.assign(snapshot.media.stages.queue, { count: 1, buckets, p95Ms: null, overflow: true });
      await route.fulfill({ response, json: snapshot });
    });
    await card.locator('#runtime-refresh').click();
    const range = card.locator('[data-rt="queue"]');
    await expect(range.locator('progress').first()).toBeVisible();
    await expect(range.locator('summary')).toContainText('> 60 秒');
    await expect(card.getByText('Fish 语音')).toBeVisible();
    expect(calls).toEqual(['GET']);
    await card.locator('[data-rt="link"] > summary').click();
    await card.locator('[data-rt="memory"] > summary').click();
    await expect(card.getByText('安全摘录轮数')).toBeVisible();
    await expect(card.getByText('主聊天', { exact: true })).toBeVisible();
    expect(await card.evaluate(node => [node, ...node.querySelectorAll('details, .rt-grid, li')]
      .every(item => item.scrollWidth <= item.clientWidth + 1))).toBe(true);
    expect(errors).toEqual([]);
  });
}

test('narrow runtime panel shows seven anonymous checks, retry and finite bucket bounds', async ({ page }) => {
  const endpoint = '/api/runtime-diagnostics';
  await page.setViewportSize({ width: 320, height: 760 });
  expect((await page.request.get(endpoint)).status()).toBe(401);
  await login(page);
  const errors = collectPageErrors(page);
  const calls = [];
  await page.route('**/api/runtime-diagnostics', async route => {
    const response = await route.fetch();
    const snapshot = await response.json();
    calls.push(route.request().method());
    if (calls.length === 2) {
      await route.fulfill({ response, json: { error: 'private-sentinel' } });
      return;
    }
    Object.assign(snapshot.reconnect, { lastResult: 'partial_failed', succeededChats: 4,
      failedChats: 1, reasons: { uid_unresolved: 1, 'private-sentinel': 1 } });
    snapshot.media.spool = { active: 1, streamed: 4, streamedBytes: 2097152, lowSpace: 1, path: 'private-sentinel' };
    Object.assign(snapshot.workspace, { active: true, scanned: 4, removed: 1, live: 2, unknown: 1 });
    Object.assign(snapshot.databases, { checked: 7, ok: 6, stale: true, ageMs: 1200000 });
    for (const item of snapshot.databases.items) {
      item.state = item.key === 'fish' ? 'invalid' : 'ok';
    }
    const bounds = snapshot.media.boundsMs;
    const buckets = [...bounds.map(bound => bound === 250 ? 19 : 0), 1];
    Object.assign(snapshot.media.stages.download, { count: 20, buckets, p95Ms: 250, overflow: false, maxMs: 62000 });
    await route.fulfill({ response, json: snapshot });
  });
  await page.goto('/');
  await switchTo(page, 'control');
  const card = page.locator('#runtime-diagnostics');
  const refresh = card.locator('#runtime-refresh');
  await expect(card.locator('.rt-strip')).toContainText('6 / 7 通过');
  await expect(card.locator('.rt-strip')).toContainText('已过期');
  await card.locator('[data-rt="db"] > summary').click();
  await card.locator('[data-rt="link"] > summary').click();
  await expect(card.locator('[data-rt="link"]')).toContainText('部分成功');
  await expect(card.locator('[data-rt="link"]')).toContainText('私聊身份未解析');
  await card.locator('[data-rt="workspace"] > summary').click();
  const files = card.locator('[data-rt="workspace"]');
  for (const label of ['已清理 1', '4 件', '2.0 MiB 已完成', '磁盘保护拒绝']) await expect(files).toContainText(label);
  await expect(files).not.toContainText('private-sentinel');
  await expect(card).not.toContainText('private-sentinel');
  expect(await card.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  const dbRows = card.locator('[data-rt="db"] .rt-metric');
  await expect(dbRows).toHaveCount(7);
  await expect(dbRows.filter({ hasText: 'Fish 语音' })).toContainText('检查失败');
  await expect(dbRows.filter({ hasText: '正常' })).toHaveCount(6);
  await refresh.click();
  await expect(card.locator('#runtime-state')).toContainText('暂时不可用');
  await expect(card.locator('#runtime-panel')).toBeEmpty();
  await expect(card).not.toContainText('private-sentinel');
  await refresh.click();
  await card.locator('[data-rt="media"] > summary').click();
  const stage = card.locator('[data-rt="download"]');
  await expect(stage.locator('summary')).toContainText('≤ 250 ms');
  await stage.locator('summary').click();
  await expect(stage.locator('progress')).toHaveCount(16);
  expect(await card.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  expect(calls).toEqual(['GET', 'GET', 'GET']);
  expect(errors).toEqual([]);
});
