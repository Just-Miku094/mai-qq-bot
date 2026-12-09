import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-tts-fish-'));
process.env.QQ_AGENT_DATA_DIR = dataDir;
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

test('synthesizeFish falls back to s2.1-pro-free on s3-pro-free timeout/upstream error, and still tries s3-pro-free first on the next call', async () => {
  const { synthesizeFish, FISH_DEFAULT_MODEL, FISH_FALLBACK_FREE_MODEL } = await import('../src/llm/tts-fish.js');
  const fakeMp3 = Buffer.from([0xff, 0xfb, 0x90, 0xc4, 0x05, 0x06]);

  // Call 1: s3-pro-free hangs until primaryTimeoutMs aborts -> automatic per-call fallback to s2.1-pro-free
  const call1Models = [];
  const timeoutThenOkFetch = async (_url, init) => {
    call1Models.push(init.headers.model);
    if (init.headers.model === FISH_DEFAULT_MODEL) {
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason || new Error('aborted')), { once: true });
      });
    }
    return new Response(fakeMp3, { status: 200 });
  };
  const r1 = await synthesizeFish({
    cfg: { apiKey: 'sk-test-fish-dummy', model: FISH_DEFAULT_MODEL, primaryTimeoutMs: 40, timeoutMs: 5000 },
    text: 'おはよう',
    fetchFn: timeoutThenOkFetch
  });
  assert.deepEqual(call1Models, [FISH_DEFAULT_MODEL, FISH_FALLBACK_FREE_MODEL]);
  assert.equal(r1.modelUsed, FISH_FALLBACK_FREE_MODEL);
  assert.deepEqual(r1.buffer, fakeMp3);

  // Call 2 immediately after: MUST still try s3-pro-free first (no sticky switch to s2.1-pro-free)
  const call2Models = [];
  const primaryOkFetch = async (_url, init) => {
    call2Models.push(init.headers.model);
    return new Response(fakeMp3, { status: 200 });
  };
  const r2 = await synthesizeFish({
    cfg: { apiKey: 'sk-test-fish-dummy', model: FISH_DEFAULT_MODEL },
    text: 'おはよう',
    fetchFn: primaryOkFetch
  });
  assert.deepEqual(call2Models, [FISH_DEFAULT_MODEL]);
  assert.equal(r2.modelUsed, FISH_DEFAULT_MODEL);

  // Call 3: upstream 503 on s3-pro-free -> falls back to s2.1-pro-free
  const call3Models = [];
  const err503ThenOkFetch = async (_url, init) => {
    call3Models.push(init.headers.model);
    if (init.headers.model === FISH_DEFAULT_MODEL) {
      return new Response('service unavailable', { status: 503 });
    }
    return new Response(fakeMp3, { status: 200 });
  };
  const r3 = await synthesizeFish({
    cfg: { apiKey: 'sk-test-fish-dummy', model: FISH_DEFAULT_MODEL },
    text: 'おはよう',
    fetchFn: err503ThenOkFetch
  });
  assert.deepEqual(call3Models, [FISH_DEFAULT_MODEL, FISH_FALLBACK_FREE_MODEL]);
  assert.equal(r3.modelUsed, FISH_FALLBACK_FREE_MODEL);
});

test('synthesizeFish does NOT fall back to s2.1-pro-free on 401 auth error or external signal abort', async () => {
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
  assert.deepEqual(modelsAborted, [FISH_DEFAULT_MODEL]);
});
