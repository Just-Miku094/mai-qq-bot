import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchesOrigin, preferredEncoding, staticEncoding } from './transport.mjs';

test('negotiate only supported encodings and respect q=0', () => {
  for (const [header, expected] of [
    [undefined, ''], ['', ''], ['notgzip', ''], ['br', 'br'], ['deflate, gzip, br', 'br'],
    ['BR ; q=0.3, GZIP;q=0.9', 'gzip'], ['br;q=0,gzip', 'gzip'], ['br;q=0.000, *', ''],
    ['br;q=0, br, gzip;q=0.01', 'gzip'], ['br;q=1.23, gzip;q=99', ''], ['identity', '']
  ]) assert.equal(preferredEncoding(header), expected);
});

test('same origin on both transports', () => {
  const host = 'control.example';
  const valid = { socket: { encrypted: true }, httpVersionMajor: 2,
    headers: { ':scheme': 'https', ':authority': host } };
  assert.equal(matchesOrigin(valid, host), true);
  for (const headers of [{ ':scheme':'http' }, { ':authority':'other.example' }, { host:'other.example' }]) {
    assert.equal(matchesOrigin({ ...valid, headers: { ...valid.headers, ...headers } }, host), false);
  }
  assert.equal(matchesOrigin({ ...valid, socket:{} }, host), false);
  const h1 = { ...valid, httpVersionMajor: 1, headers: { host }, headersDistinct: { host:[host] } };
  assert.equal(matchesOrigin(h1, host), true);
  assert.equal(matchesOrigin({ ...h1, headersDistinct: { host:[host, host] } }, host), false);
});

test('immutable is restricted to matching content-addressed CSS', () => {
  const path = '/styles/site.css';
  const headers = { 'accept-encoding': 'br' };
  const hash = 'abcdef123456';
  const req = { method:'GET', headers, url:path + '?v=' + hash };
  const res = { statusCode:200, headers:{ 'content-type':'text/css', etag:'"' + hash + '"',
    'cache-control':'public, max-age=31536000, immutable' } };
  const pass = { 'content-length': 1234, etag:res.headers.etag };
  assert.equal(staticEncoding(req, res, path, pass), 'br');
  assert.equal(pass['content-length'], undefined);
  assert.equal(pass['content-encoding'], 'br');
  assert.equal(pass.Vary, 'Accept-Encoding');
  assert.equal(pass.etag, 'W/' + res.headers.etag);
  assert.equal(pass['Cache-Control'], 'private, max-age=31536000, immutable');
  for (const url of [path, path + '?v=000000000000']) {
    const other = {};
    staticEncoding({ ...req, url }, res, path, other);
    assert.equal(other['Cache-Control'], undefined);
  }
  const unchanged = {};
  assert.equal(staticEncoding(req, { ...res, statusCode:304 }, path, unchanged), '');
  assert.equal(unchanged.Vary, 'Accept-Encoding');
  assert.equal(unchanged['content-encoding'], undefined);
  for (const [over, response, pathname] of [
    [{ method:'HEAD' }], [{ headers:{ ...headers, range:'bytes=2-' } }],
    [{}, { statusCode:206 }], [{}, { statusCode:500 }], [{}, { headers:{ ...res.headers, 'content-encoding':'gzip' } }],
    [{}, { headers:{ 'content-type':'application/json' } }], [{}, {}, '/api/files/x.css'],
    [{}, {}, '/api/events'], [{}, {}, '/audio.mp3'], [{}, {}, '/media/abc.png']
  ]) {
    const out = {};
    assert.equal(staticEncoding({ ...req, ...over }, { ...res, ...response }, pathname || path, out), '');
    assert.deepEqual(out, {});
  }
});
