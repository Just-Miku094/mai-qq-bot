import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-access-'));
process.env.QQ_AGENT_DATA_DIR = root;
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));
const { AcpAccessGuard, defaultAcpAccess, acpRestriction } = await import('../src/maibot/acp-access.js');
const { registerMaibotRoutes } = await import('../src/maibot/console-routes.js');
const { defaultProQuotaRadar } = await import('../src/maibot/pro-quota-radar.js');
const { readAgyUsage } = await import('../src/maibot/agy-quota.js');
const { acpChatCompletion, prewarmAcpFromConfig } = await import('../src/maibot/acp-client.js');
const { chatCompletionWithRetry, isRetryableError } = await import('../src/llm/llm.js');
const { isModelReplacementError } = await import('../src/llm/model-http-error.js');
const { DEFAULT_CONFIG, setRuntimeConfig } = await import('../src/core/config.js');
const VERIFICATION = 'ACP_VERIFICATION_REQUIRED';
const LIMITED = 'ACP_RATE_LIMITED';
const DENIED = 'ACP_ACCESS_DENIED';

function clock(name) {
  let time = 1_800_000_000_000;
  const filePath = path.join(root, name + '.json');
  const load = () => new AcpAccessGuard({ filePath, now: () => time });
  return { guard: load(), load, filePath, tick: ms => { time += ms; }, now: () => time };
}

test('账号限制按固定类别识别，明确的验证优先于限流，普通断线不触发', () => {
  for (const [error, expected] of [
    ['HTTP 403 VALIDATION_REQUIRED', VERIFICATION], ['429 Verification Required', VERIFICATION],
    [{ statusCode: 403 }, DENIED], ['UNAUTHENTICATED', DENIED], ['401 Unauthorized', DENIED],
    [{ status: 429 }, LIMITED], ['RESOURCE_EXHAUSTED', LIMITED], ['rate_limit_exceeded', LIMITED],
    ['HTTP 503', ''], ['connection closed', ''], ['unknown session id 40399', ''],
    ['session 403 not found', ''], ['worker exited after 429 ms', ''], ['HTTP/2 403 Forbidden', DENIED]
  ]) assert.equal(acpRestriction(error), expected);
  assert.equal(isRetryableError(new Error('HTTP 429')), true, '不改变其他 HTTP 服务商的语义');
});

test('重启保留显式暂停，只写固定标记和时间，不泄漏验证链接或上游原文', () => {
  const { guard, filePath, load, tick } = clock('challenge');
  const error = guard.capture(new Error('403 Verification Required https://example.invalid/private-link'));
  assert.equal(error.code, VERIFICATION);
  assert.equal(isRetryableError(error), false);
  assert.equal(isModelReplacementError(error, { http403: true }), false);
  assert.doesNotMatch(String(error) + JSON.stringify(error), /private-link/);
  const hold = guard.status();
  assert.deepEqual(JSON.parse(fs.readFileSync(filePath)), { code: VERIFICATION, pausedAt: hold.pausedAt, retryAt: 0 });
  tick(86400_000);
  const restored = load();
  assert.deepEqual(restored.status(), hold);
  assert.throws(() => restored.assertOpen(), { code: VERIFICATION });
  assert.equal(restored.capture(new Error('429')).code, VERIFICATION);
  assert.equal(restored.resume(hold.pausedAt - 1), false);
  assert.equal(restored.resume(hold.pausedAt), true);
  assert.equal(load().status(), null);
});

test('限流至少五分钟，尊重 Retry-After 和 RetryInfo，短等待与手动操作都不能提前解锁', () => {
  const { guard, now, load, tick } = clock('limited');
  const first = guard.capture({ status: 429, retryAfter: 12 });
  assert.equal(first.retryAt, now() + 300_000);
  assert.equal(guard.resume(now()), false);
  assert.equal(guard.capture({ status: 429, data: { details: [{ retryDelay: '612.5s' }] } }).retryAt, now() + 612_500);
  assert.equal(guard.capture(new Error('HTTP 429')).retryAt, now() + 612_500);
  const until = now() + 900_000;
  assert.equal(guard.capture({ status: 429, retryAfter: new Date(until).toUTCString() }).retryAt, until);
  tick(899_999);
  assert.throws(() => load().assertOpen(), { code: LIMITED });
  tick(1);
  assert.equal(load().status(), null);
  assert.equal(guard.status(), null);
  guard.capture(new Error('429'));
  assert.equal(guard.capture(new Error('403 Validation Required')).code, VERIFICATION);
  tick(86400_000);
  assert.equal(load().status().code, VERIFICATION);
});

