import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const { acpStatusOf, readAgyAccount, sanitizeAcpTestOverride } = await import('../src/maibot/console-routes.js');

function fakeHome(tokenBody) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'maibot-console-'));
  if (tokenBody !== undefined) {
    const dir = path.join(home, '.gemini', 'antigravity-cli');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'antigravity-oauth-token'), tokenBody);
  }
  return home;
}

test('readAgyAccount：只返回邮箱，不泄露令牌内容', () => {
  const home = fakeHome(JSON.stringify({
    access_token: 'ya29.SECRET_ACCESS', refresh_token: '1//SECRET_REFRESH', id_token_email: 'bot@example.com'
  }));
  const result = readAgyAccount(home);
  assert.deepEqual(result, { loggedIn: true, account: 'bot@example.com' });
  assert.ok(!JSON.stringify(result).includes('SECRET'));
});

test('readAgyAccount：没有令牌文件 / 文件损坏都当未登录，不抛错', () => {
  assert.deepEqual(readAgyAccount(fakeHome()), { loggedIn: false, account: '' });
  assert.deepEqual(readAgyAccount(fakeHome('not json')), { loggedIn: false, account: '' });
});

test('acpStatusOf：状态里只有展示字段，没有令牌', () => {
  const home = fakeHome(JSON.stringify({ access_token: 'ya29.SECRET', id_token_email: 'a@b.c' }));
  const status = acpStatusOf({ api: { apiFormat: 'acp', acp: { command: '/nonexistent/agy', model: 'gemini-4-hydrogen' } } }, home);
  assert.equal(status.active, true);
  assert.equal(status.loggedIn, true);
  assert.equal(status.account, 'a@b.c');
  assert.equal(status.commandExists, false);
  assert.ok(!JSON.stringify(status).includes('SECRET'));
  assert.equal(acpStatusOf({ api: { apiFormat: 'openai' } }, home).active, false);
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
  const save = fs.readFileSync('ui/pages/settings-save.js', 'utf8');
  for (const id of ['cfg-qzi-feed-min', 'cfg-qzi-feed-max', 'cfg-qzi-reply-min', 'cfg-qzi-reply-max', 'cfg-qzi-skip']) {
    assert.ok(moments.includes(id), `渲染缺 ${id}`);
    assert.ok(save.includes(id), `保存没读 ${id}`);
  }
});
