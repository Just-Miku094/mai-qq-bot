import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { request } from 'node:http';
import { mkdtemp,realpath,readdir,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { png as pixel } from '../fixtures/pixel.mjs';
import { createMediaBridge } from '../src/bridge/index.mjs';
import { open, setProperty, size } from '../src/storage.mjs';
import { createRuntime,bindAccount } from '../src/runtime.mjs';
import { gateway } from '../src/ingress.mjs';
import { MAX_WEBHOOK_BYTES } from '../src/ports/index.mjs';
import { digest,DAY } from '../src/foundation.mjs';
import { imageFor,stickerFor } from '../src/library.mjs';
import { policy } from '../src/policy.mjs';

const secret=randomBytes(30).toString('hex');
const selfId='102';
const start=Date.UTC(2026,0,15,0);
const services={onebot:{token:'demo',baseUrl:'http://127.0.0.1:4201'},gemini:{key:'demo',model:'gemini-example'},
  fish:{key:'demo',model:'s3-pro',referenceId:'sample'}};
const png={bytes:pixel(),mimeType:'image/png'};
const sticker={...png,sticker:{description:'挥手打招呼',tags:['挥手'],reaction:true,shareable:true}};
const audio=Buffer.from('ID3_______');
const line={text:'风从港口过来了。',japanese:'海から風が来たよ。',sticker:''};
const payload=(n,at=start,text='发语音撒个娇',segments=[])=>({self_id:102,user_id:101,group_id:11,post_type:'message',
  message_type:'group',time:Math.floor(at/1000),message_id:n,
  message:[{type:'at',data:{qq:'102'}},{type:'text',data:{text}},...segments]});
const body=x=>JSON.stringify(x);
const response=x=>new Response(body(x),{headers:{'Content-Type':'application/json'}});
const answer=x=>response({candidates:[{finishReason:'STOP',content:{parts:[{text:body(x)}]}}],
  usageMetadata:{promptTokenCount:23,totalTokenCount:36,candidatesTokenCount:11}});
function post(port,raw,opts={}){
  const signed=typeof raw==='string'||Buffer.isBuffer(raw)?raw:body(raw);
  const sig='sha1='+createHmac('sha1',secret).update(signed).digest('hex');
  return new Promise((resolve,reject)=>{
    const req=request({hostname:'127.0.0.1',port,agent:false,method:opts.method||'POST',path:opts.path||'/onebot',
      headers:{'content-type':'application/json','x-signature':sig,...opts.headers}},res=>{
      let data='';
      res.on('data',chunk=>{data+=chunk;});
      res.on('end',()=>{if(data)reject(new Error('Unexpected reply body'));else resolve(res.statusCode);});
    });
    req.on('error',reject);req.end(signed);
  });
}
function fixture(t){
  const db=open(':memory:',{create:true});
  setProperty(db,'policy',policy({owner:'101',groupAllow:['11'],speech:true,collect:true}));
  setProperty(db,'persona',{role:'虚构的测试角色'});
  return db;
}
async function setup(t,overrides={}){
  const db=fixture(t);
  let now=start;
  const calls=[];
  const clock=()=>now;
  const fetchImpl=async (url,options)=>{
    const b=JSON.parse(options.body);
    calls.push({url,b});
    if(url.includes('googleapis.com'))return overrides.generate?overrides.generate(b):answer(line);
    if(url.includes('fish.audio'))return new Response(audio,{headers:{'content-type':'audio/mpeg'}});
    if(url.startsWith('http://127.0.0.1:4201/send_'))return overrides.send?overrides.send(b):
      response({status:'ok',retcode:0,data:{message_id:600+calls.length}});
    throw new Error('unexpected provider');
  };
  bindAccount(db,{selfId,now});
  const options={db,selfId,secret,services,fetchImpl,clock,random:()=>0.99,...overrides};
  if(overrides.directory)options.mediaBridge=createMediaBridge({enabled:true,directory:overrides.directory,selfId,secret,db,clock});
  const runtime=createRuntime(options);
  t.after(async()=>{await runtime.close();db.close();});
  const port=await runtime.listen(0);
  async function wait(){
    const end=performance.now()+5500;
    while(performance.now()<end){
      const s=runtime.status();
      if(!s.active&&!s.waiting)return;
      await new Promise(r=>setTimeout(r,3));
    }
    throw new Error('runtime still running');
  }
  async function message(data){
    const result=await post(port,data);await wait();return result;
  }
  const next=(dt=1000)=>{now+=dt;return now;};
  return {db,next,runtime,port,post:message,calls,options};
}
test('no credentials or account binding means no runtime, even when a persona exists',t=>{
  const db=fixture(t);
  t.after(()=>db.close());
  const args={db,secret,selfId,services,fetchImpl:()=>assert.fail('no implicit fetch')};
  assert.throws(()=>createRuntime(args),/binding/);
  assert.equal(bindAccount(db,{selfId}),true);
  assert.equal(bindAccount(db,{selfId}),false);
  assert.throws(()=>bindAccount(db,{selfId:'999'}),/mismatch/);
  assert.throws(()=>createRuntime({...args,fetchImpl:undefined}),/Explicit/);
  assert.throws(()=>createRuntime({...args,secret:''}),/Explicit/);
});
test('loopback gateway rejects unsigned, malformed, encoded and oversized envelopes; storage failure is not acknowledged',async t=>{
  let count=0;
  const server=gateway({secret,selfId,clock:()=>start,engine:{accept(){count++;throw new Error('storage offline');}}});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>new Promise(r=>server.close(r)));
  const port=server.address().port;
  const raw=payload(1);
  assert.equal(await post(port,raw,{headers:{'x-signature':'sha1='+'0'.repeat(40)}}),403);
  assert.equal(await post(port,'{'),400);
  assert.equal(await post(port,Buffer.from([255,254])),400);
  assert.equal(await post(port,raw,{method:'GET'}),404);
  assert.equal(await post(port,raw,{path:'/onebot?x'}),404);
  assert.equal(await post(port,raw,{headers:{'content-type':'text/plain'}}),415);
  assert.equal(await post(port,raw,{headers:{'content-encoding':'gzip'}}),413);
  assert.equal(await post(port,raw,{headers:{'content-length':MAX_WEBHOOK_BYTES+1}}),413);
  assert.equal(await post(port,{...raw,self_id:1000}),204);
  assert.equal(await post(port,{...raw,time:1}),204);
  assert.equal(count,0);
  assert.equal(await post(port,raw),500);
  assert.equal(count,1);
});
test('signed event through real gateway, fake adapters, Japanese audio, private accounting and graceful close',async t=>{
  const w=await setup(t);
  assert.throws(()=>createRuntime(w.options),/already/);
  assert.equal(await w.post(payload(1)),204);
  assert.equal(await w.post(payload(1)),204);
  assert.equal(w.calls.length,3);
  assert.equal(w.calls[1].b.text,line.japanese);
  assert.equal(w.calls[2].b.message[0].type,'record');
  assert.equal(w.calls[2].b.message.length,1);
  assert.equal(w.calls[2].b.group_id,11);
  const u=w.runtime.usage('group:11');
  assert.equal(u.daily.gemini.total,36);assert.equal(u.daily.gemini.metered,1);
  assert.equal(u.daily.fish.completed,1);
  assert.equal(u.daily.onebot.requests,1);
  assert.equal(u.providerRemaining,null);
  assert.equal(u.voice.attempts,1);
  assert.equal(w.calls.length,3);
  assert.equal(await w.post(payload(2,w.next(),'听不懂，翻译一下')),204);
  assert.equal(w.calls.length,4);
  assert.equal(w.calls[3].b.message[0].data.text,line.text);
  await w.runtime.close();
  assert.equal(w.runtime.status().closing,true);
  await assert.rejects(w.runtime.listen(0));
});
test('media enters only with an exact room, sender, message and digest; withdrawal clears image, collection and observation',async t=>{
  let n=0;
  const w=await setup(t,{readMedia:async ref=>ref.key===digest('a.png')?sticker:null,generate:b=>{
    n++;
    if(n<=2)return answer({text:n===1?'挥手的海鸥。':'今天还戴了帽子。',japanese:'',sticker:'',
      observation:{topic:'海鸥',labels:['挥手'],detail:'蓝色帽子'}});
    return answer({text:'',japanese:'',sticker:'s1'});
  }});
  const img={type:'image',data:{file:'a.png',url:'https://example.invalid/no-access'}};
  const ref={room:'group:11',sender:'101',upstream:'1',key:digest('a.png')};
  await w.post(payload(1,start,'挥挥手',[img]));
  assert.ok(w.calls[0].b.contents[0].parts[0].inlineData);
  assert.equal(body(w.calls[0].b).includes('example.invalid'),false);
  assert.equal(size(w.db,'SELECT count(*) FROM stickers'),0);
  assert.equal(size(w.db,'SELECT count(*) FROM visuals'),1);
  assert.ok(imageFor(w.db,ref,start));
  for(const patch of [{room:'group:12'},{sender:'103'},{upstream:'2'}])assert.equal(imageFor(w.db,{...ref,...patch},start),null);
  await w.post(payload(2,w.next(),'这只挥手呢',[img]));
  assert.equal(size(w.db,'SELECT count(*) FROM stickers'),1);
  const hash=digest(sticker.bytes);
  assert.ok(stickerFor(w.db,hash,start));
  await w.post(payload(3,w.next(),'挥手'));
  assert.equal(w.calls.at(-1).b.message[0].type,'image');
  assert.equal(size(w.db,'SELECT uses FROM stickers'),1);
  await w.post({post_type:'notice',notice_type:'group_recall',message_id:1,time:w.next()/1000,group_id:11,self_id:102,user_id:101});
  assert.equal(imageFor(w.db,ref,start),null);
  assert.equal(stickerFor(w.db,hash,start),null);
  assert.equal(size(w.db,'SELECT count(*) FROM visuals'),1);
  assert.equal(size(w.db,'SELECT count(*) FROM sightings'),1);
  assert.equal((await w.runtime.tick({})).expired,0);
  w.next(DAY);
  assert.equal((await w.runtime.tick()).expired,1);
  assert.equal(w.calls.length,6);
});
test('no media resolver, no network fallback and no ungrounded observation',async t=>{
  const w=await setup(t,{generate:b=>answer({...line,japanese:'',observation:{topic:'guess',labels:[],detail:'not visible'}})});
  await w.post(payload(4,start,'这张呢',[{type:'image',data:{file:'b.png'}}]));
  assert.equal(w.calls.length,2);
  assert.equal(w.calls[0].b.contents[0].parts.length,1);
  assert.equal(size(w.db,'SELECT count(*) FROM visuals'),0);
  assert.equal(size(w.db,'SELECT count(*) FROM clip_store'),0);
  assert.throws(()=>w.runtime.reminder({}),/disabled/);
});
test('only the Chinese fallback is dispatched when an address appears in a Japanese draft',async t=>{
  const ownerAliases=['风铃草'];
  const w=await setup(t,{ownerAliases,generate:()=>answer({text:'风铃草，早安。',japanese:'风铃草、おはよう。',sticker:''})});
  ownerAliases.length=0;
  assert.equal(await w.post(payload(6,start,'风 铃草，发语音说一下早安')),204);
  assert.equal(w.calls.length,2);
  assert.doesNotMatch(body(w.calls),/风|铃草|fish\.audio/);
  assert.equal(w.calls[1].b.message[0].data.text,'某人，早安。');
  assert.equal(w.runtime.usage('group:11').voice.attempts,0);
});

