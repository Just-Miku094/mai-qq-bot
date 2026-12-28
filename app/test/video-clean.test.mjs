import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { cleanVideo } from '../src/video/clean-video.js';

const marker = 'CLEAN_VIDEO_PRIVATE_TEST_TAG';
function ffmpeg(args, input) {
  const child = spawnSync('/usr/bin/ffmpeg',['-nostdin','-v','error',...args],{
    input, timeout:5000, maxBuffer:1024 * 1024
  });
  assert.equal(child.status,0,child.stderr?.toString('utf8'));
  return child.stdout;
}

function fixture({audio = true, extraAudio = false, duration = 3, codec = 'libx264'} = {}) {
  return ffmpeg([
    '-f','lavfi','-i',(duration > 30 ? 'color' : 'testsrc2') + '=size=160x96:r=8:d=' + duration,
    ...(audio ? ['-f','lavfi','-i','anullsrc=cl=mono:r=16000:d=' + duration] : []),
    '-map','0:v:0',...(audio ? ['-map','1:a:0'] : []),...(extraAudio ? ['-map','1:a:0'] : []),
    '-metadata','title=' + marker,'-metadata:s:v','handler_name=' + marker,
    ...(audio ? ['-metadata:s:a','handler_name=' + marker] : []),
    '-c:v',codec,'-threads','1','-g','16','-c:a','aac',
    '-movflags','+frag_keyframe+empty_moov+default_base_moof','-f','mp4','pipe:1'
  ]);
}

function payload(input) {
  return ffmpeg(['-protocol_whitelist','pipe','-f','mov','-i','pipe:0','-map','0:v','-map','0:a?',
    '-c','copy','-f','streamhash','-hash','sha256','pipe:1'], input).toString();
}

for (const audio of [false,true]) {
  test('in-memory remux strips tags while preserving original packets, audio=' + audio, async () => {
    const input = fixture({audio});
    const original = Buffer.from(input);
    assert.ok(input.includes(marker));
    const result = await cleanVideo(input,new AbortController().signal);
    assert.deepEqual(input,original);
    assert.equal(result.buffer.includes(marker),false);
    assert.equal(result.audio,audio);
    assert.ok(result.duration >= 3 && result.duration < 4);
    assert.equal(payload(result.buffer),payload(input));
    assert.deepEqual(Object.keys(result).sort(),['audio','buffer','duration']);
  });
}

test('reject unrelated bytes, over-budget input, truncation and extra tracks',async () => {
  const clip = fixture();
  for (const bad of [null,Buffer.alloc(10),Buffer.alloc(128),Buffer.alloc(5 * 1024 * 1024 + 1),
    clip.subarray(0,Math.trunc(clip.length * 0.65)),fixture({codec:'mpeg4'}),fixture({extraAudio:true})]) {
    await assert.rejects(cleanVideo(bad,new AbortController().signal));
  }
});

test('reject overlong fragmented video even when format.duration reports only a prefix',async () => {
  await assert.rejects(cleanVideo(fixture({duration:121,audio:false}),new AbortController().signal));
});

test('respect cancellation both before and while processing',async () => {
  const input = fixture();
  for (const early of [true,false]) {
    const controller = new AbortController();
    if (early) controller.abort();
    const work = cleanVideo(input,controller.signal);
    controller.abort();
    await assert.rejects(work,error => error === controller.signal.reason);
  }
});
