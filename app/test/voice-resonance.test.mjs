import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { decisionTrace, traceExpression, withDecisionTrace } from '../src/core/decision-trace.js';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-voice-res-'));
process.env.QQ_AGENT_DATA_DIR = dataDir;

const {
  applyFishEmotionActing,
  paceMelodicHumming,
  estimateVoiceDurationSeconds,
  FISH_MAX_SPOKEN_CHARS
} = await import('../src/llm/tts-fish.js');
const {
  formatVoiceHistoryLabel,
  buildVoiceResonanceHint
} = await import('../src/maibot/voice-resonance.js');
const { loadConfig, updateConfig } = await import('../src/core/config.js');
const { buildToolDefs, executeTool } = await import('../src/tools/tools-core.js');

test('tts-fish: encouraging/teasing/humming actors, anti-rap humming prefix & real byte duration', () => {
  const enc = applyFishEmotionActing('ゆっくりでいいんだよ、大丈夫。', { emotion: 'encouraging' });
  assert.match(enc, /^\[speaking warmly and gently\] \[chuckle\]/);

  const tease = applyFishEmotionActing('ざぁこ、ざぁこ！', { emotion: '调侃' });
  assert.match(tease, /^\[playful\] \[chuckle\]/);

  const humJp = applyFishEmotionActing('きらきら、ひかる、夜空の星よ', { emotion: 'humming' });
  assert.match(humJp, /^\[soft, gentle melodic humming\] んー、ふふーん…… /);

  // Already has humming lead -> do not duplicate
  const already = paceMelodicHumming('んー、らららー……おやすみ');
  assert.equal(already, 'んー、らららー……おやすみ');

  // Near 80-char boundary -> skips prefix instead of breaching 80-char spoken limit
  const longJp = 'あ'.repeat(FISH_MAX_SPOKEN_CHARS - 2);
  assert.equal(paceMelodicHumming(longJp), longJp);

  // Byte-based duration avoids counting English acting tags as speech seconds
  assert.equal(estimateVoiceDurationSeconds(Buffer.alloc(96000), '짧'), 6);
  assert.equal(estimateVoiceDurationSeconds(null, 'あいうえおかきくけこ'), 2);
});

test('formatVoiceHistoryLabel strips acting tags, keeps full spoken line, and appends Chinese meaning', () => {
  const raw = '[speaking warmly and gently] [chuckle] ゆっくりでいいんだよ、大丈夫。キミならきっとすごい達人になれるから！';
  const label = formatVoiceHistoryLabel(raw, '慢慢来嘛，你肯定能成为厉害的高手');
  assert.equal(label.includes('[speaking'), false);
  assert.equal(label.includes('[chuckle]'), false);
  assert.ok(label.includes('ゆっくりでいいんだよ'));
  assert.ok(label.includes('キミならきっとすごい達人になれるから！'));
  assert.ok(label.includes('（大意：慢慢来嘛，你肯定能成为厉害的高手）'));

  // Same text & meaning -> no duplicate suffix
  assert.equal(formatVoiceHistoryLabel('晚安呀', '晚安呀'), '晚安呀');
});

