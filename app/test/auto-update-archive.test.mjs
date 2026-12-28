import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { extractSourceArchive, validateCheckout, assertSourceSpace } from '../scripts/auto-update/archive.mjs';

const repository = 'https://github.com/example/agent.git';
const revision = 'a'.repeat(40);
const prefix = 'agent-' + revision + '/';
const opts = { repository, revision };
const manifest = [
  ['', '', '5'], ['package.json', '{"name":"qq-agent-plus"}'], ['package-lock.json', '{}'],
  ['deploy.sh', 'ok'], ['src/server.js', 'ok'], ['scripts/auto-update.mjs', 'ok']
];

function header(name, size, type = '0') {
  const h = Buffer.alloc(512);
  h.write(name);
  h.write('0000755', 100);
  h.write(size.toString(8).padStart(11, '0'), 124);
  h.fill(32, 148, 156);
  h.write(type, 156);
  h.write('ustar', 257);
  h.write(h.reduce((a, b) => a + b, 0).toString(8).padStart(6, '0') + '\0 ', 148);
  return h;
}

function pack(items, top = prefix, tail = 1024) {
  const out = [];
  for (const [name, value = '', type] of items) {
    const buf = Buffer.from(value);
    out.push(header(top + name, buf.length, type), buf, Buffer.alloc((512 - buf.length % 512) % 512));
  }
  return gzipSync(Buffer.concat([...out, Buffer.alloc(tail)]));
}

function workspace(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'upd-archive-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'checkout');
  fs.mkdirSync(dir);
  return dir;
}

function pax(key, val) {
  const pair = ' ' + key + '=' + val + '\n';
  let length = 0;
  while (length !== Buffer.byteLength(length + pair)) length = Buffer.byteLength(length + pair);
  return length + pair;
}

function code(name) {
  return error => error.code === 'SOURCE_' + name && error.retryable === false;
}

test('immutable release root, PAX long name, binary payload and exact byte count', async t => {
  const dir = workspace(t);
  const long = 'docs/' + '中文'.repeat(24);
  const raw = Buffer.from([255, 0, 1, 99]);
  const data = pack([
    ['g', pax('comment', revision), 'g'], ...manifest,
    ['src/', '', '5'], ['x', pax('path', prefix + long), 'x'], ['short', raw]
  ]);
  const out = await extractSourceArchive(new Response(data, { headers: { 'content-length': data.length } }), dir, opts);
  assert.equal(out.sha256, createHash('sha256').update(data).digest('hex'));
  assert.equal(out.bytes, data.length);
  assert.ok(out.expandedBytes > 0);
  assert.deepEqual(fs.readFileSync(path.join(dir, long)), raw);
  assert.equal((await validateCheckout(dir)).entries, 9);
});

for (const [name, data, category] of [
  ['empty', pack([]), 'TRUNCATED'],
  ['missing end of tar', pack(manifest, prefix, 512), 'TRUNCATED'],
  ['wrong commit root', pack(manifest, 'agent-' + 'b'.repeat(40) + '/'), 'PREFIX'],
  ['wrong PAX revision', pack([['g', pax('comment', 'c'.repeat(40)), 'g']]), 'PAX'],
  ['PAX link path', pack([['x', pax('linkpath', 'unsafe'), 'x']]), 'PAX'],
  ['PAX duplicate override', pack([['x', pax('path', 'one') + pax('path', 'two'), 'x']]), 'PAX'],
  ['parent via PAX', pack([['x', pax('path', prefix + '../file'), 'x'], ['ok']]), 'PATH'],
  ['empty segment', pack([['a//b']]), 'PATH'],
  ['dot segment', pack([['./a']]), 'PATH'],
  ['backslash', pack([['a\\b']]), 'PATH'],
  ['parent', pack([['../file']]), 'PATH'],
  ['drive', pack([['C:/file']]), 'PATH'],
  ['absolute', pack([['/tmp/file']], ''), 'PREFIX'],
  ['too deep', pack([['x', pax('path', prefix + 'a/'.repeat(32) + 'b'), 'x'], ['short']]), 'PATH'],
  ['duplicate', pack([['f'], ['f']]), 'DUPLICATE'],
  ['special mode', pack([['f', '', '6']]), 'TYPE'],
  ['symlink', pack([['f', '', '2']]), 'TYPE'],
  ['hardlink', pack([['f', '', '1']]), 'TYPE'],
  ['git metadata', pack([['.git/config']]), 'PATH'],
  ['reserved', pack([['.npmrc']]), 'RESERVED'],
  ['oversized file', gzipSync(header(prefix + 'f', 32 * 1024 ** 2 + 1)), 'FILE_SIZE']
]) {
  test('archive rejects ' + name, async t => {
    const dir = workspace(t);
    await assert.rejects(extractSourceArchive(new Response(data), dir, opts), code(category));
    assert.deepEqual(fs.readdirSync(path.dirname(dir)), ['checkout']);
  });
}

