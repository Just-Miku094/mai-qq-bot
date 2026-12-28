import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { promises as dns } from 'node:dns';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { canonicalRedirect, fetchClip } from '../src/video/capture.js';
import { mediaBudgetStats } from '../src/core/media-budget.js';

const MiB = 1024 * 1024;
const bv = 'BV1ab2C3d4EF';
const short = 'https://b23.tv/tesT123';
const url = 'https://www.bilibili.com/video/' + bv;
const cdn = 'https://fixture.bilivideo.cn/clip.mp4';
const marker = 'TEST_VIDEO_NOT_FORWARDED';
const view = { bvid:bv, cid:123, state:0, duration:3 };
const play = { bvid:bv, cid:123, durl:[{url:cdn,order:1}] };
const json = data => Buffer.from(JSON.stringify({code:0, data}));
const unavailable = { reason:'unavailable' };

let clip;
function fixture() {
  if (!clip) {
    const result = spawnSync('/usr/bin/ffmpeg', [
      '-nostdin','-v','error','-f','lavfi','-i','testsrc2=size=160x96:r=8:d=3',
      '-f','lavfi','-i','anullsrc=cl=mono:r=16000:d=3','-threads','1',
      '-metadata','title='+marker,'-c:v','libx264','-c:a','aac','-g','12',
      '-movflags','+frag_keyframe+empty_moov+default_base_moof','-f','mp4','pipe:1'
    ], { timeout:5000, maxBuffer:MiB });
    assert.equal(result.status,0,result.stderr?.toString());
    clip = result.stdout;
    assert.ok(clip.includes(marker));
  }
  return Buffer.from(clip);
}

function rig(overrides={}) {
  const calls = [];
  async function fetchBinary(address,limit,signal,{headers,short:hop,reserveBytes}) {
    const stage = hop ? 'short' : address.includes('/view?') ? 'view'
      : address.includes('/playurl?') ? 'play' : 'media';
    calls.push({stage,address,limit,signal,headers});
    if (Object.hasOwn(overrides,stage)) return overrides[stage]({signal,limit,reserveBytes});
    if (hop) return {location:url};
    if (stage==='view') return {buffer:json(view)};
    if (stage==='play') return {buffer:json(play)};
    return {buffer:fixture()};
  }
  return {
    calls, stages:()=>calls.map(c=>c.stage),
    run:(args={})=>fetchClip({input:bv,...args,fetchBinary})
  };
}
const payload = data => () => ({buffer:json(data)});

test('only a canonical BV survives one short hop, and only sanitized native MP4 survives capture',async () => {
  const bytes = fixture();
  const f = rig({
    short:()=>({location:url+'/?p=1&share_medium=android&access_key='+marker+'&cookie='+marker}),
    view:payload({...view,title:marker,desc:marker,pages:[{cid:123,page:1,duration:3}]}),
    play:payload({...play,durl:[{url:cdn,size:bytes.length}]}),
    media:()=>({buffer:bytes})
  });
  const result = await f.run({input:short});
  assert.deepEqual(f.stages(),['short','view','play','media']);
  assert.deepEqual(f.calls.map(c=>c.limit),[0,512*1024,128*1024,5*MiB]);
  assert.deepEqual(f.calls.map(c=>c.address),[
    short,'https://api.bilibili.com/x/web-interface/view?bvid='+bv,
    'https://api.bilibili.com/x/player/playurl?bvid='+bv+'&cid=123&qn=16&fnval=1&platform=html5',cdn
  ]);
  for (const {stage,headers,signal} of f.calls) {
    assert.equal(headers.Referer,stage==='short'?undefined:url+'/');
    assert.doesNotMatch(JSON.stringify(headers),/cookie|authorization|access_key/i);
    assert.ok(signal instanceof AbortSignal);
  }
  assert.equal(JSON.stringify(f.calls).includes(marker),false);
  assert.deepEqual(Object.keys(result).sort(),['audio','buffer','duration']);
  assert.equal(result.buffer.toString('latin1',4,8),'ftyp');
  assert.ok(result.duration>=3 && result.duration<4);
  assert.equal(result.audio,true);
  assert.equal(result.buffer.includes(marker),false);
  assert.ok(bytes.every(n=>n===0));
  result.buffer.fill(0);
});

