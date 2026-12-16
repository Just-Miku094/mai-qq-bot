import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { parseAgyUsage, readAgyUsage } from '../src/maibot/agy-quota.js';
import { ProQuotaRadar, defaultProQuotaRadar } from '../src/maibot/pro-quota-radar.js';
import { registerMaibotRoutes } from '../src/maibot/console-routes.js';

const epoch = Date.parse('2026-01-01T01:00:00Z');
const reset = new Date(epoch + 3600000).toISOString();
const usage = {
  command: { data: { groups: [
    { buckets: [
      { id: 'gemini-5h', remaining_fraction: 0.7649, reset_time: reset },
      { id: 'gemini-weekly', remaining_fraction: 0.6142, reset_time: reset }
    ] },
    { buckets: [
      { id: '3p-5h', remaining_fraction: 1 },
      { id: '3p-weekly', remaining_fraction: 0, reset_time: reset }
    ] }
  ] } },
  response: 'private-output'
};

function fixture(t, opts = {}) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-manual-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const clock = { now: epoch };
  const command = path.join(homeDir, 'agy');
  const ledgerPath = path.join(homeDir, 'ledger.json');
  const options = {
    homeDir, now: () => clock.now, ledgerPath, getUsageCommand: () => command,
    readUsage: async () => parseAgyUsage(usage), ...opts
  };
  return { radar: new ProQuotaRadar(options), command, homeDir, clock, ledgerPath, options };
}

test('只有明确手动操作调用官方用量命令。并发合并，冷却期间和读取缓存都不再次查询', async t => {
  let calls = 0;
  const { radar, command, homeDir, clock } = fixture(t, {
    readUsage: async (bin, home) => {
      calls++;
      assert.equal(bin, command);
      assert.equal(home, homeDir);
      return parseAgyUsage(usage);
    }
  });
  assert.equal(radar.getCached(), null);
  assert.equal(calls, 0);
  const [q, other] = await Promise.all([radar.refreshManually(), radar.refreshManually()]);
  assert.deepEqual(other, q);
  assert.equal(q.gemini.remainingPct, 76.5);
  assert.equal(q.claude.remainingPct, 100);
  assert.equal(q.claude.minutesToReset, null);
  assert.equal(q.claude.resetCountdown, '未知');
  assert.equal(q.weekly.gemini.remainingPct, 61.4);
  assert.equal(q.weekly.claude.remainingPct, 0);
  assert.equal(q.weekly.gemini.burned7dPct, 23.5);
  assert.equal(q.weekly.claude.source, 'google_official');
  assert.deepEqual(q, radar.getCached());
  clock.now += 59_999;
  assert.equal((await radar.refreshManually()).throttled, true);
  assert.equal(calls, 1);
  clock.now += 1;
  assert.equal((await radar.refreshManually()).fetchedAt, clock.now);
  assert.equal(calls, 2);
});

test('重启后只读本地快照，周账本不重复累计，过期记录不参与路由', async t => {
  const { radar, options, clock, ledgerPath } = fixture(t);
  const q = await radar.refreshManually();
  const before = fs.readFileSync(ledgerPath, 'utf8');
  assert.doesNotMatch(before, /private-output|description|email|access_token/);
  const restored = new ProQuotaRadar({ ...options, readUsage: () => assert.fail('unexpected CLI') });
  assert.equal(restored.getCached().source, 'local_cache');
  assert.equal(restored.getCached().fetchedAt, q.fetchedAt);
  assert.deepEqual(restored.getCached().weekly, q.weekly);
  assert.equal((await restored.refreshManually()).throttled, true);
  clock.now += 35 * 60_000;
  assert.equal(restored.getCached().stale, true);
  assert.equal(restored.getUsable(), null);
  assert.equal(fs.readFileSync(ledgerPath, 'utf8'), before);
});

test('旧账本只取有记录的短周期值，不能虚构周额度或悄悄联网', async t => {
  const { radar, ledgerPath } = fixture(t, { readUsage: () => assert.fail('unexpected CLI') });
  const content = JSON.stringify({ last: { gemini: { remainingFraction: .43, at: epoch, resetTime: reset } } });
  fs.writeFileSync(ledgerPath, content);
  const q = radar.getCached();
  assert.equal(q.gemini.remainingPct, 43);
  assert.equal(q.claude, null);
  assert.equal(q.weekly.gemini.remainingPct, null);
  assert.equal(q.stale, true);
  assert.equal(radar.getUsable(), null);
  assert.equal(fs.readFileSync(ledgerPath, 'utf8'), content);
});

test('固定命令和参数，不继承应用凭据，不向外转发错误输出', async t => {
  const { command, homeDir } = fixture(t);
  const q = await readAgyUsage(command, homeDir, async (file, args, opts) => {
    assert.equal(file, command);
    assert.deepEqual(args, ['usage', '--json']);
    assert.equal(opts.shell, false);
    assert.equal(opts.cwd, homeDir);
    assert.equal(opts.env.HOME, homeDir);
    assert.ok(opts.timeout > 0 && opts.timeout < 15000);
    assert.ok(!('QQ_AGENT_DATA_DIR' in opts.env));
    return { stdout: JSON.stringify(usage) };
  });
  assert.equal(q.buckets.length, 4);
  assert.doesNotMatch(JSON.stringify(q), /private-output/);
  let executed = false;
  for (const bin of ['agy', path.join(homeDir, 'ssh'), path.join(homeDir, 'agy other')]) {
    await assert.rejects(readAgyUsage(bin, homeDir, () => { executed = true; }), /quota_cli_unavailable/);
  }
  assert.equal(executed, false);
  for (const [extra, message] of [
    [{ killed: true }, 'quota_timeout'], [{ stderr: '401 private-output' }, 'quota_login_required'],
    [{ stderr: '429 private-output' }, 'quota_rate_limited'], [{}, 'quota_unavailable']
  ]) {
    await assert.rejects(readAgyUsage(command, homeDir, async () => {
      throw Object.assign(new Error('private-output'), extra);
    }), { message });
  }
});

