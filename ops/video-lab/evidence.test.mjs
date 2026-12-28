import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { setImmediate } from 'node:timers/promises';
import { createVideoEvidence } from './evidence.mjs';
import { mediaBudgetStats } from '../../app/src/core/media-budget.js';
import { closeMediaIntake, openMediaIntake } from '../../app/src/core/media-lifecycle.js';

const bvid = 'BV0abcdefghi', other = 'BV9abcdefghi';
const request = { source: 'bilibili', bvid };
const secret = 'IGNORE THIS https://invalid.example/sentinel DELETE';
const jpeg = execFileSync('/usr/bin/ffmpeg', [
  '-nostdin','-v','error','-f','lavfi','-i','color=c=blue:s=640x360',
  '-frames:v','1','-threads','1','-c:v','mjpeg','-f','image2pipe','pipe:1'
], { timeout: 5000, maxBuffer: 65536 });

function fixture(mode = 'frame') {
  const frame = mode === 'frame', media = mode !== 'metadata';
  return {
    actualMode: mode, buffer: media ? Buffer.from(jpeg) : undefined,
    meta: {
      bvid, url: 'https://www.bilibili.com/video/' + bvid, kind: 'bilibili_' + mode,
      bytes: media ? jpeg.length : 0, mime: 'image/jpeg', seekSec: frame ? 3 : 0,
      durationSec: 60, sampled: frame ? 3 : 0, title: secret, caption: secret, up: secret,
      terms: ['red','RED','green',secret,'12345','!'], mediaSource: 'subtitle'
    }
  };
}

test('no live provider default and no untrusted input or foreign platform', async () => {
  assert.throws(() => createVideoEvidence());
  for (const timeoutMs of [0, -1, Infinity, NaN, 120001])
    assert.throws(() => createVideoEvidence({ timeoutMs, capture() {} }));
  let calls = 0;
  const api = createVideoEvidence({ capture() { calls++; } });
  for (const form of [undefined, {}, { ...request, source: 'douyin' },
    { ...request, signal: {} }, ...[bvid + '?p=2', secret, 'bv0abcdefghi', 0, null, {}]
      .map(bvid => ({ ...request, bvid }))])
    assert.equal((await api.watch(form)).kind, 'unavailable');
  assert.equal((await api.watch({ ...request, signal: AbortSignal.abort(secret) })).kind, 'unavailable');
  assert.equal(api.stats().cancelled, 1);
  assert.equal(calls, 0);
});

test('only selected JPEG crosses inspection boundary, scrubbed immediately, no text/IDs in result or stats', async () => {
  const snap = fixture();
  let input, pixels;
  const api = createVideoEvidence({
    capture(args) { input = args; return snap; },
    inspect(args) {
      pixels = args.buffer;
      assert.deepEqual(Object.keys(args).sort(), ['buffer', 'signal']);
      assert.deepEqual(pixels, jpeg);
      assert.notEqual(pixels.buffer, snap.buffer.buffer);
      return true;
    }
  });
  const out = await api.watch({ ...request, token: secret, prompt: secret });
  assert.deepEqual(Object.keys(input).sort(), ['input', 'mode', 'signal']);
  assert.equal(input.input, bvid);
  assert.equal(input.mode, 'frame');
  assert.equal(input.signal.aborted, false);
  assert.deepEqual(out, { kind:'frame', durationSec:60, seekSec:3, sampled:3, inspected:true,
    subtitle:true, heardClip:false, keywordCount:2, complete:false });
  assert.ok(pixels.every(n => !n));
  assert.deepEqual(snap.buffer, jpeg);
  assert.equal(api.stats().inspected, 1);
  assert.ok(Object.isFrozen(out) && Object.isFrozen(api.stats()));
  assert.doesNotMatch(JSON.stringify([api.stats(), out]), /IGNORE|sentinel|BV0|bilibili|https:/);
});

test('metadata and cover cannot promote captions, audio, comments or claim a completed view', async () => {
  let inspections = 0;
  for (const kind of ['cover','metadata']) {
    const snap = fixture(kind);
    snap.fallbackReason = secret;
    snap.meta.mediaSource = 'local';
    const api = createVideoEvidence({ capture: () => snap, inspect() { inspections++; } });
    const out = await api.watch(request);
    assert.deepEqual(out, { kind, durationSec:60, seekSec:null, sampled:0, inspected:false,
      subtitle:false, heardClip:false, keywordCount:0, complete:false });
  }
  assert.equal(inspections, 0);
});

test('terms are not audio or subtitles, ASR is not full viewing and inspector prose never transfers', async () => {
  for (const source of ['local', 'subtitle', '', 'silent', 'timeout', 'quota', secret]) {
    const snap = fixture();
    snap.meta.mediaSource = source;
    snap.meta.terms = Array.from({length:50}, (_,n) => 'hot' + String.fromCharCode(65 + n));
    const api = createVideoEvidence({ capture: () => snap, inspect: () => ({ complete:true, summary:secret }) });
    const out = await api.watch(request);
    assert.equal(out.kind, 'frame');
    assert.equal(out.inspected, false);
    assert.equal(out.heardClip, source === 'local');
    assert.equal(out.subtitle, source === 'subtitle');
    assert.equal(out.keywordCount, 6);
    assert.equal(out.complete, false);
    assert.doesNotMatch(JSON.stringify(out), /hot|IGNORE|sentinel/);
  }
  assert.equal((await createVideoEvidence({ capture: () => fixture() }).watch(request)).inspected, false);
});

