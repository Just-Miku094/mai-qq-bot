import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-budget-'));
process.env.QQ_AGENT_DATA_DIR = dir;
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const { DEFAULT_CONFIG, setRuntimeConfig, getConfig } = await import('../src/core/config.js');
const { normalizeModelReplacement } = await import('../src/core/model-replacement-config.js');
const { chatCompletionWithRetry, chatCompletion, llmRequestStats } = await import('../src/llm/llm.js');
const { retryAfterMs } = await import('../src/llm/llm-resilience.js');

const started = 1700000000000;
const settle = () => new Promise(resolve => setImmediate(resolve));
const input = { messages: [{ role: 'user', content: 'redacted-fixture' }] };
const ok = (content = 'ok') => Response.json({ choices: [{ message: { content } }] });
const err = (status, code, retry) => Response.json({ error: { code } },
  { status, headers: retry ? { 'Retry-After': retry } : {} });

function fixture(t, handler, random = 0.5) {
  const cfg = structuredClone(DEFAULT_CONFIG);
  const ids = ['A', 'B', 'C', 'D', 'E', 'F'];
  cfg.providers = ids.map(id => ({ id, displayName: id, baseURL: 'https://' + id + '.invalid/v1', models: [id] }));
  cfg.providerKeys = Object.fromEntries(ids.map(id => [id, 'private-' + id]));
  cfg.api = { ...cfg.api, provider: 'A', apiFormat: 'openai', baseUrl: 'https://A.invalid/v1', model: 'A', apiKey: '',
    timeoutMs: 10000, fallback: { enabled: true, model: 'spare' } };
  cfg.modelReplacement = normalizeModelReplacement({ chat: { enabled: true,
    entries: ids.slice(1).map(model => ({ source: 'catalog', providerId: model, model })),
    triggers: { http401: true, http402: true, http403: true, quota429: true } } });
  setRuntimeConfig(cfg);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: started });
  t.mock.method(Math, 'random', () => random);
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (_url, opts) => {
    const model = JSON.parse(opts.body).model;
    seen.push({ model, ms: Date.now() - started, signal: opts.signal });
    return handler(seen.length, opts);
  });
  return seen;
}

test('Retry-After accepts integer seconds and canonical dates, never malformed lengths', () => {
  assert.equal(retryAfterMs('10'), 10000);
  assert.equal(retryAfterMs(new Date(started + 3000).toUTCString(), started), 3000);
  assert.equal(retryAfterMs(new Date(started - 1000).toUTCString(), started), 0);
  for (const value of ['-1', '01.2', '200ms', '1e4', '123, 33', '', '2027-03-02']) assert.equal(retryAfterMs(value), 0);
  assert.ok(retryAfterMs('9'.repeat(500)) > 2147483647);
});

for (const [status, code] of [[401, 'key'], [403, 'forbidden'], [402, 'insufficient_balance'], [402, 'unknown'],
  [429, 'insufficient_quota'], [429, 'billing_hard_limit_reached'], [400, 'bad_request'], [503, 'invalid_api_key']]) {
  test('no retries, queue writes or fallback on ' + status + ' / ' + code, async t => {
    const seen = fixture(t, () => err(status, code));
    await assert.rejects(chatCompletionWithRetry(input, 30), new RegExp(String(status)));
    assert.equal(seen.length, 1);
    assert.equal(getConfig().modelReplacement.chat.nextIndex, 0);
  });
}

test('429 only retries the same route and honors the larger delay, including a later 503', async t => {
  const seen = fixture(t, n => n === 1 ? err(429, 'rate_limit_exceeded', '3') : err(503));
  const run = assert.rejects(chatCompletionWithRetry(input, 1), /503/);
  await settle();
  t.mock.timers.tick(2999);
  await settle();
  assert.equal(seen.length, 1);
  t.mock.timers.tick(1);
  await run;
  assert.deepEqual(seen.map(x => [x.model, x.ms]), [['A', 0], ['A', 3000]]);
  assert.equal(getConfig().modelReplacement.chat.nextIndex, 0);
});

test('HTTP date honored on fallback, retry jitter stays bounded', async t => {
  const seen = fixture(t, n => n === 1 ? err(502, '', new Date(started + 2000).toUTCString())
    : n === 2 ? err(500) : ok(), 0);
  const run = chatCompletionWithRetry(input, 0);
  await settle();
  t.mock.timers.tick(2000);
  await settle();
  t.mock.timers.tick(1600);
  assert.equal((await run).viaFallback, true);
  assert.deepEqual(seen.map(x => [x.model, x.ms]), [['A', 0], ['spare', 2000], ['spare', 3600]]);
});

