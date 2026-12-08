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
    { display: '唔……别闹我呀，再让我赖五分钟床嘛', tts: '<whisper> 唔……别闹我呀，再让我赖五分钟床嘛 </whisper>' },
    { display: '被窝里好暖和……你也早点休息呀', tts: '<whisper> 被窝里好暖和……你也早点休息呀 </whisper>' }
  ],
  cushion_nap: [
    { display: '抱着软垫眯一会儿最舒服了……要坐过来靠着吗', tts: '[sleepy] [sigh] 抱着软垫眯一会儿最舒服了……要坐过来靠着吗' },
    { display: '午后的风好软呀，我都快融化在抱枕里了', tts: '[speaking softly and gently] 午后的风好软呀，我都快融化在抱枕里了' }
  ],
  honey_treat: [
    { display: '刚淋满蜂蜜的热松饼，第一口分你一半', tts: '[chuckle] 刚淋满蜂蜜的热松饼，第一口分你一半' },
    { display: '哼哼，甜度刚刚好，果然还是蜂蜜最棒了', tts: '[happy] 哼哼，甜度刚刚好，果然还是蜂蜜最棒了' }
  ],
  morning_stretch: [
    { display: '早呀，刚热好的温牛奶，喝完浑身都暖洋洋的', tts: '[happy] 早呀，刚热好的温牛奶，喝完浑身都暖洋洋的' },
    { display: '伸个懒腰，今天窗外海风好清透呀', tts: '[chuckle] 伸个懒腰，今天窗外海风好清透呀' }
  ],
  storybook: [
    { display: '翻到绘本最喜欢的那一页了，念给你听好不好', tts: '<whisper> 翻到绘本最喜欢的那一页了，念给你听好不好 </whisper>' },
    { display: '安静看两页故事，时间好像都慢下来了', tts: '[speaking softly and gently] 安静看两页故事，时间好像都慢下来了' }
  ],
  draw: [
    { display: '这两页正好挺有意思的，你也凑过来看看？', tts: '[calm] 这两页正好挺有意思的，你也凑过来看看？' },
    { display: '嘘，别挡着台灯光线啦，我马上看完这段', tts: '[playful] [chuckle] 嘘，别挡着台灯光线啦，我马上看完这段' }
  ],
  window_gaze: [
    { display: '你看窗外那朵云，被海风吹得慢悠悠的', tts: '[speaking softly and gently] 你看窗外那朵云，被海风吹得慢悠悠的' },
    { display: '海面亮晶晶的，待会儿一起去看海吧', tts: '[happy] 海面亮晶晶的，待会儿一起去看海吧' }
  ],
  music_hum: [
    { display: '分你一只耳机，这首曲子前奏超好听', tts: '[chuckle] 分你一只耳机，这首曲子前奏超好听' },
    { display: '跟着旋律晃两下，心情一下子就轻快起来啦', tts: '[happy] 跟着旋律晃两下，心情一下子就轻快起来啦' }
  ],
  anime_game: [
    { display: '这关马上就要打通啦，快替我盯着点右边！', tts: '[excited] 这关马上就要打通啦，快替我盯着点右边！' },
    { display: '嘿嘿，这波操作是不是很帅，快夸我', tts: '[playful] [chuckle] 嘿嘿，这波操作是不是很帅，快夸我' }
  ],
  night_candy: [
    { display: '夜里偷吃一颗草莓味棒棒糖，可不许告状哦', tts: '[playful] [chuckle] 夜里偷吃一颗草莓味棒棒糖，可不许告状哦' },
    { display: '甜甜的味道最适合夜色了，要分你一颗吗', tts: '[shy] 甜甜的味道最适合夜色了，要分你一颗吗' }
  ],
  default: [
    { display: '怎么突然来小屋看我啦，想我了吗？', tts: '[playful] [chuckle] 怎么突然来小屋看我啦，想我了吗？' }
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
  const body = { text: item.tts, format: 'mp3', mp3_bitrate: 128, normalize: true, latency: 'normal' };
  if (voice && voice !== 'default') body.reference_id = voice;

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error('语音合成超时')), 20000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}`, model },
      body: JSON.stringify(body),
      signal: ac.signal
    });
    if (!res.ok) throw new Error(`语音合成服务返回 HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length || buf.length > 2 * 1024 * 1024) throw new Error('语音数据异常');
    const entry = { line: item.display, format: 'mp3', audio: buf.toString('base64') };
    voiceCache.set(cacheKey, entry);
    while (voiceCache.size > VOICE_CACHE_MAX) voiceCache.delete(voiceCache.keys().next().value);
    return { ...entry, cached: false };
  } finally {
    clearTimeout(timer);
  }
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
  return s;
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
