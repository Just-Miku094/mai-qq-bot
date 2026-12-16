import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { parseAgyUsage, readAgyUsage } from '../src/maibot/agy-quota.js';
import { ProQuotaRadar } from '../src/maibot/pro-quota-radar.js';
import { registerMaibotRoutes } from '../src/maibot/console-routes.js';

const epoch = Date.parse('2026-01-01T01:00:00Z');
const reset = new Date(epoch + 3_600_000).toISOString();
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

function fixture(t, options = {}) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-recovery-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const dir = path.join(homeDir, '.gemini', 'antigravity-cli');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'antigravity-oauth-token');
  const save = (expiry, value = 'fixture-only') => {
    fs.writeFileSync(file, JSON.stringify({ token: { access_token: value, expiry } }));
  };
  const clock = { now: epoch };
  const command = path.join(homeDir, 'agy');
  const radar = new ProQuotaRadar({
    homeDir, now: () => clock.now, ledgerPath: null, getUsageCommand: () => command,
    fetchImpl: async () => { throw new Error('unexpected-network'); },
    readUsage: async () => parseAgyUsage(usage), ...options
  });
  return { radar, command, homeDir, clock, save };
}

const expired = new Date(epoch - 10_000).toISOString();
const response = (body, status = 200) => new Response(JSON.stringify(body), { status });

test('过期凭据交给 agy usage，四项额度与周账本只更新一次，未给重置时间时不显示 0 分钟', async t => {
  let calls = 0;
  let network = 0;
  const { radar, command, homeDir, save } = fixture(t, {
    fetchImpl: async () => { network++; return response({}); },
    readUsage: async (bin, home) => {
      calls++;
      assert.equal(bin, command);
      assert.equal(home, homeDir);
      return parseAgyUsage(usage);
    }
  });
  save(expired);
  const snapshots = await Promise.all([true, false, true].map(force => radar.fetchQuotaSnapshot({ force })));
  const [q] = snapshots;
  assert.equal(q.available, true);
  assert.equal(q.gemini.remainingPct, 76.5);
  assert.equal(q.claude.remainingPct, 100);
  assert.equal(q.claude.minutesToReset, null);
  assert.equal(q.claude.resetCountdown, '未知');
  assert.equal(q.weekly.gemini.remainingPct, 61.4);
  assert.equal(q.weekly.claude.remainingPct, 0);
  assert.equal(q.weekly.gemini.burned7dPct, 23.5);
  assert.equal(q.weekly.claude.source, 'google_official');
  assert.deepEqual(q, radar.getCached());
  assert.deepEqual(await radar.fetchQuotaSnapshot(), q);
  assert.equal(network, 0);
  assert.equal(calls, 1);
  assert.doesNotMatch(JSON.stringify(q), /private-output|fixture-only/);
});

test('无过期时间的旧格式收到 401 后恢复，CLI 续期时不发送提示词或继承应用凭据', async t => {
  let calls = 0;
  const { radar, save, command, homeDir } = fixture(t, {
    fetchImpl: async url => url.endsWith('loadCodeAssist') ? response({}) : response({}, 401),
    readUsage: (bin, home) => readAgyUsage(bin, home, async (file, args, opts) => {
      calls++;
      assert.equal(file, command);
      assert.deepEqual(args, ['usage', '--json']);
      assert.equal(opts.shell, false);
      assert.equal(opts.cwd, homeDir);
      assert.equal(opts.env.HOME, homeDir);
      assert.ok(opts.timeout > 0 && opts.timeout < 15000);
      assert.ok(!('QQ_AGENT_DATA_DIR' in opts.env));
      return { stdout: JSON.stringify(usage) };
    })
  });
  save(undefined);
  const q = await radar.fetchQuotaSnapshot();
  assert.equal(q.weekly.claude.remainingPct, 0);
  assert.equal(calls, 1);
  let executed = false;
  for (const bin of ['agy', path.join(homeDir, 'ssh'), path.join(homeDir, 'agy other')]) {
    await assert.rejects(readAgyUsage(bin, homeDir, () => { executed = true; }), /quota_cli_unavailable/);
  }
  assert.equal(executed, false);
  await assert.rejects(readAgyUsage(command, homeDir, async () => {
    throw new Error('private-output');
  }), { message: 'quota_renewal_failed' });
});

test('其他进程已续期时复用新凭据，兼容只返回官方摘要的服务', async t => {
  let cli = 0;
  const { radar, save } = fixture(t, {
    fetchImpl: async (url, opts) => {
      if (opts.headers.Authorization === 'Bearer fixture-only') {
        save(reset, 'already-updated');
        return response({}, 401);
      }
      assert.equal(opts.headers.Authorization, 'Bearer already-updated');
      if (url.endsWith('loadCodeAssist')) return response({});
      if (url.endsWith('fetchAvailableModels')) return response({}, 503);
      return response({ groups: [{ buckets: parseAgyUsage(usage).buckets }] });
    },
    readUsage: async () => { cli++; }
  });
  save(undefined);
  const q = await radar.fetchQuotaSnapshot();
  assert.equal(q.gemini.remainingPct, 76.5);
  assert.equal(q.weekly.claude.remainingPct, 0);
  assert.equal(cli, 0);
});