for (const status of [429, 502, 402]) {
  test('Retry-After exceeding remaining time blocks all routes on ' + status, async t => {
    const seen = fixture(t, () => err(status, status === 402 ? 'model_unavailable' : '', '11'));
    await assert.rejects(chatCompletionWithRetry(input), { code: 'LLM_RETRY_DEADLINE' });
    assert.equal(seen.length, 1);
    assert.equal(getConfig().modelReplacement.chat.nextIndex, 0);
  });
}

test('a long configured queue does not refill the shared 5 attempts', async t => {
  const seen = fixture(t, () => err(402, 'model_unavailable'));
  await assert.rejects(chatCompletionWithRetry({ ...input, requestBudget: { maxAttempts: 99 } }, 50), /402/);
  assert.deepEqual(seen.map(x => x.model), ['A', 'B', 'C', 'D', 'E']);
  assert.equal(getConfig().modelReplacement.chat.nextIndex, 4);
});

test('replacement, retry and fallback consume the same physical attempt budget', async t => {
  const seen = fixture(t, n => n === 1 ? err(402, 'model_unavailable') : err(503));
  const run = assert.rejects(chatCompletionWithRetry({ ...input, requestBudget: { maxAttempts: 4 } }, 1), /503/);
  await settle();
  t.mock.timers.tick(2000);
  await settle();
  t.mock.timers.tick(4000);
  await run;
  assert.deepEqual(seen.map(x => x.model), ['A', 'B', 'B', 'spare']);
});

test('the original deadline bounds a stalled fallback and rejects late success', async t => {
  let finish;
  const seen = fixture(t, n => n === 1 ? err(503) : new Promise(resolve => { finish = resolve; }));
  const run = assert.rejects(chatCompletionWithRetry({ ...input, requestBudget: { timeoutMs: 1200 } }, 0), { code: 'LLM_DEADLINE' });
  await settle();
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(seen[1].signal.aborted, false);
  t.mock.timers.tick(200);
  await run;
  assert.equal(seen[1].signal.aborted, true);
  finish(ok());
  await settle();
  assert.equal(seen.length, 2);
});

test('pre-cancel and cancellation during sleep eliminate future dispatches', async t => {
  const seen = fixture(t, () => err(429, '', '5'));
  const cancel = new AbortController();
  const reason = Object.assign(new Error('withdrawn'), { code: 'DELIVERY_CANCELLED' });
  await assert.rejects(chatCompletionWithRetry({ ...input, signal: AbortSignal.abort(reason) }), { code: reason.code });
  const run = assert.rejects(chatCompletionWithRetry({ ...input, signal: cancel.signal }), { code: reason.code });
  await settle();
  cancel.abort(reason);
  await run;
  t.mock.timers.tick(30000);
  await settle();
  assert.equal(seen.length, 1);
});

test('beforeRequest revalidates recalled evidence after waiting and before any resend', async t => {
  let valid = true;
  const seen = fixture(t, () => err(503));
  const run = assert.rejects(chatCompletionWithRetry({ ...input, beforeRequest: () => {
    if (!valid) throw Object.assign(new Error(), { code: 'DELIVERY_CANCELLED' });
  } }), { code: 'DELIVERY_CANCELLED' });
  await settle();
  valid = false;
  t.mock.timers.tick(1000);
  await run;
  assert.equal(seen.length, 1);
});

test('tool history, committed transport effects and explicit side-effects prohibit retries', async t => {
  const seen = fixture(t, n => {
    if (n === 3) throw Object.assign(new Error('network'), { sideEffectsCommitted: true });
    return err(503);
  });
  await assert.rejects(chatCompletionWithRetry({ messages: [{ role: 'tool', content: 'done' }] }), /503/);
  await assert.rejects(chatCompletionWithRetry({ ...input, hasSideEffects: true }), /503/);
  await assert.rejects(chatCompletionWithRetry(input), /network/);
  assert.equal(seen.length, 3);
});

test('moderation resends respect side effects and shared attempts', async t => {
  const seen = fixture(t, () => ok('This request was considered high risk.'));
  await chatCompletionWithRetry({ ...input, sideEffectsCommitted: true });
  await chatCompletionWithRetry({ ...input, requestBudget: { maxAttempts: 1 } });
  assert.equal(seen.length, 2);
});

