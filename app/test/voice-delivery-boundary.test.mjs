import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, test } from 'node:test';

const dataDir = mkdtempSync(join(tmpdir(), 'qq-voice-delivery-'));
process.env.QQ_AGENT_DATA_DIR = dataDir;
after(() => rmSync(dataDir, { recursive: true, force: true }));
const { DEFAULT_CONFIG, setRuntimeConfig } = await import('../src/core/config.js');
const { buildToolDefs } = await import('../src/tools/tools-core.js');
const { voiceQuota } = await import('../src/tools/tool-quotas.js');

beforeEach(() => {
  rmSync(join(dataDir, 'fish-voice.sqlite'), { force: true });
  voiceQuota.reset();
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.tts = { enabled: true, provider: 'fish', apiKey: 'fixture' };
  cfg.humanize.enabled = true;
  cfg.humanize.actions.enabled = true;
  setRuntimeConfig(cfg);
});

function fixture(t, expireAt, status = 200) {
  let current = expireAt !== 'before';
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    if (expireAt === 'synthesis') current = false;
    return new Response(Buffer.alloc(1024), { status });
  });
  const ctx = {
    chatKey: 'group:1', kind: 'group', chatId: '1', session: { sent: [], leaseId: 'lease' },
    actionMemory: new Map(), emit() {},
    deliveryCurrent: t.mock.fn(() => current),
    sender: {
      aiVoice: t.mock.fn(async () => ({ message_id: 8 })),
      voice: t.mock.fn(async () => {
        if (expireAt === 'after') current = false;
        return { message_id: 9 };
      }),
      sendTextBatch: t.mock.fn(async () => ({ sent: [{ text: '附言', messageId: 10 }] }))
    }
  };
  const run = (args = {}, name = 'send_voice') =>
    buildToolDefs().find(d => d.name === name).execute(ctx, { text: '晚安', done: true, ...args });
  return { ctx, fetch, run };
}

function assertSkipped(ctx, result) {
  assert.equal(result.reportIncident, false);
  assert.equal(result.midRunStaleBlocked, true);
  assert.equal(result.autoFinished, undefined);
  assert.equal(ctx.sender.voice.mock.callCount(), 0);
  assert.equal(ctx.sender.aiVoice.mock.callCount(), 0);
  assert.equal(ctx.sender.sendTextBatch.mock.callCount(), 0);
  assert.equal(ctx.actionMemory.size, 0);
  assert.deepEqual(ctx.session.sent, []);
}

test('失效的回复在 Fish 小时额度和合成前停止', async t => {
  const { ctx, fetch, run } = fixture(t, 'before');
  const result = await run({ replyToMessageId: '33' });
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(voiceQuota.snapshot().globalUsed, 0);
  assert.equal(ctx.deliveryCurrent.mock.calls[0].arguments[0], '33');
  assertSkipped(ctx, result);
});

for (const status of [200, 429, 500]) {
  test('等待 Fish 期间原消息失效，响应 ' + status + ' 不外发也不退已用额度', async t => {
    const { ctx, fetch, run } = fixture(t, 'synthesis', status);
    const result = await run({ replyToMessageId: '33', followText: '附言' });
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(voiceQuota.snapshot().globalUsed, 1);
    assertSkipped(ctx, result);
    assert.equal(ctx.deliveryCurrent.mock.calls.at(-1).arguments[0], '33');
  });
}

test('语音已确认后原消息失效，保留成功记录和冷却，只取消附言', async t => {
  const { ctx, fetch, run } = fixture(t, 'after');
  const result = await run({ text: 'おやすみ', followText: '附言' });
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(ctx.sender.voice.mock.callCount(), 1);
  assert.equal(ctx.sender.sendTextBatch.mock.callCount(), 0);
  assert.equal(ctx.session.visibleReply, true);
  assert.deepEqual(ctx.session.sent.map(m => m.messageId), [9]);
  assert.ok(ctx.actionMemory.get(ctx.chatKey)?.at?.voice);
  assert.equal(result.partialFailure, true);
  assert.equal(result.autoFinished, undefined);
  assert.equal(JSON.parse(result.content).followStatus, 'cancelled');
  assert.equal(JSON.parse(result.content).sent, true);
});

test('原生语音也拦截已失效的回复，不使用 Fish 额度', async t => {
  const { ctx, fetch, run } = fixture(t, 'before');
  const result = await run({ character: 'fixture' }, 'send_qq_voice');
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(voiceQuota.snapshot().globalUsed, 0);
  assertSkipped(ctx, result);
});

test('输入仍有效时，语音和附言都成功才允许 done 收尾', async t => {
  const { ctx, run, fetch } = fixture(t);
  const result = await run({ text: 'おやすみ', followText: '附言' });
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(ctx.session.sent.map(m => m.messageId), [9, 10]);
  assert.equal(result.autoFinished, true);
});
