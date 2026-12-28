import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { collectPageErrors, login, switchTo } from './helpers.mjs';

test.use({ acceptDownloads: true });
const marker = 'video-private-canary';

function sample(video, overflow) {
  const row = video.process;
  Object.assign(video.quota, { state: 'ready', used: 11, remaining: 1 });
  Object.assign(row, { entered: 21, active: 1, ended: 20, usageUnknown: 1 });
  Object.assign(row.outcomes, { ok: 14, busy: 1, budget: 2, recalled: 1, recognitionTimeout: 2 });
  Object.assign(row.tickets, { ok: 17, budget: 2 });
  Object.assign(row.download, { ok: 16, interrupted: 1 });
  Object.assign(row.recognition, { ok: 14, timeout: 2 });
  row.interruptions.download = 1;
  for (const [stage, count] of Object.entries({ total: 20, ticket: 19, download: 17, recognition: 16 })) {
    const tail = stage === 'total' && overflow;
    const buckets = Array(16).fill(0);
    buckets[6] = count - (stage === 'total' ? tail ? 2 : 1 : 0);
    buckets[15] = count - buckets[6];
    row.latency[stage] = { count, buckets, overflow: tail, p95Ms: tail ? null : 250 };
  }
  for (const item of [video, video.quota, row, row.outcomes, row.download, row.interruptions, row.latency.total]) {
    item[marker] = 1;
    item.raw = '<svg onload="' + marker + '()">';
  }
}

for (const width of [320, 390, 1280]) {
  test('video: durable tickets, restart-local counts, latency and old server at ' + width, async ({ page }) => {
    const errors = collectPageErrors(page);
    await page.setViewportSize({ width, height: 840 });
    await login(page);
    const reads = [];
    let expected;
    await page.route('**/api/runtime-diagnostics', async route => {
      const response = await route.fetch();
      const snapshot = await response.json();
      reads.push(route.request().method());
      const { video } = snapshot;
      if (reads.length === 1) {
        expect(video.quota).toEqual({ state: 'missing' });
        expect(video.process.entered).toBe(0);
      } else if (reads.length <= 4) {
        sample(video, reads.length === 3);
        expected = { communications: snapshot.communications };
        if (reads.length === 4) {
          video.quota.used = Number.MAX_SAFE_INTEGER + 1;
          video.process.outcomes.recalled = marker;
        }
      } else if (reads.length === 5) {
        Object.assign(video.quota, { state: 'ready', used: 12, remaining: 0 });
        video.process.latency.total.p95Ms = marker;
      } else if (reads.length === 6) {
        video.quota = { state: marker };
      } else delete snapshot.video;
      await route.fulfill({ response, json: snapshot });
    });
    await page.goto('/');
    await switchTo(page, 'control');
    const card = page.locator('#runtime-diagnostics');
    const box = card.locator('[data-rt="video"]');
    const title = box.locator(':scope > summary');
    const total = box.locator('[data-rt="video-total"]');
    const refresh = card.locator('#runtime-refresh');
    await expect(title).toContainText('尚无票库');
    await title.click();
    await expect(box).not.toContainText('剩余');
    for (const stage of ['total', 'ticket', 'download', 'recognition']) {
      await box.locator('[data-rt="video-' + stage + '"] > summary').click();
    }
    await expect(total).toContainText('P95 —');
    await expect(box.locator('progress')).toHaveCount(0);
    await refresh.click();
    await expect(title).toContainText('剩余 1 / 12 票');
    await expect(total.locator('summary')).toContainText('≤ 250 ms');
    await expect(box.locator('progress')).toHaveCount(64);
    for (const text of ['已撤回', '停服排空', '时长超限', '上游不可用', '用量未知 1', '在途 1 · 已结束 20']) {
      await expect(box.getByText(text, { exact: true }).first()).toBeVisible();
    }
    expect(await box.evaluate(el => [el, ...el.querySelectorAll('details,summary,li,dl,dt,dd,.rt-metric')].every(
      item => item.scrollWidth <= item.clientWidth + 1))).toBe(true);
    await refresh.click();
    await expect(total.locator('summary')).toContainText('> 60 秒');
    await expect(total.locator('progress').first()).toBeVisible();
    expect(await card.innerHTML()).not.toContain(marker);
    await card.locator('[data-rt="communications"] > summary').click();
    const downloaded = page.waitForEvent('download');
    await card.getByRole('button', { name: '导出通信统计' }).click();
    const body = await readFile(await (await downloaded).path(), 'utf8');
    expect(body).not.toContain(marker);
    expect(JSON.parse(body)).toEqual(expected);
    await refresh.click();
    await expect(title).toContainText('额度未知');
    await expect(box).toContainText('点播统计暂不可用');
    expect(await card.innerHTML()).not.toContain(marker);
    await refresh.click();
    await expect(title).toContainText('剩余 0 / 12 票');
    await expect(box).toContainText('点播统计暂不可用');
    expect(await card.innerHTML()).not.toContain(marker);
    await refresh.click();
    await expect(title).toContainText('额度未知');
    await expect(total).toContainText('P95 —');
    expect(await card.innerHTML()).not.toContain(marker);
    await refresh.click();
    await expect(box).toHaveCount(0);
    await expect(card.locator('.rt-strip')).toContainText('OneBot');
    await expect(card.locator('#runtime-export')).toBeVisible();
    expect(reads).toEqual(Array(7).fill('GET'));
    expect(errors).toEqual([]);
  });
}
