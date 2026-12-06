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
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' data: blob:; frame-ancestors 'self'"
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
