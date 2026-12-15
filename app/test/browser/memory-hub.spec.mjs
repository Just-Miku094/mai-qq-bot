/* global document */
import { test, expect } from '@playwright/test';
import { login, switchTo } from './helpers.mjs';
import { E2E_GROUP } from './constants.mjs';

async function openHub(page) {
  await login(page);
  await page.goto('/');
  await switchTo(page, 'memory');
  await page.locator('#memory-items [data-key="group:' + E2E_GROUP + '"]').click();
  const panel = page.locator('.memory-hub');
  await expect(panel).toBeVisible();
  return panel;
}

test('记忆中枢 · 拒绝未登录请求，检索范围与模型区分，展示排序因素', async ({ page }) => {
  const denied = await page.request.post('/api/memory-hub/health', { data: { chatKey: 'group:' + E2E_GROUP } });
  expect(denied.status()).toBe(401);
  const hub = await openHub(page);
  await hub.locator('input').fill('开黑');
  await hub.getByText('模拟检索').click();
  await expect(hub).toContainText('没有匹配项');
  await hub.locator('select').selectOption('all');
  await hub.getByText('模拟检索').click();
  const hits = hub.locator('[data-mh-hits]');
  await expect(hits).toContainText('今晚八点老地方开黑');
  await hits.getByText('排序依据').first().click();
  await expect(hits.getByText(/文本 .*× 时效/).first()).toBeVisible();
  await hub.locator('input').fill('群晖');
  await hub.getByText('模拟检索').click();
  await expect(hits).toContainText('家庭照片');
  await hub.getByText('记忆体检').click();
  await expect(hub.locator('.mh-stats')).toBeVisible();
  await hits.getByText('排序依据').first().click();
  await hub.scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'test-results/hub-desktop.png' });
});

test('记忆中枢 · 手机端选择冲突版本、重新检索与撤销，原文保留', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const hub = await openHub(page);
  const health = hub.locator('[data-mh-health]');
  const hits = hub.locator('[data-mh-hits]');
  await hub.getByText('记忆体检').click();
  await expect(health.locator('.mh-option')).toHaveCount(2);
  const option = health.locator('.mh-option').filter({ hasText: '不喜欢香菜' });
  await expect(option.locator('small')).toContainText('不喜欢 ·');
  await option.getByText('采用此条').click();
  await page.locator('[data-confirm-accept]').click();
  await expect(option).toContainText('撤销合并');
  await expect(page.locator('[data-confirm-accept]')).toHaveCount(0);
  await hub.locator('input').fill('香菜');
  await hub.getByText('模拟检索').click();
  await expect(hits.locator('article')).toHaveCount(1);
  await expect(hits).toContainText('不喜欢香菜');
  await expect(health.locator('.mh-option')).toHaveCount(2);
  await hub.scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'test-results/hub-mobile.png' });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  expect(await hub.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await option.getByText('撤销合并').click();
  await page.locator('[data-confirm-accept]').click();
  await expect(health.getByText('采用此条')).toHaveCount(2);
  await hub.getByText('模拟检索').click();
  await expect(hits.locator('article')).toHaveCount(2);
  await hub.locator('input').fill('爱吃香菜');
  await hub.getByText('模拟检索').click();
  await expect(hits.locator('article').first()).toContainText('与检索说法一致');
  await expect(hits.locator('article').last()).toContainText('与检索说法不同');
  await expect(hits.locator('article').last()).toContainText('不喜欢香菜');
  expect(await hub.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
});

test('记忆时间线 · 鉴权、指定人物、偏好变化与清除筛选', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const denied = await page.request.post('/api/memory-hub/timeline', { data: { chatKey: 'group:' + E2E_GROUP } });
  expect(denied.status()).toBe(401);
  const hub = await openHub(page);
  const timeline = hub.locator('[data-mh-history]');
  await hub.getByRole('button', { name: '记忆时间线' }).click();
  await expect(timeline).toContainText('不喜欢香菜');
  await expect(timeline).not.toContainText('老地方开黑');
  await timeline.getByRole('button', { name: '示例访客' }).first().click();
  await expect(timeline).not.toContainText('演示群友');
  await timeline.getByText('只看偏好变化').click();
  await expect(timeline.getByText('全部记录')).toBeVisible();
  await timeline.getByText('全部记录').click();
  await timeline.getByText('取消人物筛选').click();
  await expect(timeline).toContainText('演示群友');
  await hub.locator('select').selectOption('all');
  await hub.getByRole('button', { name: '记忆时间线' }).click();
  await expect(timeline).toContainText('老地方开黑');
  expect(await hub.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
});