test('损坏或异常的记录只触发本地暂停，不信任文件中的文字', () => {
  const { filePath, load } = clock('malformed');
  for (const text of ['{', '{"code":"spoof","pausedAt":1,"retryAt":0}', '{"code":"ACP_RATE_LIMITED","pausedAt":10,"retryAt":1}']) {
    fs.writeFileSync(filePath, text);
    const guard = load();
    assert.throws(() => guard.assertOpen(), { code: 'ACP_STATE_UNREADABLE' });
    assert.equal(guard.resume(guard.status().pausedAt), true);
  }
});

test('暂停期间状态查询与手动查额只读缓存，拒绝测试，恢复需受信来源及当前记录且不探活', async t => {
  const { guard, now, tick } = clock('routes');
  const handlers = new Map();
  let calls = 0;
  t.mock.method(defaultProQuotaRadar, 'refreshManually', async () => { calls++; return { available: true }; });
  t.mock.method(defaultProQuotaRadar, 'getCached', () => ({ available: true, fetchedAt: 3456 }));
  registerMaibotRoutes({ add: (method, p, fn) => handlers.set(method + p, fn) }, {
    acpAccess: guard, getConfig: () => ({ api: { apiFormat: 'acp' } }), heartFlow: { status: () => ({}) },
    styleDistiller: { status: () => ({}) }, keyEndpointAllowed: req => req.allowed,
    json: (_res, status, body) => ({ status, body }), readBody: async req => req.body
  });
  const call = (url, body, allowed = true) => handlers.get('POST/api/maibot/' + url)({ body, allowed });
  const resume = (body, allowed) => call('acp/resume', body, allowed);
  guard.capture(new Error('VALIDATION_REQUIRED'));
  const input = { confirm: true, pausedAt: now() };
  assert.equal((await resume(input, false)).status, 403);
  for (const body of [{}, { confirm: 1, pausedAt: now() }, { ...input, pausedAt: now() + 1 }]) {
    assert.equal((await resume(body)).status, 409);
  }
  const status = (await handlers.get('GET/api/maibot/status')({})).body.proTurbo;
  assert.deepEqual(status.acpHold, guard.status());
  const query = await call('pro-turbo/refresh', { manual: true });
  assert.equal(query.body.ok, false);
  assert.equal(query.body.proTurbo.quota.fetchedAt, 3456);
  assert.equal((await call('acp/test', {})).status, 409);
  assert.equal((await resume(input)).status, 200);
  assert.equal((await resume(input)).status, 409);
  tick(1);
  guard.capture(new Error('429'));
  assert.equal((await resume({ confirm: true, pausedAt: now() })).status, 409);
  assert.equal(calls, 0);
});

// 本地管道只回放固定协议帧。无模型、网络、QQ、MCP 工具或真实凭据。
const fixture = path.join(root, 'simulated.mjs');
const logPath = path.join(root, 'requests.txt');
fs.writeFileSync(fixture, `
import readline from 'node:readline';
import fs from 'node:fs';
const mode = process.argv[2];
const log = process.argv[3];
const reply = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method } = JSON.parse(line);
  fs.appendFileSync(log,method+'\\n');
  if (method === 'initialize') return reply({ id, result: { protocolVersion: 1 } });
  if (method === 'session/resume' && mode === 'resume') return reply({ id, error: { code: -32001, message: 'VALIDATION_REQUIRED' } });
  if (method === 'session/new' || method === 'session/resume') return reply({ id, result: { sessionId: 'simulated' } });
  if (method !== 'session/prompt') return reply({ id, result: {} });
  if (mode === 'challenge') return reply({ id, result: { text: '⚠️ Verification Required\\nprivate-link' } });
  if (mode === 'cooldown') return reply({ id, error: { code: -32001, message: 'private-link', data: { status: 503, headers: { 'Retry-After': '600' } } } });
  if (mode === 'rpc') return reply({ id, error: { code: -32001, message: 'private-link', data: { status: 403 } } });
  if (mode === 'limit') return reply({ id, error: { code: 429, message: 'RESOURCE_EXHAUSTED', data: { details: [{ retryDelay: '700s' }] } } });
  if (mode === 'notice') return reply({ id, result: { text: '⚠ Rate limit exceeded' } });
  return reply({ id, result: { text: '⚠ Verification Required', usage: { inputTokens: 10 } } });
});`);