test('reminders use current aliases at delivery and keep private names only for the bound DM',async t=>{
  const ownerAliases=['风铃草'];
  const w=await setup(t,{enableReminders:true,ownerAliases});
  ownerAliases.length=0;
  const p=policy({owner:'101',groupAllow:['11'],privateAllow:['103']});
  setProperty(w.db,'policy',p);
  const text='风 铃草和Pine-Leaf，明早 08:15 取件 123456';
  const due=start+60000;
  for(const [room,person] of [['private:101','101'],['private:103','103'],['group:11','101']]){
    assert.ok(w.runtime.reminder({room,person,due,text,key:'unique'}).created);
  }
  w.db.prepare('INSERT INTO names VALUES(?,?,?,?)').run('group:11','101','Pine.Leaf',start);
  w.next(60000);
  setProperty(w.db,'policy',{...p,owner:'103'});
  assert.equal((await w.runtime.tick()).reminder,'idle');
  assert.equal(w.calls.length,0);
  setProperty(w.db,'policy',p);
  for(let i=0;i<3;i++)assert.equal((await w.runtime.tick()).reminder,'sent');
  assert.equal(w.calls.length,3);
  for(const {b} of w.calls){
    assert.equal(b.message[0].data.text,'提醒一下，'+(b.user_id===101?text:'某人和某人，明早 08:15 取件 123456'));
  }
});

