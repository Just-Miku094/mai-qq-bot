import { enoshimaProvider } from './enoshima-weather.mjs';
import { cabinReader } from './atmosphere.mjs';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { LifeStore, subActivities } from './simulation.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(here, 'public');
const data = process.env.LIFE_DATA_DIR || path.join(here, 'data');
const diaryStoragePath = process.env.DIARY_STORAGE_FILE || '/mnt/data/qq-agent/data/plugin-data/diary/storage.json';
const botConfigPath = process.env.QQ_AGENT_CONFIG_FILE || '/mnt/data/qq-agent/data/config.json';

const CABIN_VOICE_LINES = {
  deep_sleep: [
    { display: 'ん……邪魔しないでよ、あと五分だけ寝かせて…（唔…别闹我呀，再让我赖五分钟床嘛）', tts: '<whisper> ん……邪魔しないでよ、あと五分だけ寝かせて… </whisper>' },
    { display: 'お布団あったかい……君も早くおやすみ（被窝里好暖和…你也早点睡呀）', tts: '<whisper> お布団あったかい……君も早くおやすみ </whisper>' }
  ],
  cushion_nap: [
    { display: 'クッション気持ちいい……隣、座る？（抱着软垫好舒服…要坐过来吗？）', tts: '[sleepy] [sigh] クッション気持ちいい……隣、座る？' },
    { display: '午後の風、すごく優しいね（午后的海风好温柔呀）', tts: '[speaking softly and gently] 午後の風、すごく優しいね' }
  ],
  honey_treat: [
    { display: 'はちみつたっぷりのパンケーキ、最初の一口あげる！（淋满蜂蜜的热松饼，第一口分你！）', tts: '[playful] [chuckle] はちみつたっぷりのパンケーキ、最初の一口あげる！' },
    { display: 'んーっ、甘くて最高！やっぱりはちみつが一番だね（唔～甜度满分，果然蜂蜜最棒了）', tts: '[happy] んーっ、甘くて最高！やっぱりはちみつが一番だね' }
  ],
  morning_stretch: [
    { display: 'おはよう！温かいミルク入れたよ、一緒に飲む？（早呀！热好了温牛奶，一起喝吗？）', tts: '[happy] おはよう！温かいミルク入れたよ、一緒に飲む？' },
    { display: 'ふぁ……今日の海風、すごく澄んでて気持ちいいね（伸个懒腰…今天的海风好清透呀）', tts: '[chuckle] ふぁ……今日の海風、すごく澄んでて気持ちいいね' }
  ],
  storybook: [
    { display: '絵本のいちばん好きなページ、読んであげようか？（翻到绘本最喜欢的一页了，念给你听好吗？）', tts: '<whisper> 絵本のいちばん好きなページ、読んであげようか？ </whisper>' },
    { display: '静かに物語を読んでると、時間がゆっくり流れるね（安静看故事的时候，时间都慢下来了呢）', tts: '[speaking softly and gently] 静かに物語を読んでると、時間がゆっくり流れるね' }
  ],
  draw: [
    { display: 'このページすごく面白いよ、こっち来て一緒に見る？（这两页很有意思哦，凑过来一起看？）', tts: '[calm] このページすごく面白いよ、こっち来て一緒に見る？' },
    { display: 'こら、明かりが陰っちゃうよ、もうちょっと待ってて（喂，挡着台灯光啦，再等我一下下）', tts: '[playful] [chuckle] こら、明かりが陰っちゃうよ、もうちょっと待ってて' }
  ],
  window_gaze: [
    { display: '見て、あの雲……海風に吹かれてゆっくり流れてくよ（你看那朵云…被海风吹得慢悠悠的）', tts: '[speaking softly and gently] 見て、あの雲……海風に吹かれてゆっくり流れてくよ' },
    { display: '海がキラキラしてる！あとで一緒に海辺へ行こうよ（海面亮晶晶的！待会儿一起去海边吧）', tts: '[happy] 海がキラキラしてる！あとで一緒に海辺へ行こうよ' }
  ],
  music_hum: [
    { display: 'イヤホン片方あげる。このイントロ、すごく好きなんだ（分你一只耳机，这段前奏我超喜欢）', tts: '[chuckle] イヤホン片方あげる。このイントロ、すごく好きなんだ' },
    { display: 'リズムに乗ってると、気分まで軽くなるね（跟着旋律晃两下，心情都轻快起来了）', tts: '[happy] リズムに乗ってると、気分まで軽くなるね' }
  ],
  anime_game: [
    { display: 'もうすぐクリアできそう！右のほう、ちゃんと見ててね！（马上要通关啦，帮我盯紧右边！）', tts: '[excited] もうすぐクリアできそう！右のほう、ちゃんと見ててね！' },
    { display: 'えへへっ、今のプレイ最高にかっこよかったでしょ？（嘿嘿，刚才那波操作超帅吧？）', tts: '[playful] [chuckle] えへへっ、今のプレイ最高にかっこよかったでしょ？' }
  ],
  night_candy: [
    { display: '夜中に内緒でイチゴ味のキャンディ……誰にも言っちゃダメだよ（半夜偷吃草莓棒棒糖…不许告状哦）', tts: '[playful] [chuckle] 夜中に内緒でイチゴ味のキャンディ……誰にも言っちゃダメだよ' },
    { display: '甘いもの食べてるときがいちばん幸せ……ひとつ欲しい？（吃甜食的时候最幸福了…要分你一颗吗？）', tts: '[shy] 甘いもの食べてるときがいちばん幸せ……ひとつ欲しい？' }
  ],
  default: [
    { display: '急に遊びに来るなんて、ボクに会いたくなったの？（突然跑来小屋看我，是想我了吗？）', tts: '[playful] [chuckle] 急に遊びに来るなんて、ボクに会いたくなったの？' }
  ]
};