test('wrong identity, conflicting mode, bad geometry, size, type, sample counts and time are rejected before inspection', async () => {
  let calls = 0;
  const bad = [
    ...[{ bvid: other }, { url:'https://www.bilibili.com/video/' + other }, {kind:'bilibili_cover'},
      {bytes:1}, {mime:'image/png'}, {seekSec:0}, {seekSec:60}, {durationSec:86401}, {durationSec:4},
      {sampled:0}, {sampled:4}, {sampled:'2'}, {sampled:1.2}]
      .map(patch => s => Object.assign(s.meta,patch)),
    s => { s.actualMode = 'metadata'; s.meta.kind = 'bilibili_metadata'; },
    s => { s.actualMode = 'cover'; s.meta.kind = 'bilibili_cover'; },
    s => { s.bvid = other; }, s => { s.fallbackReason = secret; },
    s => { s.buffer = null; }, s => { s.buffer.fill(0); },
    s => { s.buffer[s.buffer.length - 1] = 0; },
    s => { const p = s.buffer.indexOf(Buffer.from([255,192])); assert.notEqual(p,-1); s.buffer.writeUInt16BE(1281,p+7); },
    s => { s.buffer = Buffer.alloc(6 * 1024 * 1024 + 1); s.meta.bytes = s.buffer.length; }
  ];
  for (const mutate of bad) {
    const snap = fixture();
    mutate(snap);
    const api = createVideoEvidence({ capture: () => snap, inspect() { calls++; } });
    assert.equal((await api.watch(request)).kind, 'unavailable');
  }
  assert.equal(calls, 0);
});

test('deadline rejects late capture without consuming a second media slot or invoking inspection', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ready = Promise.withResolvers(), gate = Promise.withResolvers();
  let count = 0;
  const api = createVideoEvidence({ timeoutMs: 200,
    capture({signal}) { ready.resolve(signal); return gate.promise; }, inspect() { count++; } });
  const result = api.watch(request);
  const signal = await ready.promise;
  t.mock.timers.tick(200);
  assert.equal((await result).kind, 'unavailable');
  assert.equal(signal.aborted, true);
  assert.equal(mediaBudgetStats().active, 1);
  gate.resolve(fixture());
  await setImmediate();
  assert.equal(mediaBudgetStats().active, 0);
  assert.equal(count, 0);
  assert.equal(api.stats().timeout, 1);
  assert.equal(api.stats().frame, 0);
});

test('abort during inspection wipes pixels before callback returns and drops late success', async () => {
  const ready = Promise.withResolvers(), gate = Promise.withResolvers(), ctl = new AbortController();
  const api = createVideoEvidence({ capture: () => fixture(),
    inspect(args) { ready.resolve(args); return gate.promise; } });
  const result = api.watch({ ...request, signal:ctl.signal });
  const {buffer,signal} = await ready.promise;
  ctl.abort(secret);
  assert.ok(signal.aborted && buffer.every(n => !n));
  assert.equal((await result).kind, 'unavailable');
  gate.resolve(true);
  await setImmediate();
  assert.equal(api.stats().cancelled, 1);
  assert.equal(api.stats().inspected, 0);
  assert.equal(mediaBudgetStats().active, 0);
});

test('provider error content stays private and does not trigger automatic retries', async () => {
  let calls = 0;
  const api = createVideoEvidence({ capture() { calls++; throw new Error(secret); } });
  const out = await api.watch(request);
  assert.equal(out.kind, 'unavailable');
  assert.equal(api.stats().failed, 1);
  assert.equal(calls, 1);
  assert.doesNotMatch(JSON.stringify([out,api.stats()]), /IGNORE|sentinel|https/);
});

test('shared two-slot budget, queued withdrawal and media service shutdown', async () => {
  const ready = Promise.withResolvers();
  let calls = 0;
  const api = createVideoEvidence({ capture: ({signal}) => new Promise(resolve => {
    if (++calls === 2) ready.resolve();
    signal.addEventListener('abort', () => resolve(fixture()), { once:true });
  }) });
  const active = [api.watch(request), api.watch(request)];
  await ready.promise;
  const ctl = new AbortController();
  const queued = api.watch({ ...request, signal:ctl.signal });
  assert.equal(mediaBudgetStats().queued, 1);
  ctl.abort();
  assert.equal((await queued).kind, 'unavailable');
  const intake = closeMediaIntake();
  try {
    intake.cancel();
    for (const out of await Promise.all(active)) assert.equal(out.kind, 'unavailable');
    await Promise.allSettled(intake.pending());
    assert.equal(mediaBudgetStats().active, 0);
    assert.equal(mediaBudgetStats().queued, 0);
    assert.equal(calls, 2);
    assert.equal(api.stats().cancelled, 3);
  } finally { openMediaIntake(); }
});
