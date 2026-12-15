import test from 'node:test';
import assert from 'node:assert/strict';
import { enoshimaProvider, parseEnoshima } from './enoshima-weather.mjs';
import { cabinReader } from './atmosphere.mjs';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const t = Date.parse('2026-12-13T00:00:00+09:00');
const hour = 3600000;
const sample = {
  latitude: 35.30, longitude: 139.50, timezone: 'Asia/Tokyo',
  current_units: { time: 'unixtime', temperature_2m: '°C' },
  current: { time: t / 1000, temperature_2m: 5.7, weather_code: 51 },
  daily: { sunrise: [(t + 7.5 * hour) / 1000], sunset: [(t + 17.5 * hour) / 1000] }
};

test('江之岛气象网格校验、时间单位、WMO 分类与太阳时', () => {
  const item = parseEnoshima(sample, t);
  assert.equal(item.observedAt, t);
  assert.equal(item.condition, 'rain');
  assert.equal(item.temperature, 5.7);
  assert.equal(item.sunrise, t + 7.5 * hour);
  for (const [code, kind] of [[0,'clear'], [2,'cloudy'], [3,'overcast'], [45,'fog'], [71,'snow'], [95,'rain']]) {
    assert.equal(parseEnoshima({ ...sample, current: { ...sample.current, weather_code: code } }, t).condition, kind);
  }
  const read = cabinReader({ botDir: './unused-fixture', provider: { current: () => item } });
  assert.equal(read(t).daylight, 0);
  assert.equal(read(t).forecast.location, '神奈川 · 江之岛');
  for (const [clock, mapped] of [[7.5,6],[12.5,12],[17.5,18]]) {
    const now = t + clock * hour;
    const lookup = cabinReader({ botDir: './unused-fixture', provider: { current: () => ({ ...item, observedAt: now }) } });
    assert.equal(lookup(now).solarHour, mapped);
  }
});

test('错误地区、未知代码、空值、过期与未来数据均不得展示', () => {
  for (const patch of [{ longitude: 118 }, { latitude: null }, { timezone: 'UTC' }, { current: null },
    ...[{ weather_code: 12 }, { temperature_2m: null }, { time: t / 1000 + 1 }, { time: t / 1000 - 7200 }]
      .map((current) => ({ current: { ...sample.current, ...current } }))]) {
    assert.throws(() => parseEnoshima({ ...sample, ...patch }, t));
  }
});

test('固定请求不携带用户数据，异步合并并发，15 分钟刷新，错误退避并在两小时后回退', async () => {
  let now = t, calls = 0;
  const provider = enoshimaProvider({ clock: () => now, request: async (url, opts) => {
    calls++;
    const u = new URL(url);
    assert.equal(u.origin, 'https://api.open-meteo.com');
    assert.equal(u.searchParams.get('latitude'), '35.30');
    assert.equal(u.searchParams.get('longitude'), '139.48');
    assert.equal(u.searchParams.get('timezone'), 'Asia/Tokyo');
    assert.equal(opts.redirect, 'error');
    assert.deepEqual(Object.keys(opts).sort(), ['redirect', 'signal']);
    if (calls > 1) throw new Error('offline');
    return Response.json(sample);
  } });
  assert.equal(provider.current(), null);
  await Promise.all([provider.refresh(), provider.refresh()]);
  assert.equal(calls, 1);
  assert.equal(provider.current().cached, false);
  now += 15 * 60000;
  await provider.refresh();
  assert.equal(provider.current().cached, true);
  now += 2 * 60000;
  await provider.refresh();
  assert.equal(calls, 2);
  now = t + 2 * hour;
  await provider.refresh();
  assert.equal(provider.current(), null);
});

test('本地有效文件优先，损坏时才启用在线数据，不信任文件中伪造的来源', (ctx) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coastal-weather-'));
  ctx.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'weather.json');
  let calls = 0;
  const read = cabinReader({ botDir: dir, weatherFile: file, provider: { current: () => {
    calls++; return parseEnoshima(sample, t);
  } } });
  fs.writeFileSync(file, JSON.stringify({ condition: 'snow', observedAt: t, source: 'Open-Meteo' }));
  assert.equal(read(t).weather, '雪');
  assert.equal(read(t).forecast, undefined);
  assert.equal(calls, 0);
  fs.writeFileSync(file, '{');
  assert.equal(read(t).weather, '细雨');
  assert.equal(calls, 1);
});

test('HTTP 错误与畸形响应不影响后续恢复', async () => {
  let now = t;
  const replies = [new Response('unavailable', { status: 503 }), new Response('bad'), Response.json(sample)];
  const p = enoshimaProvider({ clock: () => now, request: async () => replies.shift() });
  for (let i = 0; i < 2; i++) {
    await p.refresh();
    assert.equal(p.current(), null);
    now += 15 * 60000;
  }
  await p.refresh();
  assert.equal(p.current().temperature, 5.7);
  assert.equal(p.current().cached, false);
});

test('跨日本午夜时保留有效气温，不把昨日的日出和日落当成今天', () => {
  const previous = parseEnoshima(sample, t);
  const now = t + 86400000;
  const read = cabinReader({ botDir: './unused-fixture', provider: { current: () => ({
    ...previous, observedAt: now - 15 * 60000, cached: true
  }) } });
  const air = read(now);
  assert.equal(air.hour, 0);
  assert.equal(air.solarHour, 0);
  assert.equal(air.forecast.temperature, previous.temperature);
  assert.equal(air.forecast.cached, true);
  assert.equal(air.forecast.sunrise, undefined);
  assert.equal(air.forecast.sunset, undefined);
});