const fakeApi = mode => ({
  apiFormat: 'acp', model: 'gemini-4-hydrogen', baseUrl: 'acp://local',
  acp: { command: process.execPath, args: [fixture, mode, logPath], cwd: root, freshSession: mode !== 'resume', warmPool: false },
  fallback: { enabled: true, baseUrl: 'https://example.invalid/v1', model: 'unreachable', apiKey: 'fixture' }
});
const messages = [{ role: 'user', content: 'fixture' }];
function requests() { return fs.readFileSync(logPath, 'utf8').trim().split('\n'); }
function reset(t) {
  fs.writeFileSync(logPath, '');
  const original = defaultAcpAccess.now;
  t.after(() => {
    const hold = defaultAcpAccess.status();
    if (hold?.retryAt) defaultAcpAccess.now = () => hold.retryAt;
    else if (hold) assert.ok(defaultAcpAccess.resume(hold.pausedAt));
    assert.equal(defaultAcpAccess.status(), null);
    defaultAcpAccess.now = original;
  });
}

for (const [mode, code] of [['challenge', VERIFICATION], ['rpc', DENIED], ['limit', LIMITED], ['notice', LIMITED]]) {
  test('完整请求链只发一次，禁止跨模型、跨会话和 HTTP 兜底 ' + mode, async t => {
    reset(t);
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.api = fakeApi(mode);
    setRuntimeConfig(cfg);
    let http = 0;
    t.mock.method(globalThis, 'fetch', async () => { http++; throw new Error('unexpected request'); });
    const start = Date.now();
    await assert.rejects(chatCompletionWithRetry({ messages }, 3), error => {
      assert.equal(error.code, code);
      assert.equal(isRetryableError(error), false);
      assert.doesNotMatch(String(error) + JSON.stringify(error), /private-link/);
      return true;
    });
    if (mode === 'limit') assert.ok(defaultAcpAccess.status().retryAt >= start + 700_000);
    assert.equal(prewarmAcpFromConfig(cfg.api), null);
    await assert.rejects(acpChatCompletion({ api: fakeApi('other'), messages, purpose: 'judge' }), { code });
    await assert.rejects(readAgyUsage(path.join(root, 'agy'), root, async () => { http++; }), { code });
    assert.equal(http, 0);
    assert.deepEqual(requests(), ['initialize', 'session/new', 'session/prompt']);
  });
}

test('正常花费 token 的回复不误停，恢复会话时若上游拒绝就不再新建会话', async t => {
  reset(t);
  const opts = { api: fakeApi('resume'), sessionKey: 'local-fixture', messages };
  const first = await acpChatCompletion(opts);
  assert.equal(first.choices[0].message.content, '⚠ Verification Required');
  assert.equal(defaultAcpAccess.status(), null);
  await assert.rejects(acpChatCompletion({ ...opts, messages: [
    ...messages, first.choices[0].message, { role: 'user', content: 'next' }
  ] }), { code: VERIFICATION });
  assert.deepEqual(requests(), ['initialize', 'session/new', 'session/prompt', 'initialize', 'session/resume']);
});

test('手动用量收到验证后也暂停，统计与日志不含错误明细', async t => {
  reset(t);
  const body = { command: { error: { message: 'VALIDATION_REQUIRED private-link', code: 403 } } };
  await assert.rejects(
    readAgyUsage(path.join(root, 'agy'), root, async () => ({ stdout: JSON.stringify(body) })),
    { code: VERIFICATION }
  );
  assert.doesNotMatch(JSON.stringify(defaultAcpAccess.status()), /private-link/);
  await assert.rejects(acpChatCompletion({ api: fakeApi('other'), messages }), { code: VERIFICATION });
  assert.deepEqual(requests(), ['']);
});

test('A temporary ACP failure cannot reopen its budget via a backup when Retry-After is too long', async t => {
  reset(t);
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.api = fakeApi('cooldown');
  setRuntimeConfig(cfg);
  let http = 0;
  t.mock.method(globalThis, 'fetch', async () => { http++; throw new Error('unexpected'); });
  await assert.rejects(chatCompletionWithRetry({ messages, requestBudget: { timeoutMs: 5000 } }), { code: 'LLM_RETRY_DEADLINE' });
  assert.equal(http, 0);
  assert.equal(requests().filter(x => x === 'session/prompt').length, 1);
  assert.equal(defaultAcpAccess.status(), null);
});