test('reject raw inputs and noncanonical or chained redirects before any follow-up',async () => {
  for (const input of [null,url,bv+'?p=2',short+'/',short+'?id=1',short+'#x',
    'https://b23.tv/abc','https://b23.tv/'+'x'.repeat(33),'https://b23.tv.example/tesT123']) {
    const f = rig();
    assert.deepEqual(await f.run({input}),unavailable);
    assert.deepEqual(f.calls,[]);
  }
  for (const location of [undefined,short,'//www.bilibili.com/video/'+bv,url+'#a',url+'?p=2',
    url+'?p=1&%70=3',url+'?P=01',url+'/part',url+'?a=1;P=2',url+' '+'test',
    url+'?a='+'x'.repeat(4096),url.replace('www.','user@www.'),
    url.replace('.com/','.com:443/'),url.replace('.com/','.com.example/'),
    'https://127.0.0.1/video/'+bv]) {
    assert.throws(()=>canonicalRedirect(location));
    const f = rig({short:()=>({location})});
    assert.deepEqual(await f.run({input:short}),unavailable);
    assert.deepEqual(f.stages(),['short']);
  }
  assert.equal(canonicalRedirect(url.replace('https://www.','http://m.')+'?p=1'),bv);
});

test('duration and byte ceilings stop at metadata, playback, or stream boundaries',async () => {
  for (const duration of [121,3600,86400]) {
    const f = rig({view:payload({...view,duration})});
    assert.deepEqual(await f.run(),{reason:'too_long'});
    assert.deepEqual(f.stages(),['view']);
  }
  const heavy = rig({view:payload({...view,duration:120}),
    play:payload({...play,durl:[{url:cdn,size:5*MiB+1}]})});
  assert.deepEqual(await heavy.run(),{reason:'too_large'});
  assert.deepEqual(heavy.stages(),['view','play']);
  for (const stage of ['view','play','media']) {
    for (const mode of ['oversize','reserve','empty','error']) {
      let budgetRejected=false;
      const f = rig({[stage]:({limit,reserveBytes})=>{
        if (mode==='error') throw new Error(marker);
        if (mode==='reserve') {
          try { reserveBytes(limit+1); }
          catch (error) { budgetRejected=true; throw error; }
        }
        const buffer=Buffer.alloc(mode==='empty'?0:limit+1,32);
        if (stage!=='media' && buffer.length) json(stage==='view'?view:play).copy(buffer);
        return {buffer};
      }});
      assert.deepEqual(await f.run(),unavailable);
      assert.equal(f.stages().at(-1),stage);
      assert.equal(budgetRejected,mode==='reserve');
    }
  }
});

test('blocked, redirected, paid, preview and mismatched identities never reach the CDN',async () => {
  const paid = [{need_buy:true},{is_preview:1},{is_drm:1},{bvid:'BVxxxxxxxxxx'}];
  for (const patch of [...paid,{redirect_url:marker},{state:-1},{cid:0},{cid:1.5},
    {duration:1},{duration:'3'},{duration:86401},{videos:2},{pages:[{page:2,cid:123}]},
    {pages:[{page:1,cid:456}]},
    ...['pay','arc_pay','ugc_pay','is_stein_gate'].map(k=>({rights:{[k]:1}}))]) {
    const f = rig({view:payload({...view,...patch})});
    assert.deepEqual(await f.run(),unavailable);
    assert.deepEqual(f.stages(),['view']);
  }
  for (const patch of [...paid,{cid:456},{durl:[]},{durl:[{url:cdn},{url:cdn}]},
    {durl:[{url:cdn,order:2}]},{durl:[{url:cdn,size:31}]}]) {
    const f = rig({play:payload({...play,...patch})});
    assert.deepEqual(await f.run(),unavailable);
    assert.deepEqual(f.stages(),['view','play']);
  }
  for (const stage of ['view','play']) {
    for (const data of ['{','null',JSON.stringify({code:403,data:stage==='view'?view:play})]) {
      const f = rig({[stage]:()=>({buffer:Buffer.from(data)})});
      assert.deepEqual(await f.run(),unavailable);
      assert.equal(f.stages().at(-1),stage);
    }
  }
});

test('CDN domain, transport, format and actual duration cannot be supplied by a false metadata claim',async () => {
  for (const address of ['file:///test','data:video/mp4,AAAA','https://127.0.0.1/clip.mp4',
    cdn.replace('fixture.','user@fixture.'),cdn.replace('.cn/','.cn:443/'),
    cdn.replace('.cn/','.cn.invalid/'),cdn.replace('fixture.','evil-'),
    cdn.replace('fixture.','-abc.'),cdn+'#foo',cdn+'\\a',cdn+'?v='+'x'.repeat(4096)]) {
    const f = rig({play:payload({...play,durl:[{url:address}]})});
    assert.deepEqual(await f.run(),unavailable);
    assert.deepEqual(f.stages(),['view','play']);
  }
  for (const reason of ['truncated','bad','duration']) {
    const bytes = reason==='bad' ? Buffer.alloc(48,5) : fixture();
    const size = bytes.length + Number(reason==='truncated');
    const f = rig({view:payload({...view,duration:reason==='duration'?20:3}),
      play:payload({...play,durl:[{url:'//static.bilivideo.com/v.mp4',size}]}),
      media:()=>({buffer:bytes})});
    assert.deepEqual(await f.run(),unavailable);
    assert.equal(f.calls.at(-1).address,'https://static.bilivideo.com/v.mp4');
    assert.ok(bytes.every(n=>n===0));
  }
});

