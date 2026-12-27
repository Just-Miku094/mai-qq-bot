import { imageType } from './image-type.js';

export function fileVisualKind(name, mime = '') {
  const file = String(name ?? '').trim();
  const type = String(mime ?? '').split(';')[0].trim().toLowerCase();
  if (/\.(png|jpe?g|webp|gif|bmp|avif|heic|heif|tiff?)$/i.test(file)) return 'image';
  if (/\.(mp4|m4v|mov|avi|mkv|webm|3gp|flv)$/i.test(file)) return 'video';
  if (/^image\/(png|jpe?g|webp|gif|bmp|avif|heic|heif|tiff)$/.test(type)) return 'image';
  if (/^video\/(mp4|quicktime|x-msvideo|x-matroska|webm|3gpp|x-flv|x-m4v)$/.test(type)) return 'video';
  return '';
}

export function detectFileImageMime(buffer) {
  const mime = imageType(buffer);
  if (mime || !buffer?.length) return mime || '';
  const b = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (b.length >= 26 && b.toString('latin1', 0, 2) === 'BM') return 'image/bmp';
  const head = b.toString('latin1', 0, 4);
  if (head === 'II*\0' || head === 'MM\0*') return 'image/tiff';
  if (b.length < 12 || b.toString('latin1', 4, 8) !== 'ftyp') return '';
  const brand = b.toString('latin1', 8, 12);
  if (/^(avif|avis)$/.test(brand)) return 'image/avif';
  if (/^(heic|heix|hevc|hevx|mif1|msf1)$/.test(brand)) return 'image/heic';
  return '';
}

// 仅识别本地二进制容器，不将文本播放列表或任意附件交给视频解码器。
export function detectVideoContainer(buffer, totalBytes = buffer?.length) {
  if (!buffer || buffer.length < 12 || detectFileImageMime(buffer)) return false;
  const b = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const head = b.toString('latin1', 0, 4);
  if (head === 'RIFF') return b.toString('latin1', 8, 12) === 'AVI ';
  if (head === 'FLV\x01' || head === '\x1aE\xdf\xa3') return true;
  const atom = b.toString('latin1', 4, 8);
  if (atom === 'ftyp') return !/^M4[ABP] /.test(b.toString('latin1', 8, 12));
  return ['moov', 'mdat', 'wide', 'free'].includes(atom) && b.readUInt32BE(0) >= 8 && b.readUInt32BE(0) <= totalBytes;
}

export function fileDetails(data) {
  const name = String(data.name || data.file_name || data.fileName || data.file || '').trim();
  const fileId = String(data.file_id || data.fileId || data.id || '').trim();
  const busid = data.busid ?? data.bus_id;
  const url = String(data.url || data.file_url || data.download_url || '').trim();
  const kind = fileVisualKind(name, data.mime_type || data.mime || data.content_type);
  return { kind, file: name, url, ...(fileId ? { fileId } : {}),
    ...(busid != null && /^\d{1,7}$/.test(String(busid)) ? { busid: Number(busid) } : {}) };
}