test('direct and retried requests count parameter compatibility sends against the same cap', async t => {
  const seen = fixture(t, () => err(400, 'unknown thinking parameter'));
  const cfg = structuredClone(getConfig());
  cfg.api.thinking = 'off';
  cfg.api.thinkingParams = { off: { enable_thinking: false } };
  setRuntimeConfig(cfg);
  await assert.rejects(chatCompletion({ ...input, requestBudget: { maxAttempts: 1 } }), /400/);
  await assert.rejects(chatCompletionWithRetry({ ...input, requestBudget: { maxAttempts: 2 } }), /400/);
  assert.equal(seen.length, 3);
});

test('fixed counters contain no upstream data and are returned as detached copies', async t => {
  fixture(t, () => err(429, 'insufficient_quota'));
  const before = llmRequestStats();
  await assert.rejects(chatCompletionWithRetry(input), /429/);
  const snapshot = llmRequestStats();
  assert.equal(snapshot.limited - before.limited, 1);
  assert.equal(snapshot.depleted - before.depleted, 1);
  assert.ok(Object.values(snapshot).every(Number.isSafeInteger));
  snapshot.attempts = -42;
  assert.ok(llmRequestStats().attempts >= 1);
  assert.doesNotMatch(JSON.stringify(snapshot), /redacted-fixture|private-|insufficient_quota|\.invalid/);
});

test('turn without memory references rechecks its original message after backoff', async t => {
  const { bindDelivery } = await import('../src/core/turn-executor-delivery.js');
  const seen = fixture(t, () => err(503));
  let row = { state: 'leased', lease_id: 'active' };
  const { complete } = bindDelivery({
    agent: { store: { deliverySource: () => row } }, session: { leaseId: 'active' },
    chatKey: 'group:fixture', triggerEntries: [{ id: 1 }], manual: true,
    ctx: { mediaSources: new Set() }, projectionRefs: [], midRunGuard: { beforeDelivery: () => true }
  });
  const task = assert.rejects(complete(input), { code: 'DELIVERY_CANCELLED' });
  await settle();
  row = { ...row, eventKind: 'recalled' };
  t.mock.timers.tick(1000);
  await task;
  assert.equal(seen.length, 1);
});

test('307/308 cannot silently replay a model POST', async t => {
  const seen = fixture(t, (n, init) => {
    assert.equal(init.redirect, 'manual');
    return new Response('', { status: n === 1 ? 307 : 308, headers: { location: '/other' } });
  });
  for (const status of [307, 308]) await assert.rejects(chatCompletionWithRetry(input), { status });
  assert.equal(seen.length, 2);
});

test('broken rejection bodies cannot hide an auth failure or a rate limit', async t => {
  const seen = fixture(t, n => new Response(new ReadableStream({
    start(controller) { controller.error(new Error('broken')); }
  }), { status: n === 1 ? 401 : 429, headers: { 'Retry-After': '20' } }));
  for (const status of [401, 429]) {
    await assert.rejects(chatCompletionWithRetry(input), { status, retryAfterMs: 20000, noReplay: true });
  }
  assert.equal(seen.length, 2);
  assert.equal(getConfig().modelReplacement.chat.nextIndex, 0);
});

test('error envelopes under HTTP 200 stop all routes and suppress raw details', async t => {
  const seen = fixture(t, n => err(200, ['invalid_api_key', 'quota_exhausted', 'rate_limit_exceeded'][n - 1]));
  for (const status of [403, 402, 429]) await assert.rejects(chatCompletionWithRetry(input), { status, noReplay: true });
  assert.equal(seen.length, 3);
});

test('a terminal attempt cannot refill its budget via wake settlement, but a clean drain may resume', async t => {
  const { failWake } = await import('../src/core/wake-settlement.js');
  const seen = fixture(t, () => err(503));
  const failures = [];
  const store = { failLease: (_id, _message, opts) => failures.push(opts.retryable) };
  const lease = { id: 'active' };
  const error = await chatCompletionWithRetry({ ...input, requestBudget: { maxAttempts: 1 } }).catch(e => e);
  assert.equal(error.status, 503);
  failWake({ store }, 'group:fixture', { lease, error });
  for (const draining of [false, true]) {
    const stopped = new Error('Run cancelled');
    failWake({ store, draining }, 'group:fixture', { lease, error: stopped, signal: AbortSignal.abort(stopped) });
  }
  assert.deepEqual(failures, [false, false, true]);
  assert.equal(seen.length, 1);
});
