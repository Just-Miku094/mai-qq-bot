// 静态表情近似判重。只复用已下载的字节，缺解码器/证据不够时保留原有精确判重。
import fs from 'node:fs';
import path from 'node:path';
import { withMediaBudget, mediaStage, mediaError } from '../core/media-budget.js';
import { runMediaProcess } from '../tools/media-process.js';
import { assertImageGeometry } from '../tools/media-geometry.js';
import { imageType } from '../core/image-type.js';
import { resolveFfmpeg } from '../tools/image-downsample.js';

const SIZE = 96;
const GRID = 24;
const CELLS = GRID * GRID;
const STRIDE = CELLS + 48;
const CROPS = [0, 2, 4];
const bytes = SIZE * SIZE * 3;

// 先分块平滑以减小 JPEG 噪声，再比较轮廓和区域色彩。只允许原图与轻微中心裁边比较。
export function visualSignature(rgb) {
  if (rgb?.length !== bytes) return null;
  const out = Buffer.alloc(STRIDE * CROPS.length);
  for (const [index, inset] of CROPS.entries()) {
    const values = new Float32Array(CELLS);
    const colors = new Float32Array(48);
    const scale = (SIZE - 2 * inset) / SIZE;
    for (let y = 0; y < SIZE; y++) {
      for (let x = 0; x < SIZE; x++) {
        const off = (Math.floor(inset + (y + 0.5) * scale) * SIZE + Math.floor(inset + (x + 0.5) * scale)) * 3;
        const cell = (y >> 2) * GRID + (x >> 2);
        values[cell] += (rgb[off] * 0.299 + rgb[off + 1] * 0.587 + rgb[off + 2] * 0.114) / 16;
        const region = (Math.floor(y / 24) * 4 + Math.floor(x / 24)) * 3;
        for (let c = 0; c < 3; c++) colors[region + c] += rgb[off + c] / 576;
      }
    }
    const start = index * STRIDE;
    const avg = values.reduce((a, b) => a + b, 0) / CELLS;
    if (!index && values.reduce((s, n) => s + Math.abs(n - avg), 0) / CELLS < 12) return null;
    for (let i = 0; i < CELLS; i++) out[start + i] = Math.round(values[i]);
    for (let i = 0; i < colors.length; i++) out[start + CELLS + i] = Math.round(colors[i]);
  }
  return out;
}

function similarScale(a, b, offset) {
  let color = 0;
  for (let i = CELLS; i < STRIDE; i++) color += Math.abs(a[i] - b[i + offset]);
  if (color > 48 * 7) return false;
  let delta = 0;
  let changed = 0;
  let caption = 0;
  for (let i = 0; i < CELLS; i++) {
    const d = Math.abs(a[i] - b[i + offset]);
    delta += d;
    if (d > 38) {
      changed++;
      // 上下字幕区域对局部差异更敏感。保留只换了字、态度不同的梗图。
      if ((i < 6 * GRID || i >= 18 * GRID) && i % GRID >= 3 && i % GRID < 21) caption++;
    }
    if (delta > CELLS * 5 || changed > 8 || caption > 2) return false;
  }
  return true;
}

export function visuallyClose(a, b) {
  if (a?.length !== STRIDE * CROPS.length || b?.length !== a.length) return false;
  return CROPS.some((_, i) => similarScale(a, b, i * STRIDE) || (i > 0 && similarScale(b, a, i * STRIDE)));
}

export async function fingerprintImage(buffer, signal) {
  if (!Buffer.isBuffer(buffer) || !buffer.length || buffer.length > 8 * 1024 * 1024 || signal?.aborted) return null;
  const type = imageType(buffer);
  // 动图不能只比较首帧。这里只处理明确静态的 PNG/JPEG/WebP。
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(type)
    || (type === 'image/png' && buffer.includes('acTL')) || (type === 'image/webp' && buffer.includes('ANIM'))) return null;
  try {
    return await withMediaBudget({ bytes: buffer.length, signal }, async () => {
      if (!assertImageGeometry(buffer, type)) return null;
      const ffmpeg = await resolveFfmpeg(signal);
      if (!ffmpeg) return null;
      const pixels = await mediaStage('transcode', async () => {
        const { code, stdout } = await runMediaProcess(ffmpeg, [
          '-v', 'error', '-nostdin', '-threads', '1', '-max_pixels', String(16 * 1024 * 1024),
          '-protocol_whitelist', 'pipe', '-f', 'image2pipe', '-i', 'pipe:0', '-an', '-frames:v', '1',
          '-filter_threads', '1', '-vf', 'scale=96:96:flags=area', '-threads', '1', '-pix_fmt', 'rgb24',
          '-f', 'rawvideo', 'pipe:1'
        ], signal, { timeout: 4500, input: buffer, maxStdout: bytes });
        if (code !== 0 || stdout.length !== bytes) throw mediaError('decode');
        return stdout;
      });
      return visualSignature(pixels);
    });
  } catch { return null; }
}

function indexKey(entry) {
  return entry?.md5 ? 'md5:' + String(entry.md5).toUpperCase() : 'id:' + entry?.id;
}

// 私有缓存与表情库分开，不进提示词、控制台接口或同步数据。删掉条目后不再参与比较。
export class StickerVisualIndex {
  constructor(dir) {
    this.file = path.join(dir, 'sticker-visual-v1.json');
    this.records = new Map();
    this.pending = new Set();
    try {
      for (const [key, encoded] of Object.entries(JSON.parse(fs.readFileSync(this.file, 'utf8'))).slice(-1000)) {
        if (typeof encoded !== 'string' || encoded.length > STRIDE * CROPS.length * 2) continue;
        const sig = Buffer.from(encoded, 'base64');
        if (sig.length === STRIDE * CROPS.length) this.records.set(key, sig);
      }
    } catch { /* 缺失或损坏可由下次预览重建 */ }
  }

  matches(sig, entries) {
    return !!sig && entries.some(e => !e.hidden && visuallyClose(sig, this.records.get(indexKey(e))));
  }

  save(entry, sig) {
    if (!entry?.id || !sig) return;
    const key = indexKey(entry);
    this.records.set(key, sig);
    if (this.records.size > 1000) this.records.delete(this.records.keys().next().value);
    try {
      const tmp = this.file + '.' + process.pid + '.tmp';
      const data = Object.fromEntries([...this.records].map(([k, v]) => [k, v.toString('base64')]));
      fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch { /* 缓存写失败不能影响收藏回执 */ }
  }

  // 控制台可能一次加载整页图片。只用空闲名额，不排队持有整库的原图。
  observe(entry, buffer) {
    const key = indexKey(entry);
    if (!entry?.id || entry.hidden || this.records.has(key) || this.pending.has(key) || this.pending.size >= 2) return;
    this.pending.add(key);
    fingerprintImage(buffer).then(sig => this.save(entry, sig)).catch(() => {}).finally(() => this.pending.delete(key));
  }
}
