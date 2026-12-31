import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'qq-voice-flight-'));
process.env.QQ_AGENT_DATA_DIR = dir;
after(() => rmSync(dir, { recursive: true, force: true }));
const { DEFAULT_CONFIG, getConfig, setRuntimeConfig } = await import('../src/core/config.js');
const { ChatStore } = await import('../src/core/store.js');
const { createDeliveryGuard } = await import('../src/core/delivery-guard.js');
const { markRecalled } = await import('../src/console/recall-sync.js');
const { reminderToolDefs } = await import('../src/tools/tool-reminders.js');
const { voiceQuota } = await import('../src/tools/tool-quotas.js');
const { voiceFlightStats } = await import('../src/tools/voice-flight.js');
const { synthesizeSpeech } = await import('../src/llm/tts.js');
const { modelHttpError } = await import('../src/llm/model-http-error.js');
const voice = reminderToolDefs().find(tool => tool.name === 'send_voice');

beforeEach(t => {
  t.mock.method(Date, 'now', () => Date.UTC(2026, 2, 15, 7));
  rmSync(join(dir, 'fish-voice.sqlite'), { force: true });
  voiceQuota.reset();
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.tts = { enabled: true, provider: 'fish', apiKey: 'fixture' };
  cfg.humanize.enabled = cfg.humanize.actions.enabled = true;
  setRuntimeConfig(cfg);
  t.after(() => assert.equal(voiceFlightStats().active, 0));
});

function fixture(t) {
  const controller = new AbortController();
  const barrier = Promise.withResolvers();
  const sent = t.mock.fn(async () => ({ message_id: 8 }));
  const fallback = t.mock.fn(async () => ({ sent: [{ text: '附言', messageId: 9 }] }));
  const ctx = {
    chatKey: 'group:1', session: { sent: [], leaseId: 'lease' },
    actionMemory: new Map(), sender: { voice: sent, sendTextBatch: fallback },
    signal: controller.signal, deliveryCurrent: () => true
  };
  const fetch = t.mock.method(globalThis, 'fetch', async (_url, { signal }) => {
    signal.throwIfAborted();
    signal.addEventListener('abort', () => barrier.reject(signal.reason), { once: true });
    return barrier.promise;
  });
  const run = (args, context = ctx) => voice.execute(context, { text: '测试', ...args });
  const complete = (status = 200) => barrier.resolve(new Response(Buffer.alloc(1024), { status }));
  return { ctx, run, fetch, complete, sent, fallback, controller };
}

test('simultaneous copies share one receipt, one cooldown, one follow-up and no reusable audio', async t => {
  const { ctx, run, fetch, complete, sent, fallback } = fixture(t);
  const before = voiceFlightStats();
  const burst = Array.from({ length: 20 }, () => run({ done: true, followText: '附言' }));
  complete();
  const receipts = await Promise.all(burst);
  assert.ok(receipts.every(r => r.autoFinished && r.content === receipts[0].content));
  assert.notEqual(receipts[0], receipts[1]);
  assert.equal(voiceFlightStats().joined - before.joined, 19);
  assert.equal(voiceQuota.snapshot().globalUsed, 1);
  assert.equal(ctx.session.actionPolicy.count, 1);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(sent.mock.callCount(), 1);
  assert.equal(fallback.mock.callCount(), 1);
  assert.deepEqual(ctx.session.sent.map(m => m.messageId), [8, 9]);
  assert.equal((await run()).isError, true);
  assert.equal((await run({}, { ...ctx, session: { sent: [] } })).isError, true);
  assert.equal(fetch.mock.callCount(), 1);
});

test('different turn, chat, lease, adapter, action, voice or config generation cannot join', async t => {
  const { ctx, run, fetch, complete } = fixture(t);
  const before = voiceFlightStats();
  const owner = run();
  for (const args of [{ text: '另一个' }, { followText: '附言' }, { emotion: 'soft' },
    { replyToMessageId: '8' }, { atUserId: '4' }, { meaning: '另一句' }, { done: true }]) {
    assert.equal((await run(args)).isError, true);
  }
  for (const [obj, key, value] of [[ctx, 'chatKey', 'private:3'], [ctx.session, 'leaseId', 'another'],
    [ctx, 'sender', {}], [ctx, 'signal', new AbortController().signal], [getConfig().tts, 'voice', 'another']]) {
    const old = obj[key];
    obj[key] = value;
    assert.equal((await run()).isError, true);
    obj[key] = old;
  }
  assert.equal((await run({}, { ...ctx })).isError, true, 'different context hits the live ticket guard');
  setRuntimeConfig(structuredClone(getConfig()));
  assert.equal((await run()).isError, true);
  complete();
  assert.equal(JSON.parse((await owner).content).sent, true);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(voiceFlightStats().joined, before.joined);
});

test('durable recall cancels only this source and interrupts the outstanding Fish request', async t => {
  const { ctx, run, fetch, sent, fallback } = fixture(t);
  const store = new ChatStore(0, { dataDir: dir, filename: 'messages.sqlite' });
  t.after(() => store.close());
  for (const [chat, mid] of [['group:1', 1], ['group:1', 2], ['group:2', 1]]) {
    store.appendIncoming(chat, { mid, ts: Date.now(), senderId: '3', text: '样例' });
  }
  ctx.store = store;
  ctx.deliveryCurrent = createDeliveryGuard({
    store, session: ctx.session, chatKey: ctx.chatKey, midRunGuard: { beforeDelivery: () => true }
  }).beforeDelivery;
  const before = voiceFlightStats();
  const calls = [run({ replyToMessageId: '1' }), run({ replyToMessageId: '1' })];
  const signal = fetch.mock.calls[0].arguments[1].signal;
  markRecalled(store, 'group:2', 1);
  markRecalled(store, 'group:1', 2);
  assert.equal(signal.aborted, false);
  markRecalled(store, 'group:1', 1);
  assert.equal(signal.aborted, true);
  for (const r of await Promise.all(calls)) assert.equal(r.midRunStaleBlocked, true);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(sent.mock.callCount() + fallback.mock.callCount(), 0);
  assert.equal(voiceQuota.snapshot().globalUsed, 1);
  assert.equal(voiceFlightStats().recalled - before.recalled, 1);
});

