import test from 'node:test';
import assert from 'node:assert/strict';
import { createVideoPlayer } from './player.mjs';

const input = 'BVAB12345678';
const form = () => ({ input, signal: new AbortController().signal, scope: {} });
const fake = async url => {
  assert.equal(url, 'https://api.bilibili.com/x/web-interface/view?bvid=' + input);
  return { buffer:Buffer.from(JSON.stringify({code:0, data:{bvid:input,cid:7,duration:12,title:'hidden'}})) };
};
test('requires explicit opt-in separately for requests and recommendations', async () => {
  const player = createVideoPlayer({fetchBinary:fake});
  assert.equal((await player.request(form())).status, 'inactive');
  assert.throws(() => createVideoPlayer({enabled:true,automatic:true}));
  const manual = createVideoPlayer({enabled:true,fetchBinary:fake,level:'metadata'});
  assert.equal((await manual.tick()).status, 'inactive');
  assert.equal((await manual.request(form())).kind, 'metadata');
  assert.equal(manual.stats().queue.recommendations,0);
});
test('a passive recommendation source and an explicit URL stay separate', async () => {
  let idle = false, calls = 0;
  const player = createVideoPlayer({
    enabled:true, automatic:true, isIdle:() => idle, level:'metadata', fetchBinary:fake,
    nextRecommendation:() => { calls++; return { bvid: input, title:'hidden' }; }
  });
  assert.equal((await player.tick()).status,'occupied');
  const a = await player.request({...form(),input:'https://www.bilibili.com/video/'+input+'?from=hidden'});
  assert.equal(calls,0);
  idle = true;
  const b = await player.tick();
  assert.deepEqual(a,b);
  assert.equal(a.evidence.complete,false);
  assert.equal(calls,1);
  assert.equal(player.stats().queue.watches,2);
  assert.equal(JSON.stringify([player.stats(),a,b]).includes('hidden'),false);
  assert.equal(JSON.stringify(player.stats()).includes(input),false);
  player.stop();
  assert.equal((await player.request(form())).status,'stopped');
  assert.equal((await player.tick()).status,'stopped');
});
test('revoked recommendation never reaches transport', async () => {
  const ctrl = new AbortController();
  const p = createVideoPlayer({
    enabled:true, automatic:true, isIdle:()=>true, fetchBinary:fake,
    nextRecommendation:()=>{ ctrl.abort(); return {bvid:input}; }
  });
  assert.equal((await p.tick({signal:ctrl.signal})).status,'cancelled');
  assert.equal(p.stats().capture.calls,0);
});
