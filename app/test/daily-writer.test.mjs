import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'daily-writer-'));
process.env.QQ_AGENT_DATA_DIR = dir;
const { DEFAULT_CONFIG, getConfig, reloadConfig, updateConfig } = await import('../src/core/config.js');
const { dailyWriterView, dailyWriterRequest, applyDailyWriter } = await import('../src/core/daily-writer.js');
const { chatCompletionWithRetry } = await import('../src/llm/llm.js');
const { DailyMomentsManager } = await import('../src/features/daily-moments.js');

const file = path.join(dir, 'config.json');
const request = () => dailyWriterRequest(dailyWriterView(getConfig()));
const fixed = (model = 'writer', thinking = 'low') => ({ mode: 'fixed', model, thinking });
const saveWriter = writer => updateConfig({ dailyMoments: { writer } });
const messages = [{ role: 'user', content: 'test' }];

function load(api = {}) {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.timeControl.enabled = false;
  cfg.api = {
    ...cfg.api, baseUrl: 'acp://local', apiFormat: 'acp', model: 'chat',
    acp: { model: 'chat', freshSession: false }, thinking: { chat: 'low', write: 'medium' }, ...api
  };
  fs.writeFileSync(file, JSON.stringify(cfg));
  return reloadConfig();
}
beforeEach(() => { load(); });
after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('old config is unchanged until the first effective model or write intent change', () => {
  assert.equal(request(), null);
  updateConfig({ api: { thinking: { chat: 'high' } } });
  assert.equal(getConfig().dailyMoments.writer, undefined);
  const saved = updateConfig({ api: { model: 'other', acp: { model: 'other' }, thinking: { write: 'low' } } });
  assert.equal(saved.api.model, 'other');
  assert.deepEqual(saved.dailyMoments.writer, { ...fixed('chat', 'medium'), channel: 'acp' });
  assert.equal(saved.dailyMoments.enabled, false);
  const reloaded = reloadConfig();
  assert.deepEqual(request(), { model: 'chat', thinking: 'medium', channel: 'acp' });
  const selected = applyDailyWriter(reloaded.api, request());
  assert.equal(selected.acp.model, 'chat');
  assert.equal(selected.model, 'chat');
  assert.equal(reloaded.api.acp.model, 'other');
  assert.equal(reloaded.api.thinking.write, 'low');
  updateConfig({ api: { __replace__: { ...reloaded.api, model: 'third', acp: { model: 'third' } } } });
  assert.equal(request().model, 'chat');
});

test('ACP suffix, global write change and explicit opt-in to follow', () => {
  load({ acp: { model: 'writer-high' } });
  updateConfig({ api: { acp: { model: 'new' } } });
  assert.deepEqual(request(), { model: 'writer', thinking: 'high', channel: 'acp' });
  saveWriter({ mode: 'follow' });
  updateConfig({ api: { acp: { model: 'next' } } });
  assert.equal(request(), null);
  assert.deepEqual(getConfig().dailyMoments.writer, { mode: 'follow' });
  assert.equal(dailyWriterView(reloadConfig()).model, 'next');
  load();
  updateConfig({ api: { thinking: { write: 'high' } } });
  assert.equal(request().thinking, 'medium');
});

test('invalid settings are atomic, channel changes require a new choice and never copy credentials', () => {
  saveWriter({ ...fixed(), apiKey: 'ignored', command: 'ignored', env: { sample: 'ignored' } });
  const disk = fs.readFileSync(file, 'utf8');
  assert.deepEqual(getConfig().dailyMoments.writer, { ...fixed(), channel: 'acp' });
  for (const bad of [[], null, 2, { mode: 'unknown' }, fixed(''), fixed('bad\nname'), fixed('https://invalid.test/'),
    fixed('writer-high'), fixed('writer', 'bad'), { __replace__: fixed('bad model') }]) {
    assert.throws(() => saveWriter(bad), { httpStatus: 400 });
    assert.equal(fs.readFileSync(file, 'utf8'), disk);
  }
  const old = request();
  const changed = updateConfig({ api: { apiFormat: 'openai', baseUrl: 'https://example.invalid/v1', model: 'http' } });
  assert.throws(request, /通道/);
  assert.throws(() => applyDailyWriter(changed.api, old), /通道/);
  assert.throws(() => saveWriter({ ...fixed(), channel: 'acp' }), /通道/);
  saveWriter({ ...fixed('new'), channel: 'http:example.invalid' });
  assert.equal(request().model, 'new');
  saveWriter({ mode: 'follow' });
  assert.equal(request(), null);
});

