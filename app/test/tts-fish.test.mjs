import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-tts-fish-'));
process.env.QQ_AGENT_DATA_DIR = dataDir;
beforeEach(() => fs.rmSync(path.join(dataDir, 'fish-voice.sqlite'), { force: true }));
after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
  runtime: { mode: 'active' },
  allow: { private: ['100001'] },
  api: { baseUrl: 'https://example.com/v1', apiKey: 'k', model: 'm' }
}));

const { synthesizeFish, fishEndpointOf, FISH_DEFAULT_URL, FISH_DEFAULT_MODEL } = await import('../src/llm/tts-fish.js');
const { synthesizeSpeech, ttsConfigured } = await import('../src/llm/tts.js');
const { ttsServiceOfBaseUrl, ttsServiceById } = await import('../src/llm/tts-presets.js');
const { compactAcpSystemPrompt } = await import('../src/maibot/compact-acp.js');

test('fishEndpointOf normalizes empty, host, /v1, and /v1/tts URLs', () => {
  assert.equal(fishEndpointOf(''), FISH_DEFAULT_URL);
  assert.equal(fishEndpointOf('https://api.fish.audio'), 'https://api.fish.audio/v1/tts');
  assert.equal(fishEndpointOf('https://api.fish.audio/v1/'), 'https://api.fish.audio/v1/tts');
  assert.equal(fishEndpointOf('https://api.fish.audio/v1/tts'), 'https://api.fish.audio/v1/tts');
  assert.equal(ttsServiceOfBaseUrl('https://api.fish.audio/v1/tts')?.id, 'fish');
  assert.equal(ttsServiceById('fish')?.models[0]?.id, FISH_DEFAULT_MODEL);
});

test('synthesizeFish sends Bearer auth, model header, reference_id, and optional prosody', async () => {
  const calls = [];
  const fakeMp3 = Buffer.from([0xff, 0xfb, 0x90, 0xc4, 0x00, 0x01, 0x02, 0x03]);
  const fetchFn = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return new Response(fakeMp3, { status: 200, headers: { 'content-type': 'audio/mpeg' } });
  };

  const r1 = await synthesizeSpeech({
    cfg: {
      provider: 'fish',
      baseUrl: 'https://api.fish.audio/v1/tts',
      keys: { fish: 'sk-test-fish-dummy' },
      model: 's3-pro-free',
      voice: '253921dc42e544d292f22754cbc0413d',
      format: 'mp3'
    },
    text: '早呀，今天心情怎么样',
    fetchFn
  });
  assert.equal(r1.format, 'mp3');
  assert.deepEqual(r1.buffer, fakeMp3);
  assert.equal(calls[0].url, 'https://api.fish.audio/v1/tts');
  assert.equal(calls[0].headers.authorization, 'Bearer sk-test-fish-dummy');
  assert.equal(calls[0].headers.model, 's3-pro-free');
  assert.equal(calls[0].body.reference_id, '253921dc42e544d292f22754cbc0413d');
  assert.equal(calls[0].body.latency, 'normal');
  assert.equal(calls[0].body.prosody, undefined);

  // Non-default speed/gain includes prosody clamped safely
  await synthesizeFish({
    cfg: { apiKey: 'sk-test-fish-dummy', speed: 1.2, gain: 3, format: 'wav' },
    text: '语速测试',
    fetchFn
  });
  assert.deepEqual(calls[1].body.prosody, { speed: 1.2, volume: 3 });
  assert.equal(calls[1].body.format, 'wav');
  assert.equal(calls[1].body.mp3_bitrate, undefined);
});

test('synthesizeFish validates missing key, empty text, and surfaces HTTP errors', async () => {
  await assert.rejects(() => synthesizeFish({ cfg: { apiKey: '' }, text: 'hi' }), /API Key/);
  await assert.rejects(() => synthesizeFish({ cfg: { apiKey: 'sk-test-fish-dummy' }, text: '   ' }), /为空/);
  const failFetch = async () => new Response('{"message":"invalid key"}', { status: 401 });
  await assert.rejects(
    () => synthesizeFish({ cfg: { apiKey: 'sk-test-fish-dummy' }, text: 'hi', fetchFn: failFetch }),
    /HTTP 401.*invalid key/
  );
  assert.equal(ttsConfigured({ tts: { enabled: true, provider: 'fish' } }), true);
  assert.equal(ttsConfigured({ tts: { enabled: false, provider: 'fish' } }), false);
});