test('失败保留上一份额度，轮询看见相同错误，手动重试成功才更新时间', async t => {
  let calls = 0;
  const { radar, clock, save } = fixture(t, {
    readUsage: async () => {
      calls++;
      if (calls === 2) throw new Error('private-output');
      return parseAgyUsage(usage);
    }
  });
  save(expired);
  const first = await radar.fetchQuotaSnapshot();
  clock.now += 120_000;
  const failed = await radar.fetchQuotaSnapshot({ force: true });
  assert.equal(failed.stale, true);
  assert.equal(failed.lastError, 'quota_unavailable');
  assert.equal(failed.fetchedAt, first.fetchedAt);
  assert.equal(failed.gemini.remainingPct, first.gemini.remainingPct);
  assert.deepEqual(failed, radar.getCached());
  assert.deepEqual(failed, await radar.fetchQuotaSnapshot());
  assert.doesNotMatch(JSON.stringify(failed), /private-output|fixture-only/);
  assert.equal(calls, 2);
  const recovered = await radar.fetchQuotaSnapshot({ force: true });
  assert.equal(recovered.fetchedAt, clock.now);
  assert.equal(recovered.lastError, undefined);
  assert.equal(recovered.stale, undefined);
  assert.equal(calls, 3);
});

test('未登录、无数据及上游限流分别呈现，限流期间点击和后台活动都不重复请求', async t => {
  let calls = 0;
  let cli = 0;
  const { radar, clock, save } = fixture(t, {
    fetchImpl: async () => { calls++; return response({}, 429); },
    readUsage: async () => { cli++; return { buckets: [] }; }
  });
  assert.equal((await radar.fetchQuotaSnapshot()).reason, 'no_oauth_token');
  assert.equal(cli, 0);
  save(expired);
  assert.equal((await radar.fetchQuotaSnapshot({ force: true })).reason, 'no_quota_info');
  save(reset);
  const failed = await radar.fetchQuotaSnapshot({ force: true });
  assert.equal(failed.lastError, 'quota_rate_limited');
  const attempts = calls;
  clock.now += 30_000;
  radar.maybeRefreshOnActivity();
  assert.equal((await radar.fetchQuotaSnapshot({ force: true })).available, false);
  assert.equal(calls, attempts);
  assert.equal(cli, 1);
  assert.equal(radar.inFlight, null);
});

test('没有可用的本机 CLI 时给出续期提示，超时不透出命令错误或凭据', async t => {
  const { radar, save, clock, command, homeDir } = fixture(t, {
    getUsageCommand: null, fetchImpl: async () => response({}, 401)
  });
  save(reset);
  assert.equal((await radar.fetchQuotaSnapshot()).reason, 'quota_auth_expired');
  clock.now += 30_000;
  radar.getUsageCommand = () => command;
  radar.readUsage = () => readAgyUsage(command, homeDir, async () => {
    throw Object.assign(new Error('private-output'), { killed: true });
  });
  const q = await radar.fetchQuotaSnapshot({ force: true });
  assert.equal(q.lastError, 'quota_timeout');
  assert.doesNotMatch(JSON.stringify(q), /private-output|fixture-only/);
});

test('命令数据仅认固定额度字段，异常格式不会被当作零余额', () => {
  const malformed = { command: { data: { groups: [{ buckets: [
    { id: 'gemini-5h' }, { id: '3p-weekly', remaining_fraction: 'bad' },
    { id: 'secret', remaining_fraction: 0.3 },
    { id: 'gemini-weekly', remaining_fraction: 2 },
    { id: '3p-5h', reset_time: reset }
  ] }] } } };
  assert.deepEqual(parseAgyUsage(malformed), { buckets: [{ bucketId: '3p-5h', remainingFraction: 0, resetTime: reset }] });
  assert.deepEqual(parseAgyUsage(null), { buckets: [] });
});

test('刷新接口保留来源校验，隔离环境的无额度响应不会报告成功', async t => {
  const { homeDir } = fixture(t);
  const handlers = new Map();
  registerMaibotRoutes({ add: (method, path, fn) => handlers.set(method + path, fn) }, {
    getConfig: () => ({ api: { apiFormat: 'acp' } }),
    keyEndpointAllowed: req => req.allowed, testHome: homeDir,
    json: (_res, status, body) => ({ status, body }), readBody: async () => ({})
  });
  const refresh = handlers.get('POST/api/maibot/pro-turbo/refresh');
  assert.equal((await refresh({})).status, 403);
  const result = await refresh({ allowed: true });
  assert.equal(result.status, 200);
  assert.equal(result.body.ok, false);
  assert.equal(result.body.proTurbo.quota.reason, 'isolated_test_home');
});
