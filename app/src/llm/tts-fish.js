// Fish Audio REST v1 语音合成适配器（POST https://api.fish.audio/v1/tts）。
// 默认走官方免费开发者档 s3-pro-free（$0，无需绑卡，latency 固定 normal）；
// 内置 S3-Pro 情绪声线导演（[chuckle]、<whisper>...</whisper>、[shy] 等）与多音字/口语清洗器。
import { modelHttpError } from './model-http-error.js';
import { watchTimeWindow } from '../core/time-gate.js';
import { readBytesBounded, readTextBounded } from '../core/http-body.js';

export const FISH_DEFAULT_URL = 'https://api.fish.audio/v1/tts';
export const FISH_DEFAULT_MODEL = 's3-pro-free';
export const FISH_FALLBACK_FREE_MODEL = 's2.1-pro-free';
export const FISH_MAX_SPOKEN_CHARS = 80;
const MAX_TEXT_CHARS = 400;
const ALLOWED_FORMATS = new Set(['mp3', 'wav', 'opus', 'pcm']);

const EXPLICIT_TAG_RE = /<\/?whisper>|\[(?:chuckle|sigh|giggles|laughs|whisper|whispering|shy|happy|sad|angry|excited|sleepy|soft|calm|playful|pouting|speaking|singing|melodic|warmly)[^\]]*\]/i;
const HAS_KANA_RE = /[\u3040-\u30ff]/;
const WHISPER_HINT_RE = /晚安|夜深|快去睡|好梦|嘘|悄悄|小声|睡吧|おやすみ|夜遅い|内緒|ひそひそ|眠い/;
const HUMMING_LEAD_RE = /^(?:[♪♫♬\s]*)(?:んー|ふふ|らら|フフ|ララ|嗯[～~—…]|啦啦|哼)/;

/** 轻哼/唱歌模式自动补气口起调，防止 S3-Pro 把紧凑歌词念成快嘴说唱，同时严守 80 字防风控上限。 */
export function paceMelodicHumming(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return '';
  if (HUMMING_LEAD_RE.test(text)) return text;
  const prefix = HAS_KANA_RE.test(text) ? 'んー、ふふーん…… ' : '嗯～啦啦啦…… ';
  const spokenAfter = stripFishActingTags(`${prefix}${text}`);
  if (spokenAfter.length > FISH_MAX_SPOKEN_CHARS) return text;
  return `${prefix}${text}`;
}

/** 按实际合成音频字节数估算语音时长（秒），避免把英文表演标签长度误算进秒数。 */
export function estimateVoiceDurationSeconds(buffer, spokenText = '') {
  if (Buffer.isBuffer(buffer) && buffer.length >= 2000) {
    return Math.max(1, Math.round(buffer.length / 16000));
  }
  return Math.max(1, Math.round(String(spokenText || '').trim().length / 5));
}

const EMOTION_ALIASES = Object.freeze({
  平静: 'neutral', 自然: 'neutral', 一般: 'neutral',
  俏皮: 'playful', 调皮: 'playful', 逗: 'playful',
  耳语: 'whisper', 悄悄话: 'whisper', 悄悄: 'whisper',
  温柔: 'soft', 轻声: 'soft', 哄人: 'soft',
  鼓励: 'encouraging', 打气: 'encouraging', 安慰: 'encouraging',
  调侃: 'teasing', 打趣: 'teasing', 嘲讽: 'teasing', 坏笑: 'teasing',
  哼唱: 'humming', 轻唱: 'humming', 唱歌: 'humming', 小调: 'humming',
  害羞: 'shy', 害羞的: 'shy', 脸红: 'shy',
  开心: 'happy', 高兴: 'happy', 愉快: 'happy', 得意: 'happy',
  兴奋: 'excited', 激动: 'excited', 雀跃: 'excited',
  累: 'tired', 疲惫: 'tired', 犯困: 'tired', 困: 'tired',
  难过: 'sad', 低落: 'sad', 委屈: 'sad', 伤心: 'sad',
  生气: 'angry', 傲娇: 'angry', 轻哼: 'angry', 吃醋: 'angry',
  认真: 'serious', 严肃: 'serious'
});

