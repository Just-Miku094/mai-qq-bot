import { settingsPage, settingsDom } from './helpers/settings-behavior.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const { acpStatusOf, sanitizeAcpTestOverride } = await import('../src/maibot/console-routes.js');

test('ACP 状态只显示配置与程序可用性，不读取或返回账号及登录凭据', () => {
  const status = acpStatusOf({ api: { apiFormat: 'acp', acp: { command: '/nonexistent/agy', model: 'gemini-4-hydrogen' } } });
  assert.equal(status.active, true);
  assert.equal(status.commandExists, false);
  assert.equal(status.account, undefined);
  assert.equal(status.loggedIn, undefined);
  assert.equal(acpStatusOf({ api: { apiFormat: 'openai' } }).active, false);
  const routes = fs.readFileSync('src/maibot/console-routes.js', 'utf8');
  assert.doesNotMatch(routes, /antigravity-oauth-token|readAgyAccount|prewarmAcpFromConfig/);
});

test('sanitizeAcpTestOverride：只放行绝对路径的 agy/dsh/ssh，超时夹在 5~60 秒', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maibot-bin-'));
  const agy = path.join(dir, 'agy');
  const evil = path.join(dir, 'bash');
  fs.writeFileSync(agy, '#!/bin/sh\n');
  fs.writeFileSync(evil, '#!/bin/sh\n');

  assert.match(sanitizeAcpTestOverride({ acp: { command: 'agy' } }).error, /绝对路径/);
  assert.match(sanitizeAcpTestOverride({ acp: { command: evil } }).error, /只允许/);
  assert.match(sanitizeAcpTestOverride({ acp: { command: path.join(dir, 'nope', 'agy') } }).error, /找不到/);

  const ok = sanitizeAcpTestOverride({ acp: { command: agy, timeoutMs: 999999, model: 'm'.repeat(200) } });
  assert.equal(ok.error, undefined);
  assert.equal(ok.acp.command, agy);
  assert.equal(ok.acp.timeoutMs, 60000);
  assert.equal(ok.acp.model.length, 80);
  assert.equal(ok.acp.freshSession, true);
  assert.equal(sanitizeAcpTestOverride({ acp: { command: agy, timeoutMs: 1 } }).acp.timeoutMs, 5000);
});

test('控制台面板源码：ACP 卡片 / 三个实验行 / 脚本注册都在', () => {
  const html = fs.readFileSync('ui/index.html', 'utf8');
  assert.ok(html.includes('/maibot-panel.js'), 'index.html 要加载 maibot-panel.js');
  const panel = fs.readFileSync('ui/maibot-panel.js', 'utf8');
  for (const id of ['maibot-acp-card', 'experiment-maibot-heartflow-row', 'experiment-maibot-learners-row', 'experiment-maibot-fact-row']) {
    assert.ok(panel.includes(id), `面板缺 ${id}`);
  }
  const moments = fs.readFileSync('ui/pages/moments.js', 'utf8');
  for (const id of ['cfg-qzi-feed-min', 'cfg-qzi-feed-max', 'cfg-qzi-reply-min', 'cfg-qzi-reply-max', 'cfg-qzi-skip']) {
    assert.ok(moments.includes(id), `渲染缺 ${id}`);
  }
});

test('控制台面板源码：心智分流配线台与 2.8s 行内确认契约完整', () => {
  const panel = fs.readFileSync('ui/maibot-panel.js', 'utf8');
  for (const token of ['maibot-patchbay', 'helium-only', 'neon-helium-duo', 'hydrogen-full', 'bindInlineConfirm', 'pb-cables']) {
    assert.ok(panel.includes(token), `maibot-panel.js 缺少 ${token}`);
  }

});

test('保存条随未保存修改切换并可放弃修改', settingsDom, t => {
  const { $, field, state } = settingsPage(t);
  const initial = field('cfg-mt-images').checked;
  const verify = dirty => {
    assert.equal(state.settingsDirty, dirty);
    assert.equal($('#settings-form .save-bar').dataset.dirty, dirty ? '1' : '0');
    assert.equal(field('cfg-dirty-note').textContent, dirty ? '有未保存改动' : '');
    assert.equal(field('cfg-sync-pill').textContent, dirty ? '' : '已同步生效配置');
    assert.equal(field('discard-cfg-btn').disabled, !dirty);
    assert.equal(field('reload-cfg-btn').disabled, false);
  };
  verify(false);
  field('cfg-mt-images').click();
  verify(true);
  field('discard-cfg-btn').click();
  verify(false);
  assert.equal(field('cfg-mt-images').checked, initial);
});

test('互动草稿：两组间隔分别排序，独立采集跳过概率', settingsDom, t => {
  const { field, patch } = settingsPage(t, 'qzone-interactions');
  for (const [key, n] of [['feed-min', 27], ['feed-max', 12], ['reply-min', 4], ['reply-max', 11], ['skip', 0.35]]) {
    field('cfg-qzi-' + key).value = String(n);
  }
  const q = patch().qzoneInteractions;
  assert.deepEqual([q.feedIntervalMinMinutes, q.feedIntervalMaxMinutes,
    q.replyIntervalMinMinutes, q.replyIntervalMaxMinutes, q.skipProbability], [12, 27, 4, 11, 0.35]);
});