test('HTTP uses the per-service write intent and keeps regular write and chat calls separate', async t => {
  load({
    apiFormat: 'openai', baseUrl: 'https://example.invalid/v1',
    thinkingByService: { 'example.invalid': { write: 'high', chat: 'low' } },
    thinkingParams: { high: { reasoning_effort: 'high' }, low: { reasoning_effort: 'low' } }
  });
  updateConfig({ api: { model: 'new', thinkingByService: { 'example.invalid': { write: 'low' } } } });
  assert.equal(request().thinking, 'high');
  const bodies = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return Response.json({ choices: [{ message: { content: 'ok' } }] });
  });
  const dailyWriter = request();
  await chatCompletionWithRetry({ messages, purpose: 'write', dailyWriter }, 0);
  await chatCompletionWithRetry({ messages, purpose: 'write' }, 0);
  await chatCompletionWithRetry({ messages, purpose: 'chat', dailyWriter }, 0);
  assert.deepEqual(bodies.map(body => [body.model, body.reasoning_effort]), [
    ['chat', 'high'], ['new', 'low'], ['new', 'low']
  ]);
});

test('temporary HTTP fallback does not advance the permanent chat queue or apply the writer twice', async t => {
  load({
    apiFormat: 'openai', baseUrl: 'https://example.invalid/v1',
    fallback: { model: 'spare', enabled: true }
  });
  updateConfig({ modelReplacement: { chat: { enabled: true, entries: [{ providerId: 'absent', model: 'next' }] } } });
  saveWriter(fixed('writer', 'on'));
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    sent.push(JSON.parse(init.body).model);
    return sent.length === 1 ? new Response('unavailable', { status: 503 }) : Response.json({ choices: [{ message: { content: 'ok' } }] });
  });
  const response = await chatCompletionWithRetry({ messages, purpose: 'write', dailyWriter: request() }, 0);
  assert.deepEqual(sent, ['writer', 'spare']);
  assert.equal(response.viaFallback, true);
  assert.equal(response.model, 'spare');
  assert.equal(getConfig().modelReplacement.chat.enabled, true);
  assert.equal(getConfig().api.model, 'chat');
});

test('draft captures a single non-secret writer across tool rounds and records the actual served model', async () => {
  updateConfig({ dailyMoments: { enabled: true, autoPublish: false, source: 'self', writer: fixed() } });
  const seen = [];
  const manager = new DailyMomentsManager({
    store: { listChats: () => [] }, memory: {}, stickers: { sync: async () => ({ entries: [] }) },
    onebot: { call: () => assert.fail('no QQ calls') },
    complete: async ({ purpose, dailyWriter }) => {
      assert.equal(purpose, 'write');
      seen.push(dailyWriter);
      const first = seen.length === 1;
      if (first) saveWriter(fixed('next'));
      const fn = first ? { name: 'web_search', arguments: '{"query":"test"}' } : {
        name: 'submit_daily_moment', arguments: JSON.stringify({ decision: 'skip', reason: '稍后', content: '', imageIds: [], groupSummaries: [] })
      };
      return { model: 'served', message: { tool_calls: [{ id: 'step-' + seen.length, type: 'function', function: fn }] } };
    },
    search: async () => ({ results: [] }), stateFile: path.join(dir, 'draft.json'), log: () => {}
  });
  const result = await manager.runNow({ publish: false });
  assert.equal(result.record.status, 'preview');
  assert.equal(result.record.model, 'served');
  assert.equal(seen.length, 2);
  for (const call of seen) assert.deepEqual(call, { channel: 'acp', model: 'writer', thinking: 'low' });
  assert.equal(request().model, 'next');
});
