import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { isIsolatedSystemSelfNotice } from '../src/core/util.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-notice-isolation-'));
process.env.QQ_AGENT_DATA_DIR = root;
process.env.QQ_AGENT_SKIP_INDEX_WARM = '1';
process.env.QQ_AGENT_SKIP_NETWORK_PROBES = '1';
process.on('exit', () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 退出时临时目录可能仍有打开的句柄 */ } });

const { DEFAULT_CONFIG, updateConfig } = await import('../src/core/config.js');
const { createApp } = await import('../src/console/app.js');

const OWNER = '100001';
const SELF_ID = '100002';
const cfg = structuredClone(DEFAULT_CONFIG);
cfg.runtime = { ...cfg.runtime, mode: 'active', paused: false };
cfg.allow = { ...cfg.allow, groups: [], private: [OWNER] };
cfg.admin = { ...(cfg.admin || {}), ownerUin: OWNER, groupCommands: { enabled: false, chats: [] } };
cfg.api = { ...cfg.api, baseUrl: '', apiKey: '', model: 'mock-model' };
cfg.pacing = { ...cfg.pacing, enabled: false };
cfg.groupGame = { ...(cfg.groupGame || {}), enabled: false };
cfg.livingMemory = { ...(cfg.livingMemory || {}), enabled: false };
cfg.server = { ...(cfg.server || {}), token: 'test-console-token', singleInstanceLock: false };
updateConfig(cfg);

const app = createApp({ log: () => {} });
app.onebot.selfInfo = { user_id: Number(SELF_ID), nickname: 'Zero Two' };
const wakes = [];
app.orchestrator.onIncoming = (chatKey) => wakes.push(chatKey);

let mid = 5000;
test.after(async () => {
  await app.stop().catch(() => {});
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 退出时临时目录可能仍有打开的句柄 */ }
});

test('isIsolatedSystemSelfNotice 仅拦截机器人自发的监测告警前缀', () => {
  assert.equal(isIsolatedSystemSelfNotice({ isSelf: true, text: '【Antigravity 限额告警】测试' }), true);
  assert.equal(isIsolatedSystemSelfNotice({ isSelf: false, postType: 'message_sent', text: '  【Antigravity 限额监测】测试' }), true);
  assert.equal(isIsolatedSystemSelfNotice({ isSelf: false, postType: 'message', text: '【Antigravity 限额告警】用户引用' }), false);
  assert.equal(isIsolatedSystemSelfNotice({ isSelf: true, postType: 'message_sent', text: '普通回复消息' }), false);
});

test('整应用入口：外部监测私聊回显与历史补拉不落库、不扰动 lastSelfMessageAt，且不误伤人类提问', async () => {
  // 1. 先记录一条真实机器人回复，作为 lastSelfMessageAt 基线
  const baselineTs = Math.floor(Date.now() / 1000) - 3600;
  await app.onebot.onEvent({
    post_type: 'message_sent',
    message_type: 'private',
    user_id: Number(SELF_ID),
    target_id: Number(OWNER),
    message_id: ++mid,
    time: baselineTs,
    sender: { user_id: Number(SELF_ID), nickname: 'Zero Two' },
    message: [{ type: 'text', data: { text: '早安！' } }]
  });
  const baseRows = app.store.recent(`private:${OWNER}`, { limit: 20 });
  assert.equal(baseRows.length, 1);
  const baseSelfAt = app.store.lastSelfMessageAt(`private:${OWNER}`);
  assert.equal(baseSelfAt, baselineTs * 1000);

  // 2. 注入实时 message_sent 系统告警回显（即使适配器把 user_id 填成 peer 也应拦截）
  await app.onebot.onEvent({
    post_type: 'message_sent',
    message_type: 'private',
    user_id: Number(OWNER),
    target_id: Number(OWNER),
    message_id: ++mid,
    time: Math.floor(Date.now() / 1000),
    sender: { user_id: Number(SELF_ID), nickname: 'Zero Two' },
    message: [{ type: 'text', data: { text: '【Antigravity 限额告警】\n• Gemini 5小时：剩余 8.0%' } }]
  });

  // 3. 模拟断线重连补课（post_type=message 但 sender 是机器人自己）
  await app.onebot.onEvent({
    post_type: 'message',
    message_type: 'private',
    user_id: Number(OWNER),
    message_id: ++mid,
    time: Math.floor(Date.now() / 1000),
    sender: { user_id: Number(SELF_ID), nickname: 'Zero Two' },
    message: [{ type: 'text', data: { text: '【Antigravity 限额监测】自检消息' } }]
  });

  assert.equal(app.store.recent(`private:${OWNER}`, { limit: 20 }).length, 1, '监测消息不得写入数据库');
  assert.equal(app.store.lastSelfMessageAt(`private:${OWNER}`), baseSelfAt, '监测消息不得刷新 lastSelfMessageAt');
  assert.equal(wakes.length, 0);

  // 4. 真实管理员发同样前缀的问题仍应正常落库并唤醒模型
  await app.onebot.onEvent({
    post_type: 'message',
    message_type: 'private',
    user_id: Number(OWNER),
    message_id: ++mid,
    time: Math.floor(Date.now() / 1000),
    sender: { user_id: Number(OWNER), nickname: '主人' },
    message: [{ type: 'text', data: { text: '【Antigravity 限额告警】这是什么？' } }]
  });
  const afterRows = app.store.recent(`private:${OWNER}`, { limit: 20 });
  assert.equal(afterRows.length, 2, '管理员消息必须正常落库');
  assert.equal(wakes.length, 1, '管理员消息必须正常唤醒模型');
});
