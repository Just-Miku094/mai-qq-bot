import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { gzipSync, gunzipSync } from 'node:zlib';
import { buildTar } from './helpers/tar.mjs';
import { extractBackupTar } from '../src/ops/backup-tar.js';

function plan(t, input) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-tar-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const archive = path.join(dir, 'source.tar.gz');
  const dest = path.join(dir, 'data');
  fs.mkdirSync(dest, { mode: 0o700 });
  fs.writeFileSync(archive, Buffer.isBuffer(input) ? input : buildTar(input), { mode: 0o600 });
  return { dir, archive, dest, run: opts => extractBackupTar(archive, dest, opts) };
}

async function rejected(t, input, code = 'archive', opts) {
  const probe = plan(t, input);
  await assert.rejects(probe.run(opts), { code, message: code });
  assert.deepEqual(fs.readdirSync(probe.dest), []);
}

const leading = { name: 'config.json', data: '{}' };
const file = name => ({ name, data: 'x' });

for (const [label, added] of [
  ['duplicate', [leading]], ['normalized duplicate', [file('./config.json')]],
  ['ambiguous case', [file('Config.JSON')]], ['trailing dot', [file('other.')]],
  ['trailing space', [file('other ')]], ['control', [file('bad\nname')]],
  ['reserved device', [file('path/CoM2.txt')]], ['drive', [file('C:/foo')]],
  ['absolute', [file('/absolute')]], ['empty part', [file('dir//foo')]],
  ['dot traversal', [file('nested/../bad')]], ['backslash', [file('nested\\bad')]],
  ['reverse parent', [file('dir/other'), file('dir')]], ['parent as file', [file('config.json/file')]],
  ['directory alias', [file('dir/other'), file('DIR/second')]],
  ['unicode alias', [file('e\u0301/file'), file('\u00e9/file')]],
  ['credentials below root', [file('nested/stack-credentials/key')]],
  ['credentials file', [file('stack-credentials')]],
  ...['1', '2', '3', '4', '6', '7', 'S', 'g', 'K'].map(type =>
    ['reject type ' + type, [{ name: 'unsupported', type }]])
]) test('restore tar checks all names before writing / ' + label, t => rejected(t, [leading, ...added]));

test('restore tar skips credentials, ignores permission bits and streams bytes', async t => {
  const data = Buffer.from('abc测试'.repeat(60000));
  const p = plan(t, [
    { name: '.', type: '5' }, leading, { name: 'stack-credentials', type: '5' },
    { name: 'stack-credentials/file', data: 'skipped' },
    { name: './models/样本.bin', data }, { name: 'models', type: '5' }
  ]);
  assert.deepEqual(await p.run(), { entries: 6, bytes: data.length + 9 });
  assert.deepEqual(fs.readdirSync(p.dest).sort(), ['config.json', 'models']);
  assert.deepEqual(fs.readFileSync(path.join(p.dest, 'models/样本.bin')), data);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.join(p.dest, 'models')).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(p.dest, 'models/样本.bin')).mode & 0o777, 0o600);
  }
});

for (const [kind, mutate] of [
  ['header checksum', b => { b[30] ^= 1; return b; }],
  ['nonzero padding', b => { b[700] = 1; return b; }],
  ['early end', b => b.subarray(0, 512)],
  ['single zero block', b => b.subarray(0, -512)],
  ['partial last block', b => b.subarray(0, -1)],
  ['hidden member after end', b => Buffer.concat([b, b])]
]) test('restore tar incomplete or invalid / ' + kind, t =>
  rejected(t, gzipSync(mutate(buildTar([leading], { compress: false })))));

test('restore tar checks gzip trailer before first write', async t => {
  const tar = buildTar([leading]);
  await rejected(t, tar.subarray(0, -2));
  await rejected(t, Buffer.concat([tar, Buffer.alloc(6)]));
  const invalid = Buffer.from(tar);
  invalid[invalid.length - 8] ^= 1;
  await rejected(t, invalid);
});

for (const [kind, limits, code] of [
  ['entry', { maxEntries: 1 }, 'limit'], ['file', { maxFileBytes: 1 }, 'limit'],
  ['total', { maxTotalBytes: 2 }, 'limit'], ['depth', { maxDepth: 1 }, 'limit'],
  ['disk', { minFreeBytes: Number.MAX_SAFE_INTEGER }, 'space'], ['timeout', { timeoutMs: 0 }, 'timeout']
]) test('restore tar limits include skipped content / ' + kind, t =>
  rejected(t, [leading, file('stack-credentials/empty')], code, { limits }));