for (const when of ['before', 'admission', 'inflight']) {
  test('cancel ' + when + ' charges only dispatched requests and never falls back', async t => {
    const { ctx, run, fetch, controller, sent, fallback } = fixture(t);
    const cancel = () => controller.abort(Object.freeze(new Error('fixture')));
    if (when === 'before') cancel();
    if (when === 'admission') ctx.deliveryCurrent = () => { cancel(); return true; };
    const request = run();
    if (when === 'inflight') cancel();
    assert.equal((await request).isError, true);
    assert.equal((await run()).isError, true);
    assert.equal(fetch.mock.callCount(), Number(when === 'inflight'));
    assert.equal(voiceQuota.snapshot().globalUsed, Number(when === 'inflight'));
    assert.equal(sent.mock.callCount() + fallback.mock.callCount(), 0);
  });
}

for (const mode of ['send', 'fallback', 'japanese', 'throttle']) {
  test('no replay or raw errors after ' + mode + ' failure', async t => {
    const { ctx, run, fetch, complete, fallback, sent } = fixture(t);
    const error = new Error('synthetic-canary');
    if (mode === 'send') sent.mock.mockImplementation(async () => { throw error; });
    if (mode === 'fallback') fallback.mock.mockImplementation(async () => { throw error; });
    const action = () => run({ text: mode === 'japanese' ? 'テスト' : '样例' });
    const calls = [action(), action()];
    complete(mode === 'send' ? 200 : mode === 'throttle' ? 429 : 500);
    const [a, b] = await Promise.all(calls);
    assert.deepEqual(a, b);
    if (mode === 'japanese') assert.equal(a.errorCode, 'VOICE_HTTP');
    assert.equal((await action()).isError, true);
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(sent.mock.callCount(), Number(mode === 'send'));
    assert.equal(fallback.mock.callCount(), Number(mode === 'fallback' || mode === 'throttle'));
    assert.equal(voiceQuota.snapshot().globalUsed, 1);
    assert.equal(ctx.session.sent.length, Number(mode === 'throttle'));
    assert.doesNotMatch(JSON.stringify([a, voiceFlightStats()]), /synthetic-canary|fixture|group:1|样例|テスト/);
    assert.ok(Object.values(voiceFlightStats()).every(Number.isSafeInteger));
  });
}

test('an injected Fish HTTP failure cannot be mistaken for a replaceable TTS model', async () => {
  let count = 0;
  await assert.rejects(synthesizeSpeech({
    text: '样例', fetchFn: async () => {
      count++;
      throw modelHttpError('synthetic-canary', 401);
    }
  }), error => error.modelRequest !== true && !error.message.includes('synthetic-canary'));
  assert.equal(count, 1);
});

for (const [name, settings, wait] of [
  ['free', { timeoutMs: 30000, model: 's3-pro-free' }, 45000],
  ['custom', { timeoutMs: 8000, model: 's3-pro-free' }, 8000],
  ['other', { timeoutMs: 30000, model: 'other' }, 30000]
]) {
  test('chat voice budget is bounded and cannot replay a late result: ' + name, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    Object.assign(getConfig().tts, settings);
    const { run, fetch, sent, fallback, complete } = fixture(t);
    const pending = run({ text: 'おやすみ' });
    assert.equal(fetch.mock.callCount(), 1);
    const signal = fetch.mock.calls[0].arguments[1].signal;
    t.mock.timers.tick(wait - 1);
    assert.equal(signal.aborted, false);
    t.mock.timers.tick(1);
    const result = await pending;
    assert.equal(result.errorCode, 'VOICE_TIMEOUT');
    assert.equal(result.reportIncident, false);
    assert.ok(signal.aborted);
    complete();
    assert.equal((await run()).isError, true);
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(sent.mock.callCount() + fallback.mock.callCount(), 0);
    assert.equal(voiceQuota.snapshot().globalUsed, 1);
    assert.equal(getConfig().tts.timeoutMs, settings.timeoutMs);
  });
}

test('slow free voice can finish after 30s with one synthesis and a single confirmed send', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  Object.assign(getConfig().tts, { timeoutMs: 30000, model: 's3-pro-free' });
  const { run, fetch, sent, fallback, complete } = fixture(t);
  const pending = run({ text: 'おかえり', meaning: '欢迎回来', done: true });
  t.mock.timers.tick(38000);
  complete();
  assert.ok((await pending).autoFinished);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(sent.mock.callCount(), 1);
  assert.equal(fallback.mock.callCount(), 0);
  assert.equal(voiceQuota.snapshot().globalUsed, 1);
});

test('cancellation during the slow interval is final', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  Object.assign(getConfig().tts, { timeoutMs: 30000, model: 's3-pro-free' });
  const { run, fetch, sent, fallback, controller, complete } = fixture(t);
  const pending = run({ text: 'おかえり', done: true });
  t.mock.timers.tick(31000);
  controller.abort();
  complete();
  assert.ok((await pending).isError);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(sent.mock.callCount() + fallback.mock.callCount(), 0);
  assert.equal(voiceQuota.snapshot().globalUsed, 1);
});
