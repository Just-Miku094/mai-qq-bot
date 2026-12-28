import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import {createWatchLane} from './priority.mjs';
import {createIdleBudget} from './budget.mjs';
import {createIdleViewing} from './idle.mjs';

const id='BVvg0000ab12';
const secret='body-canary-01234';
function mock(custom={}) {
  const ctrl=new AbortController(), calls=[];
  const cfg={enabled:true,authorized:true,idle:true,permitted:true,fresh:true,
    draining:false,generation:1,signal:ctrl.signal};
  const bytes=Buffer.alloc(88,55);
  bytes.write('ftyp',4);
  const lane=createWatchLane();
  const budget={reserve:()=>{calls.push('book');return {status:'ok',ticket:{}};},
    claim:(_,bv)=>{assert.equal(bv,id);calls.push('claim');return 'ok';}};
  const base={state:()=>({...cfg}),lane,budget,
    async recommend(args){
      calls.push('source');
      assert.deepEqual(Object.keys(args),['signal']);
      return {status:'ok',bvid:id,title:secret,url:secret,cookie:secret};
    },
    async capture(args){
      calls.push('capture');args.check();assert.equal(args.input,id);
      assert.deepEqual(Object.keys(args).sort(),['check','input','signal']);
      return {buffer:bytes};
    },
    async observe(args){
      calls.push('observe');assert.deepEqual(Object.keys(args).sort(),['buffer','signal']);
      assert.equal(args.buffer,bytes);return secret;
    }};
  const host=createIdleViewing({...base,...custom});
  return {ctrl,calls,cfg,bytes,lane,host,base};
}
test('nothing runs on import or without a complete active authorization snapshot',async()=>{
  assert.equal((await createIdleViewing().tick()).status,'inactive');
  for(const field of ['enabled','authorized','permitted','fresh','idle','draining','generation','signal']){
    const f=mock();delete f.cfg[field];
    assert.equal((await f.host.tick()).status,'inactive');
    assert.equal(f.calls.length,0);
  }
  const f=mock();f.ctrl.abort();
  assert.equal((await f.host.tick()).status,'inactive');
  assert.deepEqual(f.calls,[]);
});
test('source gets no conversation, credentials or search intent, model gets only media and signal',async()=>{
  const f=mock();
  const out=await f.host.tick();
  assert.deepEqual(f.calls,['book','source','claim','capture','observe']);
  assert.deepEqual(out,{status:'observed'});
  assert.deepEqual(f.host.stats().counts,{observed:1});
  for(const value of [secret,id])assert.ok(!JSON.stringify([out,f.host.stats()]).includes(value));
  assert.ok(f.bytes.every(n=>!n));
});
test('credentials lost, platform challenge, quota or usage failure cannot trigger retries',async()=>{
  for(const reason of ['auth','rate','challenge','accounting','paused']){
    const f=mock({recommend:async()=>({status:reason,bvid:id})});
    assert.equal((await f.host.tick()).status,'unavailable');
    assert.equal((await f.host.tick()).status,'inactive');
    assert.ok(f.host.stats().held);
    assert.deepEqual(f.calls,['book']);
  }
});
test('malformed or missing result cannot fall back to another source',async()=>{
  for(const item of [null,{bvid:id},{status:'ok',bvid:'https://example.invalid/'},{status:'empty'}]){
    const f=mock({recommend:async()=>item});
    assert.notEqual((await f.host.tick()).status,'observed');
    assert.deepEqual(f.calls,['book']);
  }
});
test('another account or a newly busy host invalidates work before any observation',async()=>{
  for(const patch of [{generation:2},{idle:false},{permitted:false},{signal:new AbortController().signal}]){
    const f=mock({async capture(){Object.assign(f.cfg,patch);return {buffer:f.bytes};}});
    assert.equal((await f.host.tick()).status,'unavailable');
    assert.deepEqual(f.calls,['book','source','claim']);
    assert.ok(f.bytes.every(b=>b===0));
  }
});
test('foreground preemption waits for late receipt and source wipe, never books against an active user',async()=>{
  const wait=Promise.withResolvers(),entered=Promise.withResolvers();
  const f=mock({async observe({signal}){entered.resolve(signal);await wait.promise;return secret;}});
  const pending=f.host.tick();const active=await entered.promise;
  const next=f.lane.foreground(new AbortController().signal,async()=>{
    assert.ok(f.bytes.every(b=>!b));
    assert.equal((await f.host.tick()).status,'busy');
    return 'sent';
  });
  assert.ok(active.aborted);wait.resolve();
  assert.equal((await pending).status,'preempted');
  assert.deepEqual(await next,{status:'ok',value:'sent'});
  assert.equal(f.calls.filter(c=>c==='book').length,1);
});
test('deadline leaves physical lane busy while the source ignores cancellation', async()=>{
  const entered=Promise.withResolvers(), wait=Promise.withResolvers();
  const f=mock({deadlineMs:40,async recommend(){entered.resolve();await wait.promise;return {status:'ok',bvid:id};}});
  const tick=f.host.tick();await entered.promise;
  const guard=setTimeout(()=>wait.resolve(),3000);
  try {
    assert.equal((await tick).status,'timeout');
    assert.equal(f.lane.stats().active,'background');
    wait.resolve();await f.host.stop();
    assert.equal(f.lane.stats().active,'idle');
    assert.deepEqual(f.calls,['book']);
  }finally{clearTimeout(guard);}
});
test('shutdown silences a late result, wipes the buffer and rejects new work',async()=>{
  const latch=Promise.withResolvers(),entered=Promise.withResolvers();
  const f=mock({async observe(){entered.resolve();await latch.promise;return secret;}});
  const run=f.host.tick();await entered.promise;
  const drain=f.host.stop();latch.resolve();await drain;
  assert.equal((await run).status,'stopped');
  assert.ok(f.bytes.every(b=>!b));
  assert.equal((await f.host.tick()).status,'stopped');
  assert.deepEqual(f.calls,['book','source','claim','capture']);
});
test('restart keeps both chances spent even when one recommendation repeats',async t=>{
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'idle-test-'));
  t.after(()=>fs.rmSync(dataDir,{recursive:true,force:true}));
  let time=Date.UTC(2026,11,1);
  const build=()=>mock({budget:createIdleBudget({dataDir,now:()=>time})});
  assert.equal((await build().host.tick()).status,'observed');
  time+=3599999;
  const waiting=build();
  assert.equal((await waiting.host.tick()).status,'cooldown');assert.deepEqual(waiting.calls,[]);
  time++;
  const same=build();
  assert.equal((await same.host.tick()).status,'seen');assert.deepEqual(same.calls,['source']);
  time+=3600000;
  assert.equal((await build().host.tick()).status,'budget');
  time+=22*3600000;
  assert.equal((await build().host.tick()).status,'observed');
});
test('an upstream limit signalled during cleanup still suspends further polling',async()=>{
  for (const err of [{status:429},{status:403},{code:'ACP_VERIFICATION_REQUIRED'},{code:'ACP_RATE_LIMITED'}]){
    const f=mock({observe:async()=>{throw Object.assign(new Error(secret),err);}});
    assert.equal((await f.host.tick()).status,'unavailable');
    assert.ok(f.bytes.every(b=>!b));
    assert.equal((await f.host.tick()).status,'inactive');
    assert.ok(f.host.stats().held);
    assert.ok(!JSON.stringify(f.host.stats()).includes(secret));
  }
});
test('leaving the active window aborts the request through a new signal with no identity',async()=>{
  const source=Promise.withResolvers();
  const f=mock({recommend:async ({signal})=>{
    source.resolve(signal);
    await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
    return {status:'ok',bvid:id};
  }});
  const work=f.host.tick();
  const active=await source.promise;
  f.ctrl.abort(new Error(secret));
  assert.equal((await work).status,'cancelled');
  await f.host.stop();
  assert.ok(active.aborted);
  assert.ok(!String(active.reason).includes(secret));
  assert.deepEqual(f.calls,['book']);
});