test('buildVoiceResonanceHint respects ttsEnabled=false, warmth, 12m cooldown, tech guard, and did-not-understand bridge', () => {
  const now = Date.parse('2026-12-10T23:10:00+08:00');
  const warmMemory = {
    getPerson: (id) => id === '200200200'
      ? { relationship: { warmth: 65, interactions: 80 } }
      : { relationship: { warmth: 5, interactions: 2 } }
  };

  // Critical invariant: when TTS is off, NEVER output send_voice
  assert.equal(buildVoiceResonanceHint({
    chatKey: 'private:200200200',
    triggerEntries: [{ self: false, senderId: '200200200', text: '工程考砸了好烦啊' }],
    memory: warmMemory,
    ttsEnabled: false,
    now
  }), '');

  // Warm comfort for familiar friend
  const comfort = buildVoiceResonanceHint({
    chatKey: 'group:900100100',
    triggerEntries: [{ self: false, mentionsSelf: true, senderId: '200200200', text: '今天诸事不顺，考砸了要补考' }],
    memory: warmMemory,
    ttsEnabled: true,
    now
  });
  assert.match(comfort, /encouraging/);

  // Stranger in group (low warmth & interactions) -> stay quiet
  assert.equal(buildVoiceResonanceHint({
    chatKey: 'group:900100100',
    triggerEntries: [{ self: false, mentionsSelf: true, senderId: '300300300', text: '好烦啊累死了' }],
    memory: warmMemory,
    ttsEnabled: true,
    now
  }), '');

  // Proud creative share
  const share = buildVoiceResonanceHint({
    chatKey: 'private:200200200',
    triggerEntries: [{ self: false, senderId: '200200200', text: '刚用Blender渲染完一版，肿么样' }],
    memory: warmMemory,
    ttsEnabled: true,
    now
  });
  assert.match(share, /followText/);

  // Playful banter
  const banter = buildVoiceResonanceHint({
    chatKey: 'group:900100100',
    triggerEntries: [{ self: false, mentionsSelf: true, senderId: '200200200', text: '不许发这个表情包' }],
    memory: warmMemory,
    ttsEnabled: true,
    now
  });
  assert.match(banter, /teasing/);

  // Late-night goodnight (23:10 CST)
  const night = buildVoiceResonanceHint({
    chatKey: 'private:200200200',
    triggerEntries: [{ self: false, senderId: '200200200', text: '困死了先睡了晚安' }],
    memory: warmMemory,
    ttsEnabled: true,
    now
  });
  assert.match(night, /whisper/);

  // 12-minute spontaneous cooldown suppresses repeat voice nudge
  assert.equal(buildVoiceResonanceHint({
    chatKey: 'private:200200200',
    triggerEntries: [{ self: false, senderId: '200200200', text: '又抽风了好难啊' }],
    recentEntries: [{ self: true, ts: now - 3 * 60 * 1000, text: '[语音7秒:ゆっくりでいいんだよ]' }],
    memory: warmMemory,
    ttsEnabled: true,
    now
  }), '');

  // BUT "听不懂日语" follow-up bridge still triggers inside cooldown!
  const follow = buildVoiceResonanceHint({
    chatKey: 'private:200200200',
    triggerEntries: [{ self: false, senderId: '200200200', text: '哇声音好好听，就是没听懂日语' }],
    recentEntries: [{ self: true, ts: now - 2 * 60 * 1000, text: '[语音7秒:ゆっくりでいいんだよ（大意：慢慢来嘛）]' }],
    memory: warmMemory,
    ttsEnabled: true,
    now
  });
  assert.match(follow, /心声跟进/);

  // Technical troubleshooting long question suppresses voice
  assert.equal(buildVoiceResonanceHint({
    chatKey: 'private:200200200',
    triggerEntries: [{ self: false, senderId: '200200200', text: '为什么合成器里的缩放节点导致渲染器输出报错和参数不一致？' }],
    memory: warmMemory,
    ttsEnabled: true,
    now
  }), '');

  // Qzone cross-channel proactive care
  const qz = buildVoiceResonanceHint({
    chatKey: 'private:200200200',
    proactive: true,
    wakeNote: '空间近况回响：你刚刷到小友在 QQ 空间发了动态「今天考砸了有点难过」',
    ttsEnabled: true,
    now
  });
  assert.match(qz, /send_voice/);
});