const EMOTION_ACTORS = Object.freeze({
  whisper: (t) => `<whisper> ${t} </whisper>`,
  playful: (t) => `[playful] [chuckle] ${t}`,
  encouraging: (t) => `[speaking warmly and gently] [chuckle] ${t}`,
  teasing: (t) => `[playful] [chuckle] ${t}`,
  humming: (t) => `[soft, gentle melodic humming] ${paceMelodicHumming(t)}`,
  soft: (t) => `[speaking softly and gently] ${t}`,
  shy: (t) => `[shy] ${t}`,
  happy: (t) => `[happy] ${t}`,
  excited: (t) => `[excited] ${t}`,
  tired: (t) => `[sleepy] [sigh] ${t}`,
  sad: (t) => `[sad, soft voice] ${t}`,
  angry: (t) => `[pouting] ${t}`,
  serious: (t) => `[calm] ${t}`
});

/** 剥离 S3-Pro 表演标签（用于计算纯口语字数或回落文字时防标签泄露）。 */
export function stripFishActingTags(text) {
  return String(text || '')
    .replace(/<\/?whisper>|\[[a-zA-Z\s,]+\]/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

/** 清洗口语文本：去 URL/Markdown/裸 Emoji，修正生僻多音字，保留 S3-Pro 演技标签。 */
export function sanitizeFishSpeechText(rawText) {
  let text = String(rawText || '').trim();
  if (!text) return '';
  text = text
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/\[(?:图片|动画表情|语音|视频|文件)[^\]]*\]/g, '')
    .replace(/\*\*|__|`/g, '')
    .replace(/[\p{Extended_Pictographic}\uFE0F]/gu, '')
    .replace(/虚式\s*[「『"“]?\s*茈\s*[」』"”]?/g, '虚式紫')
    .replace(/[「『]茈[」』]/g, '「紫」')
    .replace(/9'\s*α/gi, '九阿尔法')
    .replace(/[~～]+/g, '，')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/^，+|，+$/g, '')
    .trim();
  return text.slice(0, MAX_TEXT_CHARS);
}

export function normalizeFishEmotion(emotion) {
  const raw = String(emotion || '').trim();
  if (!raw) return '';
  const mapped = EMOTION_ALIASES[raw] || raw.toLowerCase();
  if (mapped === 'neutral') return 'neutral';
  return Object.hasOwn(EMOTION_ACTORS, mapped) ? mapped : '';
}

/** 按情绪映射 S3-Pro 原生表演标签；若文本内已自带表演标签则原样透传，避免重复包裹。 */
export function applyFishEmotionActing(cleanText, { emotion = '', director = '' } = {}) {
  const text = String(cleanText || '').trim();
  if (!text) return '';
  if (EXPLICIT_TAG_RE.test(text)) return text;

  let key = normalizeFishEmotion(emotion);
  if (key === 'soft' && WHISPER_HINT_RE.test(text)) key = 'whisper';
  if (key && key !== 'neutral' && EMOTION_ACTORS[key]) {
    return EMOTION_ACTORS[key](text);
  }
  const dir = String(director || '').replace(/[\[\]<>]/g, '').trim().slice(0, 40);
  if (dir) return `[${dir}] ${text}`;
  return text;
}

/** 允许填域名、/v1 或完整的 /v1/tts，统一归一化到 /v1/tts 端点。 */
export function fishEndpointOf(baseUrl) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!base) return FISH_DEFAULT_URL;
  if (/\/tts$/i.test(base)) return base;
  if (/\/v1$/i.test(base)) return `${base}/tts`;
  return `${base}/v1/tts`;
}

/**
 * Fish Audio 语音合成。返回 { buffer, format }。
 * cfg: { baseUrl, apiKey, model, voice, format, director, speed, gain, timeoutMs }
 */
export async function synthesizeFish({
  cfg,
  text,
  emotion = '',
  signal = null,
  fetchFn = fetch
} = {}) {
  const url = fishEndpointOf(cfg?.baseUrl);
  const key = String(cfg?.apiKey || '').trim();
  const model = String(cfg?.model || FISH_DEFAULT_MODEL).trim() || FISH_DEFAULT_MODEL;
  const voice = String(cfg?.voice || '').trim();
  const rawFmt = String(cfg?.format || 'mp3').trim().toLowerCase();
  const format = ALLOWED_FORMATS.has(rawFmt) ? rawFmt : 'mp3';
  const cleanText = sanitizeFishSpeechText(text);

  if (!key) throw new Error('Fish Audio 语音合成需要 API Key（fish.audio 控制台 → API Keys）');
  const spokenText = stripFishActingTags(cleanText);
  if (!spokenText) throw new Error('要合成的文本为空');
  if (spokenText.length > FISH_MAX_SPOKEN_CHARS) {
    throw new Error(`单条语音超过防风控上限（${spokenText.length} > ${FISH_MAX_SPOKEN_CHARS} 字），请浓缩为 1~2 句短语或改用文字`);
  }

  const actedText = applyFishEmotionActing(cleanText, { emotion, director: cfg?.director });
  const payload = {
    text: actedText,
    format,
    normalize: !HAS_KANA_RE.test(actedText),
    latency: 'normal'
  };
  if (format === 'mp3') payload.mp3_bitrate = 128;
  if (voice && voice !== 'default') payload.reference_id = voice;

  const speed = Number(cfg?.speed);
  const gain = Number(cfg?.gain);
  const hasSpeed = Number.isFinite(speed) && speed !== 1;
  const hasGain = Number.isFinite(gain) && gain !== 0;
  if (hasSpeed || hasGain) {
    payload.prosody = {
      speed: hasSpeed ? Math.min(2, Math.max(0.5, speed)) : 1,
      volume: hasGain ? Math.min(10, Math.max(-10, gain)) : 0
    };
  }

  const totalTimeoutMs = Math.max(5000, Number(cfg?.timeoutMs) || 30000);
  const candidates = (model === FISH_DEFAULT_MODEL && cfg?.disableFreeFallback !== true)
    ? [FISH_DEFAULT_MODEL, FISH_FALLBACK_FREE_MODEL]
    : [model];

  if (candidates.length === 1) {
    return requestFishOnce({
      url,
      key,
      targetModel: candidates[0],
      payload,
      format,
      timeoutMs: totalTimeoutMs,
      signal,
      onTimeGuardAbort: () => {},
      fetchFn
    });
  }

  const rawPrimaryMs = Number(cfg?.primaryTimeoutMs);
  const primaryTimeoutMs = Number.isFinite(rawPrimaryMs) && rawPrimaryMs >= 20
    ? rawPrimaryMs
    : Math.min(12000, Math.max(4000, Math.floor(totalTimeoutMs * 0.45)));
  let timeGuardAborted = false;
  const startedAt = Date.now();

  try {
    return await requestFishOnce({
      url,
      key,
      targetModel: candidates[0],
      payload,
      format,
      timeoutMs: primaryTimeoutMs,
      signal,
      onTimeGuardAbort: () => { timeGuardAborted = true; },
      fetchFn
    });
  } catch (primaryErr) {
    if (
      signal?.aborted
      || timeGuardAborted
      || primaryErr?.status === 401
      || primaryErr?.status === 403
      || primaryErr?.code === 'BODY_TOO_LARGE'
    ) {
      throw primaryErr;
    }
    const fallbackTimeoutMs = Math.max(5000, totalTimeoutMs - (Date.now() - startedAt));
    return requestFishOnce({
      url,
      key,
      targetModel: candidates[1],
      payload,
      format,
      timeoutMs: fallbackTimeoutMs,
      signal,
      onTimeGuardAbort: () => { timeGuardAborted = true; },
      fetchFn
    });
  }
}

async function requestFishOnce({
  url,
  key,
  targetModel,
  payload,
  format,
  timeoutMs,
  signal,
  onTimeGuardAbort,
  fetchFn
}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Fish Audio 语音合成超时（${targetModel}）`)), timeoutMs);
  const onAbort = () => controller.abort(signal?.reason ?? new Error('Run cancelled'));
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason ?? new Error('aborted'));
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const releaseTimeGuard = watchTimeWindow((error) => {
    onTimeGuardAbort();
    controller.abort(error);
  });

  try {
    const res = await fetchFn(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${key}`,
        model: targetModel
      },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    if (!res.ok) {
      let detail = '';
      let errorBody = '';
      try {
        errorBody = await readTextBounded(res, 4096);
        detail = String(errorBody).slice(0, 200);
      } catch { /* 忽略错误体读取异常 */ }
      throw modelHttpError(
        `Fish Audio 语音合成失败 HTTP ${res.status}${detail ? `：${detail}` : ''}`,
        res.status,
        errorBody
      );
    }
    let buffer;
    try {
      buffer = await readBytesBounded(res, 4 * 1024 * 1024);
    } catch (error) {
      if (error?.code === 'BODY_TOO_LARGE') throw new Error('Fish Audio 语音合成结果过大（>4MB）');
      throw error;
    }
    if (!buffer.length) throw new Error('Fish Audio 语音合成返回了空音频');
    return { buffer, format, modelUsed: targetModel };
  } finally {
    clearTimeout(timer);
    releaseTimeGuard();
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}