test('recall before admission, at every upstream stage and after a late return releases the budget',async () => {
  const reason = Object.assign(new Error(marker),{code:'DELIVERY_CANCELLED'});
  const early=rig();
  await assert.rejects(early.run({signal:AbortSignal.abort(reason)}),error=>error===reason);
  assert.deepEqual(early.calls,[]);
  for (const stage of ['short','view','play','media']) {
    const control = new AbortController();
    const f = rig({[stage]:({signal})=>new Promise((resolve,reject)=>{
      signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
      control.abort(reason);
    })});
    await assert.rejects(f.run({input:short,signal:control.signal}),error=>error===reason);
    assert.equal(f.stages().at(-1),stage);
    assert.equal(f.calls.at(-1).signal.aborted,true);
  }
  const late = new AbortController();
  const ignored = rig({media:()=>{
    late.abort(reason);
    return {buffer:fixture()};
  }});
  await assert.rejects(ignored.run({signal:late.signal}),error=>error===reason);
  assert.deepEqual(ignored.stages(),['view','play','media']);
  for (const completed of [0,1,2,3,4]) {
    const f = rig();
    const check = ()=>{ if (f.calls.length>=completed) throw reason; };
    assert.deepEqual(await f.run({input:short,check}),unavailable);
    assert.equal(f.calls.length,completed);
  }
  const {active,queued,reservedBytes} = mediaBudgetStats();
  assert.deepEqual({active,queued,reservedBytes},{active:0,queued:0,reservedBytes:0});
});

// Exercise the real single-hop adapter. Both DNS and HTTPS are replaced before
// using the default transport. No listener, external lookup or socket is needed.
function transport(t) {
  const state = {addresses:['8.8.8.8'],requests:[],lookups:[],responses:[]};
  t.mock.method(dns,'lookup',async hostname=>{
    state.lookups.push(hostname);
    return state.addresses.map(address=>({address}));
  });
  t.mock.method(https,'request',(options,callback)=>{
    state.requests.push(options);
    const req = new EventEmitter();
    req.end = ()=>{
      const {code=200,headers={},chunks=[],complete=true} = state.responses.shift() ?? {code:503};
      const response = Object.assign(Readable.from(chunks),{statusCode:code,headers,complete});
      callback(response);
    };
    return req;
  });
  return state;
}

test('pinned HTTPS rejects any mixed private or invalid DNS result before opening a connection',async t=>{
  const f = transport(t);
  for (const address of ['127.0.0.1','10.0.0.1','192.168.0.1','::1','::ffff:127.0.0.1',
    '192.0.2.1','203.0.113.5','2001:db8::7','2002:101::1','fc00::1','not-an-ip']) {
    f.addresses = ['8.8.8.8',address];
    assert.deepEqual(await fetchClip({input:bv}),unavailable);
    assert.equal(f.requests.length,0,address);
  }
  assert.ok(f.lookups.length>0);
});

test('transport pins the hostname and TLS target, discards share fields and refuses redirects after the first hop',async t=>{
  const f = transport(t);
  f.responses.push(
    {code:302,headers:{location:url+'?share_session_id='+marker,'set-cookie':marker}},
    {chunks:[json(view)]},
    {chunks:[json(play)]},
    {code:302,headers:{location:'https://invalid.example/'+marker}}
  );
  assert.deepEqual(await fetchClip({input:short}),unavailable);
  assert.deepEqual(f.lookups,['b23.tv','api.bilibili.com','api.bilibili.com','fixture.bilivideo.cn']);
  assert.deepEqual(f.requests.map(r=>r.servername),f.lookups);
  for (const r of f.requests) {
    assert.equal(r.hostname,'8.8.8.8');
    assert.equal(r.port,443);
    assert.equal(r.headers.host,r.servername);
    assert.equal(r.rejectUnauthorized,true);
    assert.equal(r.agent,false);
    assert.equal(JSON.stringify(r).includes(marker),false);
  }
});

test('transport refuses unsupported encoding, inconsistent lengths, over-limit bodies and truncated metadata',async t=>{
  const f = transport(t);
  const payload = json({...view,duration:121});
  for (const patch of [
    {headers:{'content-encoding':'gzip'}},{headers:{'content-length':String(payload.length+1)}},
    {headers:{'content-length':String(payload.length-1)}},{headers:{'content-length':String(512*1024+1)}},
    {code:429},{complete:false},{chunks:[payload,Buffer.alloc(512*1024,32)]}
  ]) {
    f.responses.push({chunks:[payload],...patch});
    assert.deepEqual(await fetchClip({input:bv}),unavailable);
  }
  f.responses.push({chunks:[payload],headers:{'content-length':String(payload.length)}});
  assert.deepEqual(await fetchClip({input:bv}),{reason:'too_long'});
});
