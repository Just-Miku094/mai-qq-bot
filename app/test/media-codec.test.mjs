import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import childProcess from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { assertImageGeometry, assertGeometry, IMAGE_PIXELS, VIDEO_PIXELS } from '../src/tools/media-geometry.js';
import { runMediaProcess, withMediaInput, PROBE_BYTES, JPEG_BYTES } from '../src/tools/media-process.js';
import { convertStillImageToJpeg, convertVideoToStoryboard } from '../src/tools/image-downsample.js';

const sample = Buffer.from('sample');
const reason = name => e => e.mediaReason === name;

test('image headers and video metadata reject excessive edges and pixel area before decoding', async () => {
  const png = Buffer.alloc(24);
  Buffer.from('iVBORw0KGgoAAAANSUhEUg==', 'base64').copy(png);
  png.writeUInt32BE(6144, 16);
  png.writeUInt32BE(6144, 20);
  assert.throws(() => assertImageGeometry(png), reason('pixels'));
  await assert.rejects(convertStillImageToJpeg(png), reason('pixels'));
  assert.throws(() => assertImageGeometry(Buffer.from('GIF89a\x01\x00\xff\xff', 'latin1')), reason('pixels'));
  const jpeg = Buffer.from([255, 216, 255, 224, 0, 4, 0, 0, 255, 194, 0, 11, 8, 0, 1, 255, 255]);
  assert.throws(() => assertImageGeometry(jpeg), reason('pixels'));
  for (const codec of ['VP8L', 'VP8X', 'VP8 ']) {
    const webp = Buffer.alloc(30, 255);
    webp.write('RIFF'); webp.write('WEBP' + codec, 8);
    assert.throws(() => assertImageGeometry(webp), reason('pixels'));
  }
  assert.throws(() => assertGeometry(8193, 1, true), reason('pixels'));
  assert.throws(() => assertGeometry(4096, 4096, true), reason('pixels'));
  assert.throws(() => assertGeometry(0, 5), reason('decode'));
  assert.equal(assertGeometry(4096, 3072, true).width * 3072, VIDEO_PIXELS);
  assert.equal(assertGeometry(4096, 8192).height * 4096, IMAGE_PIXELS);
});