test('send_voice tool records clean full label + meaning, optional followText, target, and done:true', async () => {
  loadConfig();
  updateConfig({
    tts: { enabled: true, provider: 'openai', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'test-key', model: 'tts-1', voice: 'alloy' },
    humanize: { actions: { enabled: false } }
  });
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(Buffer.alloc(96000), { status: 200 });
  try {
    const voiceCalls = [];
    const textCalls = [];
    const ctx = {
      chatKey: 'group:900100100',
      kind: 'group',
      chatId: '900100100',
      session: { leaseId: 'lease-1', sent: [], visibleReply: false },
      store: { findByMid: () => null },
      sender: {
        voice: async (chatKey, payload, opts) => { voiceCalls.push({ chatKey, payload, opts }); return { message_id: '777' }; },
        sendTextBatch: async (chatKey, msgs, opts) => {
          textCalls.push({ chatKey, msgs, opts });
          return { sent: [{ text: msgs[0], at: Date.now(), messageId: '778' }], failed: [] };
        }
      }
    };
    const defs = buildToolDefs({ kind: 'group', chatId: '900100100' });
    const res = await executeTool(defs, ctx, 'send_voice', JSON.stringify({
      text: '[playful] [chuckle] ゆっくりでいいんだよ、大丈夫。キミならきっとすごい達人になれるから！',
      emotion: 'encouraging',
      meaning: '慢慢来嘛，你肯定能成厉害的高手',
      followText: '早点休息哦',
      atUserId: '200200200',
      done: true
    }));
    assert.equal(res.isError, undefined);
    const payload = JSON.parse(res.content);
    assert.equal(payload.sent, true);
    assert.equal(res.autoFinished, true);
    assert.equal(voiceCalls.length, 1);
    assert.equal(voiceCalls[0].payload.seconds, 6);
    assert.equal(voiceCalls[0].payload.label.includes('[playful]'), false);
    assert.ok(voiceCalls[0].payload.label.includes('（大意：慢慢来嘛，你肯定能成厉害的高手）'));
    assert.equal(voiceCalls[0].opts.atUserId, '200200200');
    assert.equal(textCalls.length, 1);
    assert.equal(textCalls[0].msgs[0], '早点休息哦');
    assert.equal(ctx.session.sent.length, 2);
    assert.ok(ctx.session.finishReason.includes('慢慢来嘛'));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('语音请求与拒绝分开处理，明确索要仍遵守真实动作冷却', () => {
  const now = Date.now();
  const hint = (text, options = {}) => buildVoiceResonanceHint({
    chatKey: 'private:111', triggerEntries: [{ text, senderId: '111' }], now,
    ttsEnabled: true, voiceCooldownMs: 90000, ...options
  });
  for (const text of ['想听你的声音', '能不能发条语音', '可不可以发一句语音', '给我发一条日语语音', '用语音说“晚安”', '想听你用日语说晚安']) {
    assert.match(hint(text), /优先用 send_voice/);
  }
  for (const text of ['别发语音，我好烦', '不能发语音', '可不可以不要发语音', '不许发语音', '我在开会，晚安', '只用文字，今天考砸了',
    '我想听你说话，算了先别回', '怎么发语音', '她说想听你的声音', '用语音读报错代码']) {
    assert.equal(hint(text), '', text);
  }
  assert.equal(hint('发语音', { ttsEnabled: false }), '');
  assert.equal(hint('我没被选上'), '');
  assert.match(hint('刚才没听懂', { lastVoiceAt: now - 2000 }), /中文文字/);
  assert.equal(hint('发语音', { lastVoiceAt: now - 89999 }), '');
  assert.match(hint('发语音', { lastVoiceAt: now - 90000 }), /send_voice/);
  assert.equal(hint('我通过了', { lastVoiceAt: now - 100000 }), '');
  assert.match(hint('我通过了', { lastVoiceAt: now - 720000 }), /祝贺/);
  assert.equal(hint('发语音', { chatKey: 'private:222' }), '');
});

test('群聊语音只提示直接点名或回复自己，混聊、他人引用和跨会话不触发', () => {
  const mine = { text: '想听你的声音', senderId: '111', mentionsSelf: true };
  const hint = (...triggerEntries) => buildVoiceResonanceHint({
    chatKey: 'group:123', ttsEnabled: true, selfId: '999', triggerEntries,
    memory: { getPerson: () => ({ relationship: { warmth: 60 } }) }
  });
  assert.match(hint(mine), /send_voice/);
  assert.match(hint({ ...mine, mentionsSelf: false, reply: { senderId: '999' } }), /send_voice/);
  assert.equal(hint({ ...mine, mentionsSelf: false, text: '我好烦' }), '');
  assert.equal(hint({ ...mine, reply: { senderId: '222' } }), '');
  assert.equal(hint(mine, { ...mine, senderId: '222' }), '');
  assert.equal(hint({ ...mine, chatKey: 'group:222' }), '');
  assert.equal(hint({ ...mine, eventKind: 'game-secret' }), '');
});

test('send_voice：语音与附言回执独立，未知结果不重试或自动结束', async () => {
  loadConfig();
  updateConfig({
    tts: { enabled: true, provider: 'openai', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'test-key', model: 'tts-1', voice: 'alloy' },
    humanize: { actions: { enabled: false } }
  });
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(Buffer.alloc(96000), { status: 200 });
  try {
    for (const mode of ['voice-error', 'text-error', 'empty', 'partial', 'success', 'cancel-after-voice']) {
      const ctrl = new AbortController();
      let voices = 0, texts = 0;
      const ctx = {
        chatKey: 'private:801', kind: 'private', session: { sent: [] }, signal: ctrl.signal,
        sender: {
          voice: async () => {
            voices++;
            if (mode === 'voice-error') throw new Error('delivery unknown');
            if (mode === 'cancel-after-voice') ctrl.abort();
            return { message_id: '71' };
          },
          sendTextBatch: async () => {
            texts++;
            if (mode === 'text-error') throw new Error('timeout');
            return {
              sent: mode === 'empty' ? [] : [{ text: '附言', messageId: '72' }],
              failed: mode === 'partial' ? [{ error: 'failed' }] : []
            };
          }
        }
      };
      const result = await withDecisionTrace(null, async () => {
        traceExpression({ tts: true });
        const response = await buildToolDefs().find((d) => d.name === 'send_voice').execute(ctx, {
          text: '晚安', followText: '附言', done: true
        });
        const record = decisionTrace().waterfall.expression;
        assert.equal(Boolean(record.voiceSent), mode !== 'voice-error');
        assert.equal(Boolean(record.followIncomplete), !['voice-error', 'success'].includes(mode));
        return response;
      });
      assert.equal(voices, 1, mode);
      assert.equal(texts, ['voice-error', 'cancel-after-voice'].includes(mode) ? 0 : 1);
      if (mode === 'voice-error') {
        assert.equal(result.isError, true);
        assert.equal(ctx.session.sent.length, 0);
        continue;
      }
      assert.equal(ctx.session.sent[0].type, 'voice');
      assert.equal(ctx.session.sent.length, ['partial', 'success'].includes(mode) ? 2 : 1);
      assert.equal(Boolean(result.autoFinished), mode === 'success');
      assert.equal(Boolean(result.partialFailure), mode !== 'success');
      const receipt = JSON.parse(result.content);
      assert.equal(receipt.sent, true);
      assert.equal(receipt.followStatus, ({ success: 'sent', partial: 'partial', 'cancel-after-voice': 'cancelled' })[mode] || 'unconfirmed');
    }
  } finally { globalThis.fetch = original; }
});
