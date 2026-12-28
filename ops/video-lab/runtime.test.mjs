import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { setImmediate } from 'node:timers/promises';
import { createVideoRuntime } from './runtime.mjs';
import { createBilibiliCapture, claimClip } from './capture.mjs';
import { createVideoEvidence } from './evidence.mjs';
import { mediaBudgetStats } from '../../app/src/core/media-budget.js';

const bvid='BVv000123456', secret='fixture-title-not-for-transport';
function film(sound) {
  return execFileSync('/usr/bin/ffmpeg',[
    '-nostdin','-v','error','-f','lavfi','-i','testsrc2=size=352x216:r=10:d=3',
    ...(sound?['-f','lavfi','-i','anullsrc=cl=mono:r=16000:d=3','-c:a','aac']:[]),
    '-metadata','title='+secret,'-c:v','libx264','-threads','1','-g','16',
    '-movflags','+frag_keyframe+empty_moov+default_base_moof','-f','mp4','pipe:1'
  ],{timeout:5000});
}
const av=film(true), silent=film(false);
const url='https://v.bilivideo.com/media.mp4?tag='+secret;
function setup(t, overrides={}, media=av, info={}) {
  const ctrl=new AbortController();
  const entries=[],consumed=[];
  let original;
  function consume(packet){consumed.push(packet);return true;}
  const fetchBinary=async (href,cap,signal,{reserveBytes})=>{
    const payload=href.includes('/view?')?{bvid,cid:4,duration:3,title:secret,...info}
      :href.includes('/playurl?')?{cid:4,bvid,durl:[{size:media.length,url}]}:null;
    const buffer=payload?Buffer.from(JSON.stringify({code:0,data:payload})):Buffer.from(media);
    if(!payload)original=buffer;
    reserveBytes(buffer.length);
    return {buffer};
  };
  const defaults={enabled:true,automatic:true,autoVideo:true,signal:ctrl.signal,fetchBinary,
    canRun:()=>true,isIdle:()=>true,nextRecommendation:()=>({bvid}),
    requestFrame:()=>false,recommendationFrame:()=>true,
    requestObservation:consume,recommendationObservation:consume,
    readVideo:async packet=>{
      entries.push({packet,active:mediaBudgetStats().active,clean:!packet.buffer.includes(secret),
        video:packet.buffer.toString('latin1',4,8)==='ftyp'});
      return secret;
    }};
  const rt=createVideoRuntime({...defaults,...overrides});
  t.after(()=>rt.stop());
  const scope={owner:secret};
  const request=(signal=ctrl.signal)=>rt.request({scope,input:bvid,signal});
  return {request,scope,entries,consumed,original:()=>original,rt,ctrl,fetchBinary};
}
for(const [name,movie,audio] of [['audio',av,true],['silent',silent,false]]) {
  test('one native '+name+' request, cleaned, bounded and projected without text',async t=>{
    const f=setup(t,{},movie);
    const out=await f.request();
    assert.equal(out.kind,'video');
    assert.equal(out.evidence.audioTrack,audio);
    assert.equal(out.evidence.complete,false);
    assert.equal(out.evidence.inspected,true);
    assert.equal(out.evidence.heardClip,false);
    assert.equal(out.evidence.sampled,0);
    assert.equal(f.consumed[0].scope,f.scope);
    assert.equal(f.consumed[0].observation,secret);
    assert.equal(f.entries.length,1);
    const [{packet,active,clean,video}]=f.entries;
    assert.equal(active,0);
    assert.ok(clean&&video);
    assert.deepEqual(Object.keys(packet).sort(),['buffer','signal']);
    assert.ok(packet.buffer.every(x=>!x)&&f.original().every(x=>!x));
    assert.ok(!JSON.stringify([out,f.rt.stats()]).includes(secret));
    assert.equal((await f.request()).status,'seen');
    assert.equal((await f.rt.tick()).kind,'video');
    assert.equal(f.entries.length,2);
    assert.deepEqual(Object.keys(f.consumed[1]).sort(),['observation','signal']);
    assert.equal(f.rt.stats().queue.video,2);
    assert.equal(f.rt.stats().capture.video,2);
  });
}
test('recommendations require separate native consent; a frame is still a frame',async t=>{
  const f=setup(t,{autoVideo:false});
  assert.equal((await f.rt.tick()).kind,'frame');
  assert.equal(f.entries.length,0);
  assert.equal((await f.request()).kind,'video');
  assert.equal(f.entries.length,1);
});
test('one-time clip handoff cannot be forged, replayed or moved to another BV',async t=>{
  const f=setup(t);
  const capture=createBilibiliCapture({enabled:true,fetchBinary:f.fetchBinary});
  const result=await capture({input:bvid,mode:'video'});
  assert.deepEqual(Object.keys(result),['actualMode']);
  assert.equal(claimClip({...result},bvid),null);
  assert.equal(claimClip(result,'BVv000123457'),null);
  assert.equal(claimClip(result,bvid),null);
  const api=createVideoEvidence({capture:()=>({actualMode:'video',buffer:av}),wantsVideo:()=>true,
    inspectVideo:()=>{throw Error('unexpected');}});
  assert.equal((await api.watch({source:'bilibili',bvid})).kind,'unavailable');
  assert.equal(api.stats().rejected,1);
});
test('paywall, false duration and malformed video never reach the native observer',async t=>{
  for(const [media,info] of [[av,{rights:{pay:1}}],[silent,{duration:15}],[av.subarray(0,100),{}]]) {
    const f=setup(t,{},media,info);
    assert.notEqual((await f.request()).kind,'video');
    assert.equal(f.entries.length,0);
    assert.equal(f.consumed.length,0);
  }
});
test('failure after a model call never becomes a second paid frame or seen item',async t=>{
  let attempts=0,frames=0;
  const f=setup(t,{readVideo:()=>{attempts++;throw new Error(secret);},requestFrame:()=>{frames++;return true;}});
  assert.deepEqual(await f.request(),{status:'unavailable'});
  assert.equal((await f.request()).status,'cooldown');
  assert.equal(f.consumed.length,0);
  assert.equal(attempts,1);assert.equal(frames,0);
});
for(const stop of ['abort','shutdown','occupy']){
  test('late observer ignored after '+stop,async t=>{
    const before=Promise.withResolvers(),release=Promise.withResolvers(),ctrl=new AbortController();
    let idle=true;
    const f=setup(t,{isIdle:()=>idle,readVideo:async packet=>{before.resolve(packet);return release.promise;}});
    const pending=stop==='occupy'?f.rt.tick():f.request(ctrl.signal);
    const packet=await before.promise;
    if(stop==='abort')ctrl.abort();
    else if(stop==='shutdown')f.ctrl.abort();
    else idle=false;
    if(stop!=='occupy'){
      assert.equal(packet.signal.aborted,true);
      assert.ok(packet.buffer.every(x=>!x));
    }
    release.resolve(secret);
    assert.notEqual((await pending).status,'ok');
    await setImmediate();
    assert.ok(packet.buffer.every(x=>!x));
    assert.equal(f.consumed.length,0);
    assert.equal(f.rt.stats().queue.video,0);
  });
}
test('manual preemption waits for running observer cleanup and drops old result',async t=>{
  const before=Promise.withResolvers(),release=Promise.withResolvers();
  let calls=0;
  const f=setup(t,{readVideo:async packet=>{
    if(++calls===1){before.resolve(packet);await release.promise;}
    return secret;
  }});
  const auto=f.rt.tick();
  const pkt=await before.promise;
  const manual=f.request();
  await setImmediate();
  assert.ok(pkt.signal.aborted, JSON.stringify(f.rt.stats()));
  assert.equal((await auto).status,'occupied');
  assert.equal(calls,1);
  assert.equal(f.rt.stats().queue.waiting,1);
  release.resolve();
  assert.equal((await manual).kind,'video');
  assert.equal(f.consumed.length,1);
  assert.equal(f.consumed[0].scope,f.scope);
});

