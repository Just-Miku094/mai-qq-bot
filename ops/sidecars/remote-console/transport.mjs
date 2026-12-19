import { createBrotliCompress, createGzip, constants } from 'node:zlib';
import { pipeline } from 'node:stream';

// HTTP/2 carries the host in :authority. Never let the two spellings disagree.
export function matchesOrigin(req, host) {
  if (!req.socket.encrypted) return false;
  if (req.httpVersionMajor === 2) {
    const headers = req.headers;
    return headers[':scheme'] === 'https' && headers[':authority'] === host &&
      (headers.host === undefined || headers.host === host);
  }
  return req.headers.host === host && req.headersDistinct?.host?.length === 1;
}

export function preferredEncoding(header = '') {
  const quality = new Map();
  for (const item of header.toLowerCase().split(',')) {
    const match = /^\s*(br|gzip)\s*(?:;\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?\s*$/.exec(item);
    if (!match) continue;
    const q = Number(match[2] ?? 1);
    quality.set(match[1], Math.min(quality.get(match[1]) ?? 1, q));
  }
  const br = quality.get('br') || 0;
  const gzip = quality.get('gzip') || 0;
  return br > 0 && br >= gzip ? 'br' : gzip > 0 ? 'gzip' : '';
}

// Only the fixed console markup, scripts and styles qualify. No API, SSE,
// user media, range requests, cookies or other dynamic data pass through zlib.
export function staticEncoding(req, response, path, pass, index = false) {
  const { headers, statusCode } = response;
  if (req.method !== 'GET' || req.headers.range || headers['content-range'] ||
      headers['content-encoding'] || (statusCode !== 200 && statusCode !== 304) ||
      path.startsWith('/api/')) return '';
  const ext = /^\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9._-]+\.(js|mjs|css)$/.exec(path)?.[1];
  if (!index && !ext) return '';
  const type = (headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase();
  if (statusCode === 200 && (index ? type !== 'text/html' : ext === 'css'
    ? type !== 'text/css' : !['text/javascript', 'application/javascript'].includes(type))) return '';

  pass.Vary = 'Accept-Encoding';
  if (pass.etag?.startsWith('"')) pass.etag = 'W/' + pass.etag;
  if (ext === 'css' && /\bimmutable\b/.test(headers['cache-control'] || '')) {
    const token = new URL(req.url, 'https://console.example').searchParams.get('v');
    if (token && /^[a-f0-9]{12}$/.test(token) && headers.etag === '"' + token + '"') {
      pass['Cache-Control'] = 'private, max-age=31536000, immutable';
    }
  }
  if (statusCode === 304) return '';
  const coding = preferredEncoding(req.headers['accept-encoding']);
  if (coding) {
    delete pass['content-length'];
    pass['content-encoding'] = coding;
  }
  return coding;
}

export function writeStatic(source, response, coding) {
  if (!coding) return source.pipe(response);
  const codec = coding === 'br'
    ? createBrotliCompress({ params: { [constants.BROTLI_PARAM_QUALITY]: 4, [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT } })
    : createGzip({ level: 5 });
  pipeline(source, codec, response, err => {
    if (err && !response.destroyed) response.destroy();
  });
}