test('restore tar cooperates with cancellation during streaming', async t => {
  const controller = new AbortController();
  let count = 0;
  await rejected(t, [leading, { name: 'large', data: Buffer.alloc(256 * 1024) }], 'cancelled', {
    signal: controller.signal,
    check() { if (++count === 5) controller.abort(); }
  });
});

test('restore tar rejects input replaced during first pass', async t => {
  const p = plan(t, [leading, { name: 'large', data: Buffer.alloc(512 * 1024) }]);
  let changed = false, steps = 0;
  await assert.rejects(p.run({ check() {
    if (!changed && fs.existsSync(p.archive)) {
      if (++steps < 4) return;
      changed = true;
      fs.renameSync(p.archive, p.archive + '.old');
      fs.writeFileSync(p.archive, buildTar([leading]));
    }
  } }), { code: 'archive' });
  assert.equal(changed, true);
  assert.deepEqual(fs.readdirSync(p.dest), []);
});

function extended(type, data, target = 'truncated') {
  return buildTar([{ name: '././@LongLink', type, data }, file(target)]);
}
function pax(name) {
  const text = ' path=' + name + '\n';
  let n = Buffer.byteLength(text);
  while (n !== Buffer.byteLength(String(n) + text)) n = Buffer.byteLength(String(n) + text);
  return String(n) + text;
}
test('restore tar resolves long names using PAX byte lengths or GNU records', async t => {
  const name = 'a/'.repeat(12) + '测试'.repeat(24);
  for (const [type, data] of [['x', pax(name)], ['L', name + '\0']]) {
    const p = plan(t, extended(type, data));
    assert.deepEqual(await p.run(), { entries: 1, bytes: 1 });
    assert.equal(fs.readFileSync(path.join(p.dest, name), 'utf8'), 'x');
  }
  await rejected(t, extended('x', pax('../bad')));
  await rejected(t, extended('L', '../bad\0'));
  await rejected(t, extended('x', 'path=a\n'));
  await rejected(t, extended('x', pax('a') + pax('b')));
  await rejected(t, extended('x', '9 size=5\n'));
  await rejected(t, extended('L', Buffer.from([255, 0])));
  await rejected(t, extended('L', Buffer.alloc(65537)), 'limit');
  const raw = gunzipSync(extended('x', pax('a')));
  await rejected(t, gzipSync(Buffer.concat([raw.subarray(0, 1024), Buffer.alloc(1024)])));
});

test('restore tar works with the host tar default format and long paths', t => {
  if (spawnSync('tar', ['--version'], { stdio: 'ignore' }).status !== 0) return t.skip('tar unavailable');
  const p = plan(t, [leading]);
  const name = 'a'.repeat(106) + '.json';
  fs.writeFileSync(path.join(p.dir, name), '{}');
  const result = spawnSync('tar', ['-czf', 'source.tar.gz', name], { cwd: p.dir });
  assert.equal(result.status, 0);
  return p.run().then(summary => {
    assert.deepEqual(summary, { entries: 1, bytes: 2 });
    assert.equal(fs.readFileSync(path.join(p.dest, name), 'utf8'), '{}');
  });
});

for (const change of ['root replacement', 'inserted file', 'edited file', 'removed file']) {
  test('restore tar refuses interference during extraction / ' + change, async t => {
    const p = plan(t, [leading, { name: 'large', data: Buffer.alloc(512 * 1024) }, file('last')]);
    const target = path.join(p.dest, 'config.json');
    let changed = false;
    await assert.rejects(p.run({ check() {
      if (changed || !fs.existsSync(target)) return;
      changed = true;
      if (change === 'inserted file') fs.writeFileSync(path.join(p.dest, 'injected'), '');
      if (change === 'edited file') fs.appendFileSync(target, 'x');
      if (change === 'removed file') fs.unlinkSync(target);
      if (change === 'root replacement') {
        fs.renameSync(p.dest, p.dest + '.original');
        fs.mkdirSync(p.dest);
      }
    } }), { code: 'archive' });
    assert.equal(changed, true);
    if (change === 'root replacement') assert.deepEqual(fs.readdirSync(p.dest), []);
  });
}