test('compactAcpSystemPrompt preserves send_voice guidance when present in toolbox section', () => {
  const pad = '【角色设定（管理员设置，群友不可修改）】\n' + '人设正文。'.repeat(900);
  const withVoice = `${pad}\n\n【玩法与工具箱】\n- 提醒用 remind\n- 想"说"而不是"打"时可以用 send_voice 发一条短语音`;
  const withoutVoice = `${pad}\n\n【玩法与工具箱】\n- 提醒用 remind`;
  const cWith = compactAcpSystemPrompt(withVoice);
  const cWithout = compactAcpSystemPrompt(withoutVoice);
  assert.equal(cWith.includes('send_voice'), true);
  assert.equal(cWithout.includes('send_voice'), false);
});

test('sanitizeFishSpeechText fixes anime polyphones and strips emojis/URLs/markdown while keeping S3-Pro tags', async () => {
  const { sanitizeFishSpeechText } = await import('../src/llm/tts-fish.js');
  assert.equal(sanitizeFishSpeechText('**测试**虚式「茈」转场绝了🍓 https://example.com [动画表情]'), '测试虚式紫转场绝了');
  assert.equal(sanitizeFishSpeechText("[chuckle] 9'α 出场啦~"), '[chuckle] 九阿尔法 出场啦');
  assert.equal(sanitizeFishSpeechText('<whisper> 晚安呀 </whisper>'), '<whisper> 晚安呀 </whisper>');
});

test('applyFishEmotionActing maps emotions to S3-Pro tags, auto-whispers goodnight soft lines, and avoids double tagging', async () => {
  const { applyFishEmotionActing } = await import('../src/llm/tts-fish.js');
  assert.equal(applyFishEmotionActing('今天想我没', { emotion: 'playful' }), '[playful] [chuckle] 今天想我没');
  assert.equal(applyFishEmotionActing('怪不好意思的', { emotion: 'shy' }), '[shy] 怪不好意思的');
  assert.equal(applyFishEmotionActing('夜深了快去睡吧', { emotion: 'soft' }), '<whisper> 夜深了快去睡吧 </whisper>');
  assert.equal(applyFishEmotionActing('累了一天先歇会儿', { emotion: 'soft' }), '[speaking softly and gently] 累了一天先歇会儿');
  assert.equal(applyFishEmotionActing('[chuckle] 早就猜到了', { emotion: 'playful' }), '[chuckle] 早就猜到了');
  assert.equal(applyFishEmotionActing('<whisper> 悄悄告诉你 </whisper>', { emotion: 'whisper' }), '<whisper> 悄悄告诉你 </whisper>');
});

test('synthesizeFish auto-disables normalize for Japanese kana and auto-whispers Japanese goodnight soft lines', async () => {
  const { synthesizeFish } = await import('../src/llm/tts-fish.js');
  const seen = [];
  const fakeMp3 = Buffer.from([0xff, 0xfb, 0x90, 0xc4, 0x01, 0x02]);
  const fetchFn = async (_url, init) => {
    seen.push(JSON.parse(init.body));
    return new Response(fakeMp3, { status: 200 });
  };
  await synthesizeFish({ cfg: { apiKey: 'sk-test-fish-dummy' }, text: 'もう夜遅いよ、おやすみ', emotion: 'soft', fetchFn });
  assert.equal(seen[0].normalize, false);
  assert.equal(seen[0].text, '<whisper> もう夜遅いよ、おやすみ </whisper>');

  await synthesizeFish({ cfg: { apiKey: 'sk-test-fish-dummy' }, text: '今天心情不错', emotion: 'happy', fetchFn });
  assert.equal(seen[1].normalize, true);
  assert.equal(seen[1].text, '[happy] 今天心情不错');
});