test('manual tick only delivers explicit reminders once, ambiguous errors never replay',async t=>{
  const w=await setup(t,{enableReminders:true,send:()=>{throw new Error('lost acknowledgement');}});
  const item={person:'101',room:'private:101',key:'stable',text:'等海风',due:start+60000};
  assert.equal(w.runtime.reminder(item).created,true);
  assert.equal((await w.runtime.tick()).reminder,'idle');
  w.next(60000);
  assert.equal((await w.runtime.tick({quietWindow:true})).reminder,'idle');
  assert.equal((await w.runtime.tick()).reminder,'held');
  w.next(100000);
  assert.equal((await w.runtime.tick()).reminder,'idle');
  assert.equal(w.calls.length,1);
  assert.equal(w.calls[0].b.user_id,101);
  assert.equal(size(w.db,"SELECT count(*) FROM schedule WHERE state='taken' AND text=''"),1);
});
test('verification challenge survives a restart on the same store without probes or a service switch',async t=>{
  const w=await setup(t,{generate:()=>new Response('{"error":{"message":"verification required"}}',{status:403})});
  await w.post(payload(1));
  assert.equal(w.runtime.usage().daily.gemini.hold.code,'verification');
  await w.runtime.close();w.next(3*DAY);
  const next=createRuntime(w.options);
  const port=await next.listen(0);
  try{
    assert.equal(await post(port,payload(2,w.next())),204);
    assert.equal(w.calls.length,1);
    assert.equal(next.usage().daily.gemini.requests,0);
    assert.equal(next.usage().daily.gemini.hold.code,'verification');
  }finally{await next.close();}
});
const friend=(changes={})=>({post_type:'request',request_type:'friend',self_id:102,user_id:103,time:start/1000,
  flag:'not-a-real-flag',comment:'这条备注不能进入上下文',...changes});