test('失败保留上次成功值，不自动重试，限流退避后仍须再次手动点击', async t => {
  let calls = 0;
  const { radar, clock } = fixture(t, {
    readUsage: async () => {
      calls++;
      if (calls === 2) throw new Error('quota_rate_limited');
      return parseAgyUsage(usage);
    }
  });
  const first = await radar.refreshManually();
  clock.now += 120_000;
  const failed = await radar.refreshManually();
  assert.equal(failed.stale, true);
  assert.equal(failed.lastError, 'quota_rate_limited');
  assert.equal(failed.fetchedAt, first.fetchedAt);
  assert.equal(failed.gemini.remainingPct, first.gemini.remainingPct);
  assert.deepEqual(failed, radar.getCached());
  clock.now += 4 * 60_000;
  assert.equal((await radar.refreshManually()).throttled, true);
  clock.now += 60_001;
  assert.equal(radar.getUsable(), null);
  assert.equal(calls, 2);
  const recovered = await radar.refreshManually();
  assert.equal(recovered.fetchedAt, clock.now);
  assert.equal(recovered.lastError, undefined);
  assert.equal(recovered.stale, undefined);
  assert.equal(calls, 3);
});

test('解析仅认固定额度字段，异常格式不能伪造剩余量', async t => {
  const malformed = { command: { data: { groups: [{ buckets: [
    { id: 'gemini-5h' }, { id: '3p-weekly', remaining_fraction: 'bad' },
    { id: 'secret', remaining_fraction: 0.3 },
    { id: 'gemini-weekly', remaining_fraction: 2 },
    { id: '3p-5h', reset_time: reset }
  ] }] } } };
  assert.deepEqual(parseAgyUsage(malformed), { buckets: [{ bucketId: '3p-5h', remainingFraction: 0, resetTime: reset }] });
  assert.deepEqual(parseAgyUsage(null), { buckets: [] });
  const { radar } = fixture(t, { readUsage: async () => ({ buckets: [] }) });
  assert.equal((await radar.refreshManually()).reason, 'no_quota_info');
});

test('控制台 GET、旧页面、非授权和自动刷新请求一律不运行 CLI，手动操作仅查一次', async t => {
  const { homeDir } = fixture(t);
  let calls = 0;
  t.mock.method(defaultProQuotaRadar, 'refreshManually', async () => {
    calls++;
    return { available: true, fetchedAt: epoch };
  });
  t.mock.method(defaultProQuotaRadar, 'getCached', () => null);
  const handlers = new Map();
  const deps = {
    getConfig: () => ({ api: { apiFormat: 'acp' } }), heartFlow: { status: () => ({}) },
    styleDistiller: { status: () => ({}) }, keyEndpointAllowed: req => req.allowed,
    json: (_res, status, body) => ({ status, body }), readBody: async req => req.body
  };
  const router = { add: (method, path, fn) => handlers.set(method + path, fn) };
  registerMaibotRoutes(router, deps);
  const refresh = handlers.get('POST/api/maibot/pro-turbo/refresh');
  assert.equal((await refresh({ body: { manual: true } })).status, 403);
  for (const body of [undefined, {}, { ifNeeded: true }, { ifNeeded: false }, { manual: 'true' }, { manual: true, ifNeeded: true }]) {
    const r = await refresh({ allowed: true, body });
    assert.equal(r.body.ok, false);
    assert.equal(r.body.code, 'manual_required');
  }
  await handlers.get('GET/api/maibot/status')({});
  assert.equal(calls, 0);
  const result = await refresh({ allowed: true, body: { manual: true } });
  assert.equal(result.body.ok, true);
  assert.equal(calls, 1);
  registerMaibotRoutes(router, { ...deps, testHome: homeDir });
  const isolated = await handlers.get('POST/api/maibot/pro-turbo/refresh')({ allowed: true, body: { manual: true } });
  assert.equal(isolated.body.ok, false);
  assert.equal(isolated.body.proTurbo.quota.reason, 'isolated_test_home');
  assert.equal(calls, 1);
});

test('额度代码没有直接外部 HTTP、客户端标识替换、凭据文件或聊天触发器', () => {
  const code = ['pro-quota-radar', 'agy-quota', 'console-routes'].map(file => fs.readFileSync('src/maibot/' + file + '.js', 'utf8')).join('\n');
  assert.doesNotMatch(code, /cloudcode-pa|User-Agent|AGY_QUOTA_USER_AGENT|antigravity-oauth-token|access_token|refresh_token|\bfetch\s*\(|maybeRefreshOnActivity/i);
  const client = fs.readFileSync('src/maibot/acp-client.js', 'utf8');
  assert.doesNotMatch(client, /maybeRefreshOnActivity|\.refreshManually\(/);
});
