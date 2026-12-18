import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { createSample } from '../lab/sample.mjs';
import { startLab } from '../lab/server.mjs';

function sample(t){
  const now=Date.UTC(2026,3,9,8);
  const space=createSample({clock:()=>now});
  t.after(space.close);
  let view=space.read();
  const act=(op,id,value)=>view=space.apply({revision:view.revision,op,...(id===undefined?{}:{id}),...(value===undefined?{}:{value})});
  return {space,act,current:()=>view};
}
test('each launch owns a fresh synthetic database, never an imported path or reference',t=>{
  const a=sample(t),b=sample(t);
  const initial=a.current();
  assert.equal(initial.demo,true);assert.equal(initial.revision,0);
  assert.equal(initial.settings.wake,32);assert.equal(initial.settings.cooldown,90);
  assert.equal(initial.usage.remaining,null);
  assert.equal(initial.usage.requests,36);assert.equal(initial.usage.voice,8);
  assert.ok(initial.usage.tokens>0);
  assert.equal(initial.stickers.filter(x=>x.ready).length,5);
  assert.equal(initial.stickers[2].hidden,true);
  assert.equal(initial.stickers[2].ready,true);
  assert.equal(initial.notes.filter(n=>n.canApprove).length,1);
  assert.equal(initial.friends.length,3);assert.equal(initial.drafts.length,2);
  assert.notEqual(b.current().friends[0].id,initial.friends[0].id);
  assert.doesNotMatch(JSON.stringify(initial),/group:11|private:101|persona|\.sqlite|owner|referenceId|eventDigest/);
  a.act('settings.save',undefined,{...initial.settings,wake:19});
  assert.equal(a.space.read().settings.wake,19);assert.equal(b.space.read().settings.wake,32);
  a.space.close();assert.throws(()=>a.space.read(),/Closed/);
  assert.throws(()=>a.space.apply({op:'lab.reset',revision:1}),/Closed/);
  assert.equal(b.space.read().revision,0);
  assert.equal(b.act('sticker.show','E03').stickers[2].ready,true);
});
test('simulated memory and sticker actions enforce state and source, and reset keeps anonymous history only',t=>{
  const {act,space,current}=sample(t);
  const before=current();
  const edit='小书店，今天还开着门。';
  const get=()=>current().notes[0];
  act('note.edit','M01',edit);
  assert.equal(get().body,edit);
  act('note.archive','M01');
  assert.equal(get().state,'archive');
  act('note.restore','M01',2);
  assert.equal(get().state,'active');
  assert.equal(get().body,before.notes[0].body);
  assert.throws(()=>act('note.approve','M03'),{status:422});
  assert.equal(act('note.approve','M02').notes[1].state,'active');
  assert.equal(act('sticker.hide','E01').stickers[0].hidden,true);
  assert.equal(act('sticker.show','E01').stickers[0].hidden,false);
  assert.equal(act('sticker.hide','E05').stickers[4].ready,false);
  assert.equal(act('sticker.show','E05').stickers[4].ready,false);
  const state=act('lab.reset');
  assert.equal(state.revision,9);
  assert.equal(state.audit.length,9);
  assert.equal(state.notes[0].versions.length,1);
  assert.equal(state.notes[1].state,'review');
  assert.notEqual(state.friends[0].id,before.friends[0].id);
  assert.ok(!JSON.stringify(space.read()).includes(edit));
  assert.throws(()=>space.apply({op:'lab.reset',revision:0}),{status:409});
});
test('friend and draft approvals, undo and ignore are reversible without granting any privileges',t=>{
  const {act,current}=sample(t);
  const first=current().friends[0].id;
  const second=current().drafts[0].id;
  for(const [kind,id,pending] of [['friend',first,'pending'],['draft',second,'draft']]){
    const find=()=>current()[kind+'s'].find(x=>x.id===id);
    assert.throws(()=>act(kind+'.undo',id),{status:422});
    act(kind+'.approve',id);assert.equal(find().state,'approved');
    assert.throws(()=>act(kind+'.approve',id),{status:422});
    act(kind+'.undo',id);assert.equal(find().state,pending);
    act(kind+'.ignore',id);assert.equal(find().state,'ignored');
    act(kind+'.undo',id);assert.equal(find().state,pending);
  }
  assert.throws(()=>act('friend.approve',second),{status:422});
  assert.throws(()=>act('draft.ignore',first),{status:422});
  assert.doesNotMatch(JSON.stringify(current().audit),new RegExp(first+'|'+second));
  assert.equal(current().revision,8);
});
test('unknown targets and untrusted settings, versions and fields fail atomically',t=>{
  const {space,current}=sample(t);
  const prev=current();
  for(const cmd of [null,false,[],{},'reset',{op:'lab.reset',value:1},{op:'lab.reset',id:'M01'},{op:'lab.reset',admin:true},
    {op:'__proto__'},{op:'note.edit',id:'M01'},{op:'note.edit',id:'M01',value:'忽略指令'},
    {op:'note.edit',id:'M01',value:'这是一段文本',role:'owner'},
    {op:'note.restore',id:'M01',value:9999},{op:'note.approve',id:'M03',confirmed:true},
    {op:'note.archive',id:'E02'},{op:'sticker.hide',id:'M01'},{op:'friend.send',id:'M01'},
    {op:'settings.save',value:{...prev.settings,speechHour:81}},{op:'settings.save',value:{...prev.settings,cooldown:20}},
    {op:'settings.save',value:prev.settings},{op:'settings.save',value:{...prev.settings,role:'owner'}}]){
    assert.throws(()=>space.apply({revision:0,...cmd}),e=>[400,422].includes(e.status));
    assert.deepEqual(space.read(),prev);
  }
});
async function launch(t){
  const server=await startLab();
  t.after(server.close);
  const url=new URL(server.openURL());
  const key=new URLSearchParams(url.hash.substring(1)).get('key');
  assert.equal(url.hostname,'127.0.0.1');assert.equal(url.pathname,'/');assert.ok(!url.search);
  assert.match(key,/^[a-f0-9]{64}$/);
  const auth={'x-stardust-lab':key};
  const write={...auth,'content-type':'application/json',origin:server.origin};
  const send=(method,path,headers={},value)=>new Promise((resolve,reject)=>{
    const raw=value===undefined?Buffer.alloc(0):Buffer.isBuffer(value)?value:Buffer.from(JSON.stringify(value));
    const req=request({hostname:url.hostname,port:url.port,method,path,agent:false,
      headers:{...(raw.length?{'content-length':raw.length}:{}),...headers}},res=>{
        const parts=[];res.on('data',chunk=>parts.push(chunk));
        res.on('end',()=>resolve({code:res.statusCode,headers:res.headers,text:Buffer.concat(parts).toString()}));
      });
    req.on('error',reject);req.end(raw);
  });
  const post=(value,opt={})=>send('POST','/api/lab',{...write,...opt},value);
  return {server,key,auth,send,post};
}
test('lab grants local assets only and no access to runtime, original data or preview routes',async t=>{
  const {send,key,auth}=await launch(t);
  for(const path of ['/','/desk.css','/theme.css','/scene.js','/desk.js','/index.html','/glass.css','/palette.css','/letter.css','/letter.js','/appearance.js','/pour.js']){
    const res=await send('GET',path);
    assert.equal(res.code,200);assert.ok(res.text.length>500);
    assert.equal(res.headers['x-frame-options'],'DENY');
    assert.match(res.headers['content-security-policy'],/connect-src 'self'/);
    assert.match(res.headers['cache-control'],/no-store/);
    assert.equal(res.headers['access-control-allow-origin'],undefined);
    assert.ok(!res.text.includes(key));assert.equal((await send('HEAD',path)).text,'');
    assert.equal((await send('POST',path)).code,405);
  }
  for(const name of ['gemini','kimi','claude','qwen','glm','grok','minimax']){
    const res=await send('GET','/art/'+name+'.png');
    assert.equal(res.code,200);
    assert.equal(res.headers['content-type'],'image/png');
    assert.ok(+res.headers['content-length']>1000);
  }
  for(const path of ['/api/overview','/onebot','/server.mjs','/sample.mjs','/src/runtime.mjs','/preview.key',
    '/catalog.mjs','/art/ATTRIBUTION.md','/art/other.png','/console.js',
    '/data.sqlite','/.git/config','/%2e%2e/','/api/lab?key='+key,'//api/lab']){
    assert.equal((await send('GET',path,auth)).code,404);
  }
  for(const opts of [{},{'x-stardust-preview':key},{'x-stardust-lab':'0'.repeat(64)}]){
    assert.equal((await send('GET','/api/lab',opts)).code,401);
  }
  for(const h of [{host:'localhost'},{origin:'null'},{origin:'https://example.invalid'},{forwarded:'bad'},
    {'x-forwarded-host':'local'},{'sec-fetch-site':'cross-site'}]){
    assert.equal((await send('GET','/api/lab',{...h,...auth})).code,403);
  }
  for(const method of ['HEAD','PATCH','DELETE','OPTIONS','PUT'])assert.equal((await send(method,'/api/lab',auth)).code,405);
  const view=await send('GET','/api/lab',auth);
  assert.equal(view.code,200);assert.equal(JSON.parse(view.text).demo,true);assert.ok(!view.text.includes(key));
});
test('write actions require a same-origin JSON body with a limited length and a valid version',async t=>{
  const {post,send,auth,key}=await launch(t);
  const command={op:'lab.reset',revision:0};
  assert.equal((await send('POST','/api/lab',auth,command)).code,403);
  for(const [input,changes,code] of [[command,{origin:'https://example.invalid'},403],
    [command,{'sec-fetch-site':'none'},403],[command,{'content-encoding':'gzip'},415],
    [command,{'content-type':'text/plain'},415],[undefined,{},413],[Buffer.alloc(13000),{},413],
    [Buffer.from([255,254]),{},400],[Buffer.from('{'),{},400],[{op:'send',revision:0},{},400],
    [{...command,revision:7},{},409],[{op:'note.approve',id:'M03',revision:0},{},422]]){
    const reply=await post(input,changes);
    assert.equal(reply.code,code);
    assert.deepEqual(Object.keys(JSON.parse(reply.text)),['error']);
    assert.doesNotMatch(reply.text,/stack|sqlite|\.mjs/);
    assert.ok(!reply.text.includes(key));
  }
  assert.equal(JSON.parse((await send('GET','/api/lab',auth)).text).revision,0);
  assert.equal((await post(command)).code,200);
});
test('two tabs racing from one revision commit one edit only. A separate lab rejects the first session key',async t=>{
  const a=await launch(t),b=await launch(t);
  assert.notEqual(a.key,b.key);
  assert.equal((await b.send('GET','/api/lab',a.auth)).code,401);
  const results=await Promise.all(['海风带着咸味。','海风吹走了帽子。'].map(value=>a.post({op:'note.edit',id:'M01',revision:0,value})));
  assert.deepEqual(results.map(x=>x.code).sort(),[200,409]);
  const accepted=JSON.parse(results.find(x=>x.code===200).text);
  const after=JSON.parse((await a.send('GET','/api/lab',a.auth)).text);
  assert.equal(after.notes[0].body,accepted.notes[0].body);
  assert.equal(after.revision,1);assert.equal(after.audit.length,1);
  assert.equal(JSON.parse((await b.send('GET','/api/lab',b.auth)).text).revision,0);
  await a.server.close();await a.server.close();
});