const manager={role:'owner',person:'101',room:'private:101'};
test('friend intake is opt-in, has no quick operation and cannot enter conversation, models or the send queue',async t=>{
  const off=await setup(t);
  assert.equal(await off.post(friend()),204);
  assert.equal(off.runtime.social,null);
  assert.equal(size(off.db,"SELECT count(*) FROM sqlite_schema WHERE name='social_items'"),0);
  assert.equal(off.calls.length,0);
  const w=await setup(t,{enableSocial:true});
  const desk=w.runtime.social;
  assert.throws(()=>desk.overview(),/authorization/);
  assert.throws(()=>desk.relationships({...manager,room:'group:11'}),/authorization/);
  assert.equal(await post(w.port,friend(),{headers:{'x-signature':'invalid'}}),403);
  for(const opt of [{self_id:108},{user_id:102},{user_id:0},{flag:123},{flag:' '},{flag:'bad\nid'},{flag:'a'.repeat(2050)},
    {time:start/1000+6},{time:start/1000-121},{request_type:'group'}])assert.equal(await w.post(friend(opt)),204);
  assert.equal(desk.overview(manager).totals.pending,0);
  for(const flag of ['one','one','two'])assert.equal(await w.post(friend({flag})),204);
  const snap=desk.overview(manager);
  assert.equal(snap.totals.pending,1);
  assert.equal(snap.friends.length,1);
  assert.deepEqual(desk.relationships(manager),[]);
  const [item]=snap.friends;
  assert.deepEqual(Object.keys(item).sort(),['at','id','label','revision','state']);
  const tables=['social_items','social_seen','social_events'].map(n=>w.db.prepare('SELECT * FROM '+n).all());
  assert.doesNotMatch(body(tables),/这条备注|not-a-real-flag|"(?:one|two|103)"/);
  assert.throws(()=>desk.review({role:'visitor',person:'101'},{...item,op:'approve',actor:manager}),/authorization/);
  const updated=desk.review(manager,{...item,op:'approve'});
  assert.equal(updated.state,'approved');
  assert.throws(()=>desk.review(manager,{...item,op:'ignore'}));
  assert.equal(desk.review(manager,{...updated,op:'undo'}).state,'pending');
  assert.equal(w.calls.length,0);
  for(const table of ['entries','people','ledger','schedule','voice_calls'])assert.equal(size(w.db,'SELECT count(*) FROM '+table),0);
  await w.runtime.close();
  assert.throws(()=>desk.overview(manager),/closing/);
});
test('blocked, excluded and repeated applications produce no retry loop or permission gain',async t=>{
  const w=await setup(t,{enableSocial:true});
  setProperty(w.db,'policy',policy({owner:'101',blocked:['103'],privateDeny:['104']}));
  w.db.prepare('INSERT INTO exclusions VALUES(?,?)').run(start-2000,start-1000);
  for(const opt of [{user_id:103},{user_id:104},{user_id:105,time:start/1000-1}]){
    assert.equal(await w.post(friend(opt)),204);
  }
  assert.equal(size(w.db,'SELECT count(*) FROM social_items'),0);
  assert.equal(await w.post(friend({user_id:105,time:start/1000+5})),204);
  assert.equal(w.runtime.social.overview(manager).friends[0].at,start);
  assert.equal(await w.post({...payload(9),message_type:'private',user_id:105}),204);
  assert.equal(w.calls.length,0);
});
async function withBridge(t){
  const directory=await realpath(await mkdtemp(join(tmpdir(),'sd-inbox-')));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const w=await setup(t,{directory,generate:()=>answer({...line,japanese:''})});
  const key=digest('example.png');
  const event=(num,at=start)=>payload(num,at,'看到了吗',[{type:'image',data:{file:'example.png'}}]);
  const stage=async data=>{
    const bytes=Buffer.from(body(data));
    const signature='sha1='+createHmac('sha1',secret).update(bytes).digest('hex');
    return w.options.mediaBridge.stage({body:bytes,signature,key,bytes:pixel()});
  };
  return {...w,directory,key,event,stage};
}
test('signed media reaches the matching event and leaves both caches on a signed recall',async t=>{
  const w=await withBridge(t);
  assert.equal(await w.stage(w.event(12)),true);
  assert.equal(await w.post(w.event(12)),204);
  assert.equal(w.calls[0].b.contents[0].parts[0].inlineData.data,pixel().toString('base64'));
  assert.equal(size(w.db,'SELECT count(*) FROM clip_store'),1);
  assert.equal(size(w.db,'SELECT count(*) FROM sightings'),0);
  const marker=await readdir(w.directory);
  assert.equal(marker.length,1);assert.ok(marker[0].endsWith('.used'));
  const recall={post_type:'notice',notice_type:'group_recall',message_id:12,time:start/1000,group_id:11,self_id:102,user_id:101};
  assert.equal(await post(w.port,recall,{headers:{'x-signature':'invalid'}}),403);
  assert.deepEqual(await readdir(w.directory),marker);
  assert.equal(await w.post(recall),204);
  assert.deepEqual(await readdir(w.directory),[]);
  assert.equal(size(w.db,'SELECT count(*) FROM clip_store'),0);
  assert.equal(await w.stage(w.event(12)),false);
  assert.equal(w.calls.length,2);
});
test('different signed bodies with matching media identifiers cannot borrow bytes. Tick purges orphaned data',async t=>{
  const w=await withBridge(t);
  const raw=w.event(8);
  assert.ok(await w.stage(raw));
  raw.message[1].data.text='另一段签名内容';
  assert.equal(await w.post(raw),204);
  assert.equal(w.calls[0].b.contents[0].parts.length,1);
  assert.equal(size(w.db,'SELECT count(*) FROM clip_store'),0);
  assert.equal(await w.stage(w.event(9)),true);
  w.next(121000);
  const result=await w.runtime.tick();
  assert.equal(result.removed,2);
  assert.deepEqual(await readdir(w.directory),[]);
  assert.equal(w.calls.length,2);
});
test('media sources, feature switches and identities must be explicit',t=>{
  const db=fixture(t);
  t.after(()=>db.close());
  bindAccount(db,{selfId});
  const options={db,secret,selfId,services,fetchImpl:()=>assert.fail('unexpected outbound action')};
  const mediaBridge=createMediaBridge();
  assert.throws(()=>createRuntime({...options,mediaBridge,readMedia:()=>null}),/one local/);
  assert.throws(()=>createRuntime({...options,mediaBridge:{readMedia:()=>null}}),/one local/);
  assert.throws(()=>createRuntime({...options,enableSocial:'true'}),/switches/);
  assert.throws(()=>createRuntime({...options,enableReminders:1}),/switches/);
});
