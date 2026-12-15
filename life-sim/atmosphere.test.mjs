import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atmosphere, cabinReader } from './atmosphere.mjs';

const now = Date.parse('2026-12-12T03:00:00Z');

test('日本正午与午夜不同，过期、未来及非法天气不能冒充实况', () => {
  const noon = atmosphere({ now });
  assert.equal(noon.hour, 12);
  assert.equal(noon.daylight, 1);
  assert.equal(atmosphere({ now: now + 43200000 }).daylight, 0);
  for (const weather of [{ condition: 'rain', observedAt: now - 7200000 },
    { condition: 'rain', observedAt: now + 1 }, { condition: 'other', observedAt: now }]) {
    assert.deepEqual(atmosphere({ now, weather }), noon);
  }
  const rainy = atmosphere({ now, weather: { condition: 'rain', observedAt: now } });
  assert.equal(rainy.weather, '雨');
  assert.ok(rainy.light < noon.light);
  assert.match(rainy.reply, /雨/);
});

test('仅展示已发布主题和近期聚合状态，排除标识、正文及草稿', () => {
  const moments = { records: [
    { status: 'published', endedAt: now, content: '秘密标记：听歌' },
    { status: 'draft', startedAt: now, content: '猫' },
    { status: 'published', endedAt: now - 86400000, content: '天空' }
  ] };
  const chats = { chats: { 'private:123': { focus: 0.9, updatedAt: now, keyword: '秘密标记' },
    'group:777': { focus: 0.1, updatedAt: now - 3600000 } } };
  const air = atmosphere({ now, moments, chats });
  assert.deepEqual(air.posts, [{ at: now, topic: '音乐' }]);
  assert.equal(air.mood, '聊得投入');
  assert.doesNotMatch(JSON.stringify(air), /秘密|private|group|听歌|天空|猫/);
  assert.match(atmosphere({ now, moments, chats, asleep: true }).reply, /熄灯/);
});

test('本地只读源支持热更新、缺失、格式错误及过期回退', (t) => {
  const botDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cabin-test-'));
  t.after(() => fs.rmSync(botDir, { recursive: true, force: true }));
  const weatherFile = path.join(botDir, 'weather.json');
  const read = cabinReader({ botDir, weatherFile });
  assert.equal(read(now).weather, '');
  fs.writeFileSync(weatherFile, 'invalid');
  assert.equal(read(now).weather, '');
  fs.writeFileSync(weatherFile, JSON.stringify({ condition: 'fog', observedAt: now }));
  assert.equal(read(now).weather, '雾');
  assert.equal(read(now + 7200001).weather, '');
  assert.deepEqual(fs.readdirSync(botDir), ['weather.json']);
});
