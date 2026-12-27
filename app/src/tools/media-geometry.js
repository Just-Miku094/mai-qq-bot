import { mediaError } from '../core/media-budget.js';
import { detectFileImageMime } from '../core/media-file.js';

const IMAGE = { side: 12288, pixels: 32 * 1024 * 1024 };
const VIDEO = { side: 8192, pixels: 12 * 1024 * 1024 };
export const IMAGE_PIXELS = IMAGE.pixels;
export const VIDEO_PIXELS = VIDEO.pixels;

export function assertGeometry(width, height, video = false) {
  const { side, pixels } = video ? VIDEO : IMAGE;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1)
    throw mediaError('decode', '无法识别画面尺寸');
  if (width > side || height > side || width * height > pixels)
    throw mediaError('pixels', '画面尺寸超出限制');
  return { width, height };
}

function jpegSize(b) {
  // 跳过 APP/EXIF 等变长段，不能把缩略图当成主图。不扫描压缩数据。
  let at = 2;
  while (at + 3 < b.length && at < 1024 * 1024) {
    if (b[at] !== 0xff) break;
    const marker = b[at + 1];
    if (marker === 0xff) { at++; continue; }
    if (marker === 0xd9 || marker === 0xda) break;
    const size = b.readUInt16BE(at + 2);
    if (size < 2) break;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker) && at + 9 <= b.length) {
      return assertGeometry(b.readUInt16BE(at + 7), b.readUInt16BE(at + 5));
    }
    at += size + 2;
  }
  return null;
}

// 常见图片先读文件头，避免为了检查直传图片另启解码器。其他容器在同一临时输入上探测。
export function assertImageGeometry(buffer, mime) {
  const b = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  switch (detectFileImageMime(b) || mime) {
    case 'image/png':
      if (b.length >= 24) return assertGeometry(b.readUInt32BE(16), b.readUInt32BE(20));
      break;
    case 'image/gif':
      if (b.length >= 10) return assertGeometry(b.readUInt16LE(6), b.readUInt16LE(8));
      break;
    case 'image/jpeg':
      return jpegSize(b);
    case 'image/bmp':
      if (b.length >= 26) return b.readUInt32LE(14) === 12
        ? assertGeometry(b.readUInt16LE(18), b.readUInt16LE(20))
        : assertGeometry(b.readInt32LE(18), Math.abs(b.readInt32LE(22)));
      break;
    case 'image/webp': {
      const codec = b.toString('latin1', 12, 16);
      if (codec === 'VP8X' && b.length >= 30) return assertGeometry(b.readUIntLE(24, 3) + 1, b.readUIntLE(27, 3) + 1);
      if (codec === 'VP8 ' && b.length >= 30) return assertGeometry(b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff);
      if (codec === 'VP8L' && b.length >= 25) {
        const dimensions = b.readUInt32LE(21);
        return assertGeometry((dimensions & 0x3fff) + 1, ((dimensions >>> 14) & 0x3fff) + 1);
      }
      break;
    }
  }
  return null;
}

// 同一比例约束两边，防止极窄竖图按固定宽度放大到数万像素。输出至少 2×2，避免舍入成 0。
export function boundedScale(width, height, enlarge = false) {
  const ratio = `min(${width}/iw,${height}/ih)`;
  const scale = enlarge ? ratio : `min(1,${ratio})`;
  const dimension = n => `'max(2,2*trunc(${n}*${scale}/2))'`;
  return `scale=${dimension('iw')}:${dimension('ih')},setsar=1`;
}