const voiceCache = new Map();
const VOICE_CACHE_MAX = 16;
let voiceSeq = 0;
let lastVoiceReqAt = 0;

async function synthesizeCabinVoice(subActivity) {
  const pool = CABIN_VOICE_LINES[subActivity] || CABIN_VOICE_LINES.default;
  const idx = voiceSeq % pool.length;
  voiceSeq += 1;
  const item = pool[idx];
  const cacheKey = `${subActivity}:${idx}`;
  if (voiceCache.has(cacheKey)) {
    const hit = voiceCache.get(cacheKey);
    voiceCache.delete(cacheKey);
    voiceCache.set(cacheKey, hit);
    return { ...hit, cached: true };
  }

  let cfg = null;
  try { cfg = JSON.parse(fs.readFileSync(botConfigPath, 'utf8')); } catch { /* ignore config read failure */ }
  const tts = cfg?.tts || {};
  const apiKey = String(tts.keys?.fish || tts.apiKey || '').trim();
  if (tts.enabled !== true || !apiKey) {
    throw new Error('语音尚未在主控制台启用（请先在 设置 → 语音 启用 Fish Audio）');
  }
  const url = String(tts.baseUrl || 'https://api.fish.audio/v1/tts').trim() || 'https://api.fish.audio/v1/tts';
  const model = String(tts.model || 's3-pro-free').trim() || 's3-pro-free';
  const voice = String(tts.voice || '').trim();
  const body = { text: item.tts, format: 'mp3', mp3_bitrate: 128, normalize: false, latency: 'normal' };
  if (voice && voice !== 'default') body.reference_id = voice;

  const models = model === 's3-pro-free' ? ['s3-pro-free', 's2.1-pro-free'] : [model];
  let lastErr = null;
  for (let i = 0; i < models.length; i += 1) {
    const targetModel = models[i];
    const attemptMs = models.length > 1 ? (i === 0 ? 10000 : 15000) : 20000;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error(`语音合成超时（${targetModel}）`)), attemptMs);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}`, model: targetModel },
        body: JSON.stringify(body),
        signal: ac.signal
      });
      if (!res.ok) {
        const err = new Error(`语音合成服务返回 HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (!buf.length || buf.length > 2 * 1024 * 1024) throw new Error('语音数据异常');
      const entry = { line: item.display, format: 'mp3', audio: buf.toString('base64') };
      voiceCache.set(cacheKey, entry);
      while (voiceCache.size > VOICE_CACHE_MAX) voiceCache.delete(voiceCache.keys().next().value);
      return { ...entry, cached: false };
    } catch (err) {
      lastErr = err;
      if (err?.status === 401 || err?.status === 403) break;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr || new Error('语音合成失败');
}
fs.mkdirSync(data, { recursive: true, mode: 0o700 });

const keyfile = path.join(data, 'access.key');
if (!fs.existsSync(keyfile)) {
  fs.writeFileSync(keyfile, crypto.randomBytes(24).toString('hex'), { mode: 0o600 });
}
const key = fs.readFileSync(keyfile, 'utf8').trim();
const store = new LifeStore(path.join(data, 'state.json'));
const port = Number(process.env.PORT || 8340);

