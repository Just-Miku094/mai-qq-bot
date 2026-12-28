import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { collectPageErrors, login, switchTo } from './helpers.mjs';

test.use({ acceptDownloads: true });
const marker = 'private-diagnostic-canary';

for (const width of [320, 390, 1280]) {
  test('anonymous communications, local JSON download and refresh at ' + width, async ({ page }) => {
    const errors = collectPageErrors(page);
    await page.setViewportSize({ width, height: 840 });
    await login(page);
    const reads = [];
    let expected;
    await page.route('**/api/runtime-diagnostics', async route => {
      const response = await route.fetch();
      const snapshot = await response.json();
      reads.push(route.request().method());
      const c = snapshot.communications;
      const { fish } = c;
      c.pendingSettlements = 2;
      c.llm.attempts = 13;
      c.preview.disconnected = 7;
      c.voice.recalled = 3;
      fish.failures.upstream429 = 1;
      fish.failures.window = 2;
      fish.count = 20;
      const overflow = reads.length === 2;
      fish.latency = {
        buckets: [...fish.boundsMs.map(bound => bound === 250 ? overflow ? 18 : 19 : 0), overflow ? 2 : 1],
        overflow, p95Ms: overflow ? null : 250
      };
      expected = { communications: structuredClone(c) };
      for (const row of [snapshot, c, c.llm, c.voice, c.preview, fish, fish.latency, fish.failures]) {
        row[marker] = 9;
        row.error = '<b>' + marker + '</b>';
      }
      if (reads.length === 3) c.voice.sent = marker;
      if (reads.length === 4) delete snapshot.communications;
      await route.fulfill({ response, json: snapshot });
    });
    await page.goto('/');
    await switchTo(page, 'control');
    const card = page.locator('#runtime-diagnostics');
    const box = card.locator('[data-rt="communications"]');
    await expect(box.locator(':scope > summary')).toContainText('日账待结算 2');
    await box.locator(':scope > summary').click();
    for (const group of ['preview', 'fish', 'voice', 'llm']) {
      await box.locator('[data-rt="comm-' + group + '"] > summary').click();
    }
    const histogram = box.locator('[data-rt="fish-latency"]');
    await expect(histogram.locator('summary')).toContainText('≤ 250 ms');
    await histogram.locator('summary').click();
    await expect(histogram.locator('progress')).toHaveCount(16);
    for (const text of ['上游 429', '本地窗口拒绝', '进入退避', '撤回中止', '取消或断网']) {
      await expect(box.getByText(text, { exact: true })).toBeVisible();
    }
    expect(await box.evaluate(el => [el, ...el.querySelectorAll('details,li,dl,dt,dd,button')].every(
      item => item.scrollWidth <= item.clientWidth + 1))).toBe(true);
    const download = async () => {
      const done = page.waitForEvent('download');
      await box.getByRole('button', { name: '导出通信统计' }).click();
      const file = await done;
      expect(file.suggestedFilename()).toBe('communications.json');
      const body = await readFile(await file.path(), 'utf8');
      expect(body).not.toContain(marker);
      expect(JSON.parse(body)).toEqual(expected);
    };
    await download();
    expect(reads).toEqual(['GET']);
    const refresh = card.locator('#runtime-refresh');
    await refresh.click();
    await expect(histogram.locator('summary')).toContainText('> 60 秒');
    await expect(histogram.locator('progress').first()).toBeVisible();
    await refresh.click();
    await expect(box.locator('[data-rt="comm-voice"]')).toContainText('暂不可用');
    expected.communications.voice = null;
    expect(await card.innerHTML()).not.toContain(marker);
    await download();
    await refresh.click();
    await expect(box).toHaveCount(0);
    await expect(card.locator('#runtime-export')).toHaveCount(0);
    await expect(card.locator('.rt-strip')).toContainText('OneBot');
    expect(reads).toEqual(['GET', 'GET', 'GET', 'GET']);
    expect(errors).toEqual([]);
  });
}