function mockTool(t, output) {
  const calls = [];
  const stub = t.mock.method(childProcess, 'spawn', (command, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    const probe = command.includes('ffprobe');
    const kind = args.includes('-version') ? 'version' : probe ? 'probe' : args.includes('-map') ? 'count' : 'encode';
    const input = kind === 'version' ? null : probe ? args.at(-1) : args[args.indexOf('-i') + 1];
    calls.push({ kind, input, args });
    let killed = false;
    child.kill = () => { killed = true; };
    setImmediate(() => {
      const { bytes, code = 0 } = output(kind, args) || {};
      if (bytes) child.stdout.emit('data', bytes);
      child.emit('close', killed ? null : code);
    });
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { stub.mock.restore(); syncBuiltinESMExports(); });
  return calls;
}

const probe = (width = 640, height = 480) => Buffer.from(JSON.stringify({
  format: { duration: 3 }, streams: [
    { codec_type: 'video', width: 640, height: 480 }, { codec_type: 'video', width, height },
    { codec_type: 'audio' }
  ]
}));

test('video probe, timestamp fallback and GIF counting use one private input per attachment', async t => {
  const calls = mockTool(t, (kind, args) => {
    if (kind === 'probe') return { bytes: probe() };
    if (kind === 'encode') {
      if (args.some(v => v.includes('drawtext'))) return { code: 1 };
      return { bytes: sample };
    }
  });
  const api = await import('../src/tools/image-downsample.js?single-input');
  const video = await api.convertVideoToStoryboard(sample);
  assert.equal(video.meta.hasAudio, true);
  assert.deepEqual(video.buffer, sample);
  const startGif = calls.length;
  await api.convertGifToStillStrip(sample);
  for (const [group, expected] of [[calls.slice(1, startGif), 'probe'], [calls.slice(startGif), 'count']]) {
    assert.equal(group[0].kind, expected);
    assert.equal(group.at(-1).kind, 'encode');
    assert.equal(new Set(group.map(call => call.input)).size, 1);
    assert.equal(fs.existsSync(path.dirname(group[0].input)), false);
    for (const { args } of group) {
      assert.equal(args[args.indexOf('-threads') + 1], '1');
      assert.ok(args.includes('-max_pixels'));
      if (args.includes('-i')) assert.ok(args.includes('+drop_changed'));
    }
  }
  assert.notEqual(calls[1].input, calls[startGif].input);
});

for (const [name, kind, bytes, failure] of [
  ['bad probe', 'probe', Buffer.from('{}'), 'decode'],
  ['secondary stream', 'probe', probe(8193, 2), 'pixels'],
  ['probe overflow', 'probe', Buffer.alloc(PROBE_BYTES + 1), 'output'],
  ['encode overflow', 'encode', Buffer.alloc(JPEG_BYTES + 1), 'output']
]) {
  test(name + ' stops without another encode and removes its directory', async t => {
    const calls = mockTool(t, stage => {
      if (stage === kind) return { bytes };
      if (stage === 'probe') return { bytes: probe() };
    });
    const api = await import('../src/tools/image-downsample.js?' + encodeURIComponent(name));
    await assert.rejects(api.convertVideoToStoryboard(sample), reason(failure));
    assert.deepEqual(calls.map(call => call.kind),
      kind === 'probe' ? ['version', 'probe'] : ['version', 'probe', 'encode']);
    assert.equal(fs.existsSync(path.dirname(calls[1].input)), false);
  });
}

test('process byte ceilings reject actual oversized pipes and allow exact capacity', async () => {
  const command = size => ['-e', `process.stdout.write(Buffer.alloc(${size}))`];
  const result = await runMediaProcess(process.execPath, command(PROBE_BYTES), null, { maxStdout: PROBE_BYTES });
  assert.equal(result.stdout.length, PROBE_BYTES);
  await assert.rejects(runMediaProcess(process.execPath, command(PROBE_BYTES + 1), null,
    { maxStdout: PROBE_BYTES }), reason('output'));
  await assert.rejects(runMediaProcess(process.execPath, ['-e', 'process.stderr.write(Buffer.alloc(256*1024))'],
    null, { diagnostic: true }), reason('output'));
});

for (const phase of ['timeout', 'abort']) {
  test('real process tree ' + phase + ' reaps descendants before returning clean input directory', async t => {
    if (process.platform !== 'linux') return;
    const controller = new AbortController();
    const cancel = new Error('cancel');
    let dir, ids;
    const proc = withMediaInput(sample, controller.signal, async file => {
      dir = path.dirname(file);
      const ready = path.join(dir, 'ready');
      const worker = `
        const { spawn } = require('node:child_process');
        const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},8000)'], {stdio:'inherit'});
        require('node:fs').writeFileSync(process.argv[1], [process.pid, child.pid].join(','));
      `;
      const pending = runMediaProcess(process.execPath, ['-e', worker, ready], controller.signal, { timeout: 3000 });
      const checked = assert.rejects(pending, phase === 'abort' ? e => e === cancel : reason('timeout'));
      for (let i = 0; i < 100 && !fs.existsSync(ready); i++) await sleep(20);
      if (fs.existsSync(ready)) ids = fs.readFileSync(ready, 'utf8').split(',').map(Number);
      if (phase === 'abort') controller.abort(cancel);
      await checked;
    });
    t.after(() => controller.abort(cancel));
    if (phase === 'abort') await assert.rejects(proc, e => e === cancel);
    else await proc;
    assert.equal(ids?.length, 2);
    const alive = () => ids.some(pid => fs.existsSync('/proc/' + pid));
    for (let i = 0; i < 80 && alive(); i++) await sleep(15);
    assert.equal(alive(), false);
    assert.equal(fs.existsSync(dir), false);
  });
}

test('synthetic landscape and portrait clips retain aspect direction under a bounded grid', async () => {
  const canRun = tool => childProcess.spawnSync(tool, ['-version'], { stdio: 'ignore' }).status === 0;
  if (!canRun('ffmpeg') || !canRun('ffprobe')) return;
  for (const [width, height] of [[480, 240], [64, 1024]]) {
    const clip = childProcess.spawnSync('ffmpeg', [
      '-v', 'error', '-f', 'lavfi', '-i', `color=red:size=${width}x${height}:rate=4:duration=2`,
      '-threads', '1', '-c:v', 'mpeg4', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1'
    ]);
    assert.equal(clip.status, 0);
    const { buffer, meta } = await convertVideoToStoryboard(clip.stdout);
    const size = assertImageGeometry(buffer);
    assert.equal(meta.width, width);
    assert.equal(meta.height, height);
    assert.ok(size.width <= 640 * meta.cols && size.height <= 768 * meta.rows);
    assert.ok(Math.abs((size.width / meta.cols) / (size.height / meta.rows) - width / height) < 0.01);
  }
});