test('bandwidth adaptation is independently gated and never changes an explicit request',async t=>{
  const big=execFileSync('/usr/bin/ffmpeg',[
    '-nostdin','-v','error','-f','lavfi','-i','testsrc2=size=640x360:r=24:d=6',
    '-f','lavfi','-i','anullsrc=cl=mono:r=16000:d=6',
    '-c:v','libx264','-threads','1','-preset','ultrafast','-crf','18','-g','24','-c:a','aac',
    '-movflags','+frag_keyframe+empty_moov+default_base_moof','-f','mp4','pipe:1'
  ],{timeout:7000,maxBuffer:5*1024*1024});
  assert.ok(big.length>1024*1024);
  assert.throws(()=>setup(t,{autoVideo:false,compactAuto:true}));
  const f=setup(t,{compactAuto:true},big,{duration:6});
  const auto=await f.rt.tick();
  assert.equal(auto.evidence.compact,true);
  assert.equal(auto.evidence.audioTrack,true);
  assert.ok(f.entries[0].packet.buffer.length<=1024*1024);
  const request=await f.request();
  assert.equal(request.evidence.compact,false);
  assert.equal(request.evidence.audioTrack,true);
  assert.ok(f.entries[1].packet.buffer.length>1024*1024);
});
test('declined or empty response cannot mark a video inspected',async t=>{
  for(const overrides of [{requestObservation:()=>false},{readVideo:()=>''},{readVideo:()=>'x'.repeat(2049)}]){
    const f=setup(t,overrides);
    assert.equal((await f.request()).status,'unavailable');
    assert.equal(f.rt.stats().queue.video,0);
    assert.equal(f.consumed.length,0);
  }
});