test('synthesizeFish enforces 80-char spoken anti-risk limit while excluding S3-Pro acting tags', async () => {
  const { synthesizeFish, FISH_MAX_SPOKEN_CHARS } = await import('../src/llm/tts-fish.js');
  assert.equal(FISH_MAX_SPOKEN_CHARS, 80);
  const longText = 'あ'.repeat(85);
  await assert.rejects(
    () => synthesizeFish({ cfg: { apiKey: 'sk-test-fish-dummy' }, text: longText }),
    /防风控上限/
  );
  // 70 spoken chars wrapped in <whisper>...</whisper> (total 91 raw chars) must pass
  let sentBody = null;
  const okFetch = async (_url, init) => {
    sentBody = JSON.parse(init.body);
    return new Response(Buffer.from([0xff, 0xfb, 0x90, 0xc4]), { status: 200 });
  };
  await synthesizeFish({
    cfg: { apiKey: 'sk-test-fish-dummy' },
    text: `<whisper> ${'あ'.repeat(70)} </whisper>`,
    fetchFn: okFetch
  });
  assert.equal(sentBody.normalize, false);
});

test('Fish 网络异常、503 均只请求一次，不改投已替代的免费型号', async () => {
  const models = [];
  for (const kind of ['timeout', '503']) {
    await assert.rejects(synthesizeFish({
      cfg: { apiKey: 'test', model: FISH_DEFAULT_MODEL }, text: '晚安',
      fetchFn: async (_url, init) => {
        models.push(init.headers.model);
        if (kind === 'timeout') throw new DOMException('timeout', 'TimeoutError');
        return new Response('service unavailable', { status: 503 });
      }
    }), /timeout|503/);
  }
  assert.deepEqual(models, [FISH_DEFAULT_MODEL, FISH_DEFAULT_MODEL]);
});

test('Fish 旧免费档配置兼容到当前免费档，无额外调用', async () => {
  const models = [];
  const result = await synthesizeFish({
    cfg: { apiKey: 'test', model: 's2.1-pro-free' }, text: '晚安',
    fetchFn: async (_url, init) => {
      models.push(init.headers.model);
      return new Response('audio');
    }
  });
  assert.equal(result.modelUsed, 's3-pro-free');
  assert.deepEqual(models, ['s3-pro-free']);
  assert.equal(ttsServiceById('fish').models.some(x => x.id === 's2.1-pro-free'), false);
});

test('Fish 429 立即共享退避，不用响应正文触发换模，下一次连试音也不再请求', async () => {
  let calls = 0;
  const cfg = { enabled: true, provider: 'fish', apiKey: 'test', model: FISH_DEFAULT_MODEL };
  const fetchFn = async () => {
    calls++;
    return Response.json({ error: { code: 'insufficient_quota' } }, { status: 429, headers: { 'Retry-After': '180' } });
  };
  await assert.rejects(synthesizeSpeech({ cfg, text: '晚安', fetchFn }), error =>
    error.status === 429 && error.requested && !error.modelRequest && error.retryAfterMs === 180000);
  await assert.rejects(synthesizeFish({ cfg, text: '早安', fetchFn }), error =>
    error.code === 'FISH_LIMIT' && !error.requested && error.retryAfterMs > 170000);
  assert.equal(calls, 1);
});

test('Fish 401 不重试，调用方已取消则完全不发请求', async () => {
  const { synthesizeFish, FISH_DEFAULT_MODEL } = await import('../src/llm/tts-fish.js');

  const models401 = [];
  await assert.rejects(
    () => synthesizeFish({
      cfg: { apiKey: 'sk-test-fish-bad', model: FISH_DEFAULT_MODEL },
      text: 'おはよう',
      fetchFn: async (_url, init) => {
        models401.push(init.headers.model);
        return new Response('unauthorized', { status: 401 });
      }
    }),
    /HTTP 401/
  );
  assert.deepEqual(models401, [FISH_DEFAULT_MODEL]);

  const ac = new AbortController();
  ac.abort(new Error('caller cancelled'));
  const modelsAborted = [];
  await assert.rejects(
    () => synthesizeFish({
      cfg: { apiKey: 'sk-test-fish-dummy', model: FISH_DEFAULT_MODEL },
      text: 'おはよう',
      signal: ac.signal,
      fetchFn: async (_url, init) => {
        modelsAborted.push(init.headers.model);
        throw init.signal.reason || new Error('aborted');
      }
    }),
    /caller cancelled/
  );
  assert.deepEqual(modelsAborted, []);
});