function syncFromDiaryWish(now = Date.now()) {
  try {
    if (!fs.existsSync(diaryStoragePath)) return;
    const st = fs.statSync(diaryStoragePath);
    if (st.size > 512 * 1024) return;
    const raw = JSON.parse(fs.readFileSync(diaryStoragePath, 'utf8'));
    const wish = raw?.dorm_wish;
    if (!wish || typeof wish !== 'object') return;
    const wishAt = Number(wish.at) || 0;
    const act = String(wish.activity || '').trim();
    if (!wishAt || !subActivities[act]) return;
    if (wishAt <= Number(store.state.lastWishAt || 0)) return;
    if (now - wishAt > 30 * 60000) return;
    store.shift(act, String(wish.note || ''), now, wishAt);
  } catch {
    /* fail-soft: never block dorm simulation */
  }
}

const weatherMode = process.env.CABIN_WEATHER_MODE || (process.env.CABIN_WEATHER_FILE ? 'file' : 'enoshima');
const readAtmosphere = cabinReader({
  provider: weatherMode === 'enoshima' ? enoshimaProvider() : null,
  botDir: process.env.CABIN_BOT_DATA_DIR || path.dirname(botConfigPath),
  weatherFile: weatherMode === 'off' ? null : process.env.CABIN_WEATHER_FILE || path.join(data, 'weather.json')
});

function snapshot() {
  const now = Date.now();
  syncFromDiaryWish(now);
  const s = store.refresh(now);
  const mins = Math.max(1, Math.ceil(s.remainingMs / 60000));
  const context = {
    enabled: !s.paused,
    updatedAt: s.updatedAt,
    activity: s.activity,
    subActivity: s.subActivity,
    activityLabel: s.activityLabel,
    moodTag: s.moodTag,
    energy: Math.round(s.energy),
    mood: Math.round(s.mood),
    remainingMin: mins,
    text: `虚拟小窝参考：${s.activityLabel}（心境：${s.moodTag}，精力${Math.round(s.energy)}/100，心情${Math.round(s.mood)}/100）。这是后台小窝模拟，不是真实线下经历；仅当对方明确问你在干嘛时用平实日常口吻顺口一提，严禁照抄原词，对方未问时绝不主动播报房间动作。`
  };
  const p = path.join(data, 'context.json');
  const nextBody = JSON.stringify(context);
  if (nextBody !== lastContextBody) {
    fs.writeFileSync(`${p}.tmp`, nextBody, { mode: 0o600 });
    fs.renameSync(`${p}.tmp`, p);
    lastContextBody = nextBody;
  }
  return { ...s, atmosphere: readAtmosphere(now, s.activity === 'sleep') };
}

let lastContextBody = '';
snapshot();
const interval = setInterval(() => {
  try { snapshot(); } catch (e) { console.error('[life-sim] snapshot error:', e?.message || e); }
}, 20000);
interval.unref();

function authorized(req, url) {
  const cookie = (req.headers.cookie || '')
    .split(';')
    .map((x) => x.trim())
    .find((x) => x.startsWith('life_access='))
    ?.slice(12);
  const token = url.searchParams.get('key') || cookie || '';
  return token.length === key.length && crypto.timingSafeEqual(Buffer.from(token), Buffer.from(key));
}

const MIME_BY_EXT = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.gltf': 'model/gltf+json',
  '.glb': 'model/gltf-binary',
  '.bin': 'application/octet-stream',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.txt': 'text/plain; charset=utf-8'
};

const ROUTE_MAP = {
  '/': 'index.html',
  '/index.html': 'index.html',
  '/styles.css': 'styles.css',
  '/app.js': 'app.js',
  '/room.webp': 'room.webp',
  '/sleep.png': 'sleep.png',
  '/desk.png': 'desk.png',
  '/rest.png': 'rest.png',
  '/3d': 'room3d.html',
  '/room3d.css': 'room3d.css',
  '/room3d.js': 'room3d.js',
  '/weather-label.js': 'weather-label.js',
  '/three.module.js': 'three.module.js',
  '/navigation.js': 'navigation.js',
  '/voice-widget.js': 'voice-widget.js',
  '/LICENSE-three.txt': 'LICENSE-three.txt',
  '/house': 'feiyu.html',
  '/feiyu/client.js': 'feiyu/client.js',
  '/feiyu/world.js': 'feiyu/world.js',
  '/feiyu/house-nav.js': 'feiyu/house-nav.js',
  '/feiyu/vendor/three.module.js': 'feiyu/vendor/three.module.js',
  '/feiyu/LICENSE-template.txt': 'feiyu/LICENSE-template.txt',
  '/feiyu/LICENSE-three.txt': 'feiyu/LICENSE-three.txt'
};