test('corrupted stream, checksum and dishonest lengths stop before acceptance', async t => {
  const valid = pack(manifest);
  const damaged = header(prefix + 'a', 0);
  damaged[0] ^= 1;
  for (const body of [gzipSync(damaged), valid.subarray(0, valid.length - 5), Buffer.from('broken')]) {
    await assert.rejects(extractSourceArchive(new Response(body), workspace(t), opts), err => err.retryable === false);
  }
  for (const value of [valid.length - 1, valid.length + 1, -1, 64 * 1024 ** 2 + 1]) {
    const r = new Response(valid, { headers: { 'content-length': value } });
    await assert.rejects(extractSourceArchive(r, workspace(t), opts), code('LENGTH'));
  }
});

test('validation is shared by git and archive checkouts', async t => {
  for (const pkg of ['qq-agent', 'qq-agent-plus', 'unrelated']) {
    const dir = workspace(t);
    await extractSourceArchive(new Response(pack(manifest)), dir, opts);
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: pkg }));
    if (pkg === 'unrelated') await assert.rejects(validateCheckout(dir), code('PROJECT'));
    else await validateCheckout(dir);
  }
  for (const item of manifest.slice(1)) {
    const dir = workspace(t);
    await extractSourceArchive(new Response(pack(manifest.filter(m => m !== item))), dir, opts);
    await assert.rejects(validateCheckout(dir), code('INCOMPLETE'));
  }
});

test('unsafe checkout entries and simulated lack of space fail closed', async t => {
  const dir = workspace(t);
  await extractSourceArchive(new Response(pack(manifest)), dir, opts);
  const extra = path.join(dir, 'extra');
  if (process.platform !== 'win32') {
    fs.symlinkSync('deploy.sh', extra);
    await assert.rejects(validateCheckout(dir), code('TYPE'));
    fs.unlinkSync(extra);
    fs.linkSync(path.join(dir, 'deploy.sh'), extra);
    await assert.rejects(validateCheckout(dir), code('TYPE'));
    fs.unlinkSync(extra);
  }
  t.mock.method(fs, 'statfsSync', () => ({ bsize: 1n, bavail: 1024n ** 3n }));
  assertSourceSpace(dir);
  assert.throws(() => assertSourceSpace(dir, 1), code('SPACE'));
  const other = workspace(t);
  await assert.rejects(extractSourceArchive(new Response(pack(manifest)), other, opts), code('SPACE'));
  assert.deepEqual(fs.readdirSync(other), []);
});

test('abort when waiting for the next compressed bytes cancels the body', async t => {
  const ctl = new AbortController();
  let cancelled = false;
  const body = new ReadableStream({
    pull() { setImmediate(() => ctl.abort()); },
    cancel() { cancelled = true; }
  });
  await assert.rejects(extractSourceArchive(new Response(body), workspace(t), { ...opts, signal: ctl.signal }), { name: 'AbortError' });
  assert.equal(cancelled, true);
});