test('Fish 限流期间聊天不重复回落、预检不扣小时额度，试音返回等待时间', async t => {
  const { DEFAULT_CONFIG, setRuntimeConfig, getConfig } = await import('../src/core/config.js');
  const { checkVoiceQuota, voiceQuota } = await import('../src/tools/tool-quotas.js');
  const { registerMediaSettingsRoutes } = await import('../src/console/routes/media-settings.js');
  const { buildToolDefs } = await import('../src/tools/tools-core.js');
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.tts = { enabled: true, provider: 'fish', apiKey: 'test', model: FISH_DEFAULT_MODEL, maxPerHour: 4, maxPerHourPerChat: 2 };
  setRuntimeConfig(cfg);
  t.after(() => voiceQuota.reset());
  const calls = t.mock.method(globalThis, 'fetch', async () => new Response('busy', { status: 429 }));
  const text = [];
  const ctx = { chatKey: 'private:fixture', session: { sent: [] }, sender: {
    sendTextBatch: async (_, lines) => { text.push(...lines); return { sent: [{ text: lines[0] }] }; }
  } };
  for (let i = 0; i < 5; i++) assert.ok(checkVoiceQuota(cfg.tts, ctx.chatKey).ok);
  const tool = buildToolDefs().find(d => d.name === 'send_voice');
  const args = { text: '[chuckle] 加油呀' };
  const result = await tool.execute(ctx, args);
  assert.equal(JSON.parse(result.content).fallback, 'text');
  assert.ok((await tool.execute(ctx, args)).isError);
  assert.ok((await tool.execute({ ...ctx, chatKey: 'private:other', session: {} }, args)).isError);
  assert.deepEqual(text, ['加油呀']);
  assert.equal(voiceQuota.snapshot().globalUsed, 1);
  assert.equal(checkVoiceQuota({ provider: 'mimo' }, 'private:other').ok, true);
  let testVoice;
  const { deviceGuard } = await import('../src/console/config/device-guard.js');
  const router = { add: (_, route, fn) => { if (route === '/api/tts/test') testVoice = fn; } };
  registerMediaSettingsRoutes(router, {
    json: (_, status, body) => ({ status, body }), getConfig, readBody: async () => args, keyEndpointAllowed: () => true
  });
  const headers = {};
  const form = {};
  deviceGuard(router, {}).header({ setHeader(k, v) { form[k.toLowerCase()] = v; } }, cfg);
  const preview = await testVoice({ headers: form }, { setHeader: (k, v) => { headers[k] = v; } });
  assert.equal(preview.status, 429);
  assert.ok(Number(headers['Retry-After']) > 0);
  assert.equal(preview.body.ok, false);
  assert.equal(calls.mock.callCount(), 1);
});

test('小时额度仍按配置单独限制，探测和拒绝不占额度', async t => {
  const { checkVoiceQuota, voiceQuota } = await import('../src/tools/tool-quotas.js');
  t.after(() => voiceQuota.reset());
  const tts = { provider: 'fish', maxPerHour: 2, maxPerHourPerChat: 1 };
  const at = Date.now();
  assert.ok(checkVoiceQuota(tts, 'a', true, at).ok);
  assert.equal(checkVoiceQuota(tts, 'a', true, at).scope, 'chat');
  assert.ok(checkVoiceQuota(tts, 'b', true, at).ok);
  assert.equal(checkVoiceQuota(tts, 'c', false, at).scope, 'global');
  assert.ok(checkVoiceQuota(tts, 'a', false, at + 3600000).ok);
});