function resolvePublicAsset(pathname) {
  if (ROUTE_MAP[pathname]) {
    return path.join(publicDir, ROUTE_MAP[pathname]);
  }
  if (pathname.startsWith('/models/') || pathname.startsWith('/addons/')) {
    const decoded = decodeURIComponent(pathname);
    const candidate = path.resolve(publicDir, '.' + decoded);
    if (candidate.startsWith(publicDir + path.sep) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (!authorized(req, url)) {
      res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('请从带访问密钥的宿舍入口打开。');
    }
    const baseHeaders = {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data: blob:; connect-src 'self' data: blob:; frame-ancestors 'self'"
    };
    if (url.searchParams.has('key')) {
      baseHeaders['Set-Cookie'] = `life_access=${key}; HttpOnly; SameSite=Strict; Path=/`;
    }
    if (url.pathname === '/api/state' && req.method === 'GET') {
      res.writeHead(200, { ...baseHeaders, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(snapshot()));
    }
    if (url.pathname === '/api/pause' && req.method === 'POST') {
      const origin = req.headers.origin;
      if (origin && origin !== `http://${req.headers.host}`) throw new Error('Invalid origin');
      let text = '';
      for await (const chunk of req) {
        text += chunk;
        if (text.length > 256) throw new Error('Request too large');
      }
      const b = JSON.parse(text);
      if (typeof b.paused !== 'boolean') throw new Error('paused must be boolean');
      store.pause(b.paused);
      const s = snapshot();
      res.writeHead(200, { ...baseHeaders, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(s));
    }
    if (url.pathname === '/api/voice' && req.method === 'POST') {
      const origin = req.headers.origin;
      if (origin && origin !== `http://${req.headers.host}`) throw new Error('Invalid origin');
      const nowMs = Date.now();
      if (nowMs - lastVoiceReqAt < 3000) {
        res.writeHead(429, { ...baseHeaders, 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: '慢一点戳我呀，刚说完上一句呢' }));
      }
      lastVoiceReqAt = nowMs;
      const s = snapshot();
      const result = await synthesizeCabinVoice(s.subActivity);
      res.writeHead(200, { ...baseHeaders, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, subActivity: s.subActivity, activityLabel: s.activityLabel, ...result }));
    }
    if (url.pathname === '/api/shift' && req.method === 'POST') {
      const origin = req.headers.origin;
      if (origin && origin !== `http://${req.headers.host}`) throw new Error('Invalid origin');
      let text = '';
      for await (const chunk of req) {
        text += chunk;
        if (text.length > 512) throw new Error('Request too large');
      }
      const b = JSON.parse(text);
      const sub = String(b.subActivity || '').trim();
      if (!subActivities[sub]) throw new Error('Invalid subActivity');
      store.shift(sub, String(b.note || '').slice(0, 36));
      const s = snapshot();
      res.writeHead(200, { ...baseHeaders, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(s));
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(404, baseHeaders);
      return res.end();
    }
    const targetFile = resolvePublicAsset(url.pathname);
    if (!targetFile) {
      res.writeHead(404, baseHeaders);
      return res.end();
    }
    const ext = path.extname(targetFile).toLowerCase();
    const mime = MIME_BY_EXT[ext] || 'application/octet-stream';
    const cacheHeader = (url.pathname.startsWith('/models/') || ext === '.png' || ext === '.webp' || url.pathname === '/three.module.js')
      ? 'private, max-age=3600'
      : 'no-store';
    res.writeHead(200, { ...baseHeaders, 'Cache-Control': cacheHeader, 'Content-Type': mime });
    if (req.method === 'HEAD') return res.end();
    const stream = fs.createReadStream(targetFile);
    stream.on('error', () => { if (!res.headersSent) res.writeHead(500); res.end(); });
    return stream.pipe(res);
  } catch (e) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: e.message }));
  }
});

server.listen(port, '127.0.0.1', () => console.log(`Dorm service v3 (GLTF 3D) listening on loopback:${port}`));
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    clearInterval(interval);
    snapshot();
    server.close(() => process.exit(0));
  });
}
