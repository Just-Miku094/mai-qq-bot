import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fingerprint} from '../src/foundation.mjs';
import {open,property,setProperty,size} from '../src/storage.mjs';
import {policy} from '../src/policy.mjs';
import {createEngine,recover} from '../src/engine.mjs';
import {createDesk} from '../src/control/desk.mjs';
import {directoryReader} from '../src/control/directory.mjs';
import {replyGate} from '../src/control/gates.mjs';
import {readTrace,recordTrace} from '../src/control/trace.mjs';
import {controlBridge,requestControl,validAction,validPacket} from '../deploy/remote/desk-socket.mjs';

const alice='1'.repeat(64),bob='2'.repeat(64);
const room='group:11',peer='private:103';
function fixture(t,params={}){
  const db=open(':memory:',{create:true});
  t.after(()=>db.close());
  let at=Date.UTC(2026,1,2,12),mode='ready',live=true;
  const clock=()=>at;
  const now=()=>at++;
  const advance=ms=>{at+=ms;};
  const me='102';
  const sent=[],generated=[];
  const rt={
    status:()=>({active:0,waiting:0,closing:false}),
    connection:()=>({state:mode,heartbeat:at-500}),
    sendConfirmed:async ({room,text,authorize})=>{
      if(!authorize())return null;
      sent.push({room,text});
      return {id:String(sent.length+500)};
    }
  };
  const binding=db.prepare('INSERT INTO service_notes VALUES(?,?)');
  binding.run('runtime:account',JSON.stringify({account:me,created:at}));
  binding.run('runtime:workspace',JSON.stringify({offline:false,created:at}));
  setProperty(db,'policy',policy({name:'小星',owner:'101',groupAllow:['11','12'],privateAllow:['103'],speech:true}));
  setProperty(db,'persona',{role:'安静的读书人',rules:'简短真诚',updated:at-1000});
  setProperty(db,'cabin',{activity:'desk',paused:false,at:at-25});
  const ports={generate:async x=>{generated.push(x);return {text:'小船已经回港啦。',japanese:'',sticker:''};},
    send:async x=>{sent.push(x);return {id:String(sent.length+500)};}};
  const engine=createEngine({db,ports,clock,selfId:me,random:()=>0.80});
  const newEvent=(i,extra={})=>({key:fingerprint(['onebot11',me,room,'message',String(i)]),room,sender:'103',at:now(),
    upstream:String(i),kind:'message',body:'明天几点出发？',media:[],mention:true,...extra});
  const receive=(i,extra)=>engine.accept(newEvent(i,extra));
  db.exec("INSERT INTO rooms VALUES('group:11','group'),('private:103','private'),('private:109','private')");
  for(const r of [room,peer,'private:109'])db.prepare("INSERT INTO entries VALUES(?,1,'19',?,'103',0,'message','收到。','[]',NULL,0,0)").run(r,at-1000);
  const directory=async allowed=>{
    assert(allowed.has(room)&&!allowed.has('private:109'));
    return {groups:new Map([['11','微风社']]),friends:new Map([['103','南风']])};
  };
  const opts={selfId:me,clock,rt,directory,hasSpeech:true,canSend:true,permit:()=>live,...params};
  const dispatch=createDesk(db,opts);
  const call=(op,params={},actor=alice)=>dispatch({op,params,actor});
  return {db,clock,engine,ports,rt,opts,call,dispatch,generated,sent,advance,receive,
    offline:()=>{mode='degraded';},lock:()=>{live=false;}};
}
test('desk is pinned to a live account, local permit, allowed rooms and directory',async t=>{
  const w=fixture(t),list=await w.call('rooms');
  assert.equal(list.rooms.length,2);
  assert.deepEqual(new Set(list.rooms.map(r=>r.name)),new Set(['微风社','南风']));
  assert(!JSON.stringify(list).includes('private:109'));
  assert.equal((await w.call('summary')).counts.manual,0);
  for(const [op,args] of [['room.mode',{room:'private:109',mode:'auto',revision:0}],['members',{room:'private:109'}],
    ['thread',{room,query:'sql'}],['summary',{actor:'guest'}],['settings',{wake:5,revision:0}],['arbitrary',{}]])
    await assert.rejects(w.call(op,args));
  assert.throws(()=>createDesk(w.db,{...w.opts,selfId:'108'}));
  w.lock();await assert.rejects(w.call('rooms'),{code:'offline'});
  assert.equal(w.sent.length,0);
});
test('room pause, global pause and resume survive re-opening and never replay paused messages',async t=>{
  const w=fixture(t);
  assert.equal((await w.call('room.mode',{room,mode:'paused',revision:0})).revision,1);
  assert.equal((await w.receive(21)).reason,'paused');
  await w.call('pause',{paused:true,revision:1});
  await w.receive(20);
  assert.deepEqual((await w.call('events')).items.map(r=>r.trace.stopped),['global','room']);
  await assert.rejects(w.call('pause',{paused:false,revision:1}),{code:'stale'});
  const again=createDesk(w.db,w.opts);
  assert.equal((await again({op:'summary',actor:alice,params:{}})).paused,true);
  await w.call('pause',{paused:false,revision:2});
  assert.equal((await w.receive(22)).reason,'paused');
  assert.equal(replyGate(w.db,room).mode,'paused');
  await w.call('room.mode',{room,mode:'mention',revision:3});
  assert.equal((await w.receive(23,{mention:false})).reason,'mention-only');
  assert.equal((await w.receive(24)).state,'sent');
  const output=await w.call('thread',{room});
  assert.equal(output.messages.find(x=>x.seq===2).decision.reason,'paused');
  assert.equal(w.generated.length,1);
  assert.equal(w.sent.length,1);
  assert.equal((await w.call('events')).log.length,4);
  const list=await w.call('rooms');
  const r=list.rooms.find(r=>r.room===room);
  assert.equal(r.unread,6);
  await assert.rejects(w.call('room.seen',{room,seq:r.seq+1}));
  await w.call('room.seen',{room,seq:r.seq});
  assert.equal((await w.call('rooms')).rooms.find(r=>r.room===room).unread,0);
  assert.equal((await w.call('rooms')).revision,4);
});
test('a quick pause and resume fences an in-flight draft even after permissions come back',async t=>{
  const w=fixture(t);
  let unlock;
  w.ports.generate=()=>new Promise(resolve=>{unlock=resolve;});
  const event=w.receive(1);
  await w.call('pause',{paused:true,revision:0});
  await w.call('pause',{paused:false,revision:1});
  unlock({text:'虚构内容。',japanese:'',sticker:''});
  assert.equal((await event).state,'stopped');
  assert.equal((await w.call('events')).items[0].trace.stopped,'changed');
  assert.deepEqual(w.sent,[]);
});
test('settings enforce rate floors and ceilings, retain authorization and affect the current engine',async t=>{
  const w=fixture(t),before=property(w.db,'policy'),{settings}=await w.call('summary');
  for(const patch of [{speechHour:81},{speechRoom:25},{cooldown:89},{speechHour:2,speechRoom:3},{wake:101},{owner:'123'},{merge:1}]){
    await assert.rejects(w.call('settings',{...settings,...patch,revision:0}));
    assert.deepEqual(property(w.db,'policy'),before);
  }
  await w.call('settings',{...settings,speech:false,wake:100,revision:0});
  assert.equal(property(w.db,'policy').owner,before.owner);
  assert.equal((await w.receive(5,{mention:false})).state,'sent');
  await w.call('settings',{...settings,speech:true,wake:0,revision:1});
  assert.equal((await w.receive(6,{sender:'101',mention:false})).state,'ignored');
  assert.equal(w.sent.length,1);
});
test('room preferences are revision guarded, scoped, and preserve mention or paused mode',async t=>{
  const w=fixture(t),before=property(w.db,'policy'),base={room,wake:100,textOnly:true,revision:0};
  assert(validAction({op:'room.settings',params:base}));
  const current=async key=>(await w.call('rooms')).rooms.find(r=>r.room===key);
  assert.equal((await current(room)).wake,-1);
  for(const patch of [{wake:-2},{wake:101},{wake:0.5},{wake:'30'},{textOnly:1},{room:peer},
    {room:'private:109',wake:-1},{owner:'104'},{cooldown:0},{mode:'paused'}])
    await assert.rejects(w.call('room.settings',{...base,...patch}));
  assert.equal((await w.receive(10,{mention:false})).reason,'listen');
  assert.equal((await w.call('room.settings',base)).revision,1);
  await assert.rejects(w.call('room.settings',{...base,wake:0},bob),{code:'stale'});
  assert.equal((await w.receive(11,{mention:false})).reason,'sample');
  assert.equal((await w.call('events')).items[0].trace.voice,'room-text');
  assert.equal((await current(peer)).textOnly,false);
  await w.call('room.mode',{room,mode:'mention',revision:1});
  assert.equal((await w.receive(12,{mention:false})).reason,'mention-only');
  assert.equal((await current(room)).wake,100);
  await w.call('room.settings',{...base,wake:0,revision:2});
  assert.equal((await current(room)).mode,'mention');
  await w.call('room.mode',{room,mode:'paused',revision:3});
  await w.call('room.settings',{...base,wake:-1,textOnly:false,revision:4});
  assert.equal((await w.receive(13)).reason,'paused');
  assert.equal((await current(room)).wake,-1);
  await w.call('room.settings',{...base,room:peer,wake:-1,revision:5});
  assert.equal((await current(peer)).textOnly,true);
  assert.deepEqual(property(w.db,'policy'),before);
  assert.equal((await w.call('events')).log[0].op,'room.settings');
});
test('a room expression change cannot release a draft made under the old setting',async t=>{
  const w=fixture(t);
  let unlock;
  w.ports.generate=()=>new Promise(resolve=>{unlock=resolve;});
  const job=w.receive(8);
  await w.call('room.settings',{room,textOnly:true,wake:-1,revision:0});
  unlock({text:'虚构文字。',japanese:'テストです。',sticker:''});
  assert.equal((await job).state,'stopped');
  assert.equal((await w.call('events')).items[0].trace.stopped,'changed');
  assert.deepEqual(w.sent,[]);
});
test('identical receive times link by event, with no leaky trigger guesses for historic empty drafts',async t=>{
  const w=fixture(t),at=w.clock();
  w.ports.generate=async()=>({text:'',japanese:'',sticker:''});
  await w.receive(1,{at,body:'撒个娇'});
  await w.receive(2,{at,mention:false});
  w.db.prepare('UPDATE ledger SET received=?,updated=?').run(at,at);
  const {items}=await w.call('events');
  assert.deepEqual(items.map(x=>[x.seq,x.reason,x.trace.trigger]),[[3,'listen','listen'],[2,'empty-draft','addressed']]);
  assert.equal(items[1].trace.intent,'playful');
  assert(!items[1].trace.voice);
  const found=(await w.call('thread',{room,around:items[1].seq})).messages.find(x=>x.seq===2);
  assert.deepEqual(found.decision.trace,items[1].trace);
  assert.doesNotMatch(JSON.stringify(items),/撒个娇|upstream|event|prompt|input|body|[a-f0-9]{64}/u);
  w.db.exec("DELETE FROM service_notes WHERE key GLOB 'trace:*'");
  const legacy=(await w.call('events')).items[1];
  assert.equal(legacy.reason,'empty-draft');
  assert(!Object.hasOwn(legacy,'trace'));
});
test('hidden, retracted, ambiguous, excluded and blocked inputs have no navigable diagnostics',async t=>{
  const w=fixture(t),at=w.clock();
  await w.receive(1);
  await w.receive(2,{sender:'104',mention:false});
  await w.receive(3,{sender:'105',mention:false});
  await w.receive(4,{sender:'106',mention:false});
  await w.receive(5,{sender:'107',mention:false});
  assert.equal((await w.call('events')).items.length,5);
  w.db.prepare("INSERT INTO retractions VALUES(?,?,?)").run(room,'1',at);
  w.db.prepare("UPDATE entries SET hidden=1,body='' WHERE room=? AND upstream='2'").run(room);
  w.db.prepare("INSERT INTO entries VALUES(?,10,'3',?,'105',0,'message','','[]',NULL,0,0)").run(room,at);
  w.db.prepare('INSERT INTO exclusions VALUES(?,?)').run(at+2,at+3);
  setProperty(w.db,'policy',{...property(w.db,'policy'),blocked:['107']});
  assert.deepEqual((await w.call('events')).items,[]);
  await assert.rejects(w.call('thread',{room,around:2}),{code:'missing'});
  assert((await w.call('thread',{room})).messages.every(m=>!m.decision));
});
test('a withdrawn source of uncertain delivery retains only the review option',async t=>{
  const w=fixture(t);
  w.ports.send=async()=>{throw new Error('unknown');};
  assert.equal((await w.receive(1)).state,'held');
  w.db.prepare("INSERT INTO retractions VALUES(?,?,?)").run(room,'1',w.clock());
  const item=(await w.call('events')).items[0];
  assert.equal(item.state,'held');assert(item.key);
  assert(!item.seq&&!item.trace);assert.equal(item.reason,'uncertain');
  await w.call('receipt',{room,key:item.key,result:'failed',revision:0});
  assert.deepEqual((await w.call('events')).items,[]);
});
test('voice trace follows actual synthesis, translation and rate gating without extra requests',async t=>{
  const w=fixture(t);
  let calls=0,models=0;
  w.ports.speak=async()=>{calls++;return Buffer.from('mock');};
  w.ports.generate=async()=>++models===1?{text:'今天也辛苦啦。',japanese:'今日もお疲れさま。'}:
    {text:'小船还在港口呢。',japanese:'船はまだ港にいます。'};
  const latest=async()=> (await w.call('events')).items[0];
  assert.equal((await w.receive(1,{body:'给我发一条语音'})).kind,'audio');
  assert.deepEqual((await latest()).trace,{trigger:'addressed',intent:'request',voice:'synthesized'});
  w.advance(5500);
  assert.equal((await w.receive(2,{body:'刚刚什么意思',replyTo:'501'})).kind,'text');
  assert.equal((await latest()).trace.voice,'translation');
  assert.equal(models,1);
  assert.equal((await w.receive(3,{body:'给我发一条语音'})).kind,'text');
  assert.equal((await latest()).trace.voice,'cooldown');
  assert.equal(calls,1);
  assert.equal((await w.call('thread',{room})).messages.at(-1).decision.trace.voice,'cooldown');
});
test('no Japanese line, rejected line, mix and failed synthesis have separate explanations',async t=>{
  const w=fixture(t);
  w.ports.speak=async()=>{throw new Error('vendor details');};
  const choices=[['海浪轻轻拍着岸。','','no-line'],['我见到了白色的小猫。','中文稿','filtered'],
    ['试试换个方向走吧。','別の道を歩こう。','balance'],['晚上好呀。','こんばんは。','failed']];
  for(const [i,[text,japanese,reason]] of choices.entries()){
    w.ports.generate=async()=>({text,japanese});
    assert.equal((await w.receive(30+i,{body:i===3?'发语音':'今日小记'})).kind,'text');
    const item=(await w.call('events')).items[0];
    assert.equal(item.trace.voice,reason);
    assert(!JSON.stringify(item).includes('vendor details'));
  }
  assert.equal(size(w.db,'SELECT count(*) FROM voice_calls'),1);
});
test('diagnostics are bounded, validated on both sides and optional on write failure',async t=>{
  const w=fixture(t);
  for(let i=0;i<516;i++)recordTrace(w.db,'evt-'+i,{trigger:'sample',voice:'invented',stopped:['room'],draft:'never'});
  assert.equal(size(w.db,"SELECT count(*) FROM service_notes WHERE key GLOB 'trace:*'"),512);
  assert(!readTrace(w.db,'evt-3'));
  assert.deepEqual(readTrace(w.db,'evt-4'),{trigger:'sample'});
  const saved=w.db.prepare("SELECT key,value FROM service_notes WHERE key GLOB 'trace:*' LIMIT 1").get();
  assert.match(saved.key,/^trace:[a-f0-9]{64}$/);assert.equal(saved.value,'{"trigger":"sample"}');
  w.db.prepare("UPDATE service_notes SET value=? WHERE key GLOB 'trace:*'").run('{"trigger":"secret","intent":"request","voice":"toString","prompt":"secret"}');
  assert.deepEqual(readTrace(w.db,'evt-4'),{intent:'request'});
  w.db.exec("CREATE TRIGGER trace_block BEFORE INSERT ON service_notes WHEN NEW.key GLOB 'trace:*' BEGIN SELECT RAISE(ABORT,'full'); END");
  assert.equal((await w.receive(20)).state,'sent');assert.equal(w.sent.length,1);
  assert.equal((await w.call('events')).items[0].trace,undefined);
});
test('versions preserve both parts of a role and are unrelated to pause and presence',async t=>{
  const w=fixture(t);
  await w.call('profile.save',{revision:0,role:'新的示例',rules:'多用短句'});
  assert.equal((await w.call('profile')).history.length,1);
  await w.receive(8);
  assert.match(w.generated[0].system,/新的示例/);
  const prior=(await w.call('profile')).history[0];
  await w.call('profile.restore',{key:prior.key,revision:1});
  assert.equal((await w.call('profile')).role,'安静的读书人');
  assert.equal((await w.call('profile')).rules,'简短真诚');
  await assert.rejects(w.call('profile.save',{revision:2,role:' ',rules:'a'}));
  await w.call('life.pause',{paused:true,revision:2});
  assert.equal((await w.call('summary')).home.paused,true);
  assert.equal((await w.call('summary')).paused,false);
  await w.call('life.pause',{paused:false,revision:3});
  assert.equal((await w.call('summary')).home.paused,false);
  assert(!JSON.stringify((await w.call('events')).log).includes('新的示例'));
});
test('manual draft is bound to device, room, exact text and one use, never to a client-supplied action',async t=>{
  const w=fixture(t),draft={room,text:'一次确认的模拟消息'};
  await w.call('rooms');
  const ticket=await w.call('text.preview',draft);
  assert.equal(ticket.name,'微风社');
  assert.equal(ticket.number,'11');
  assert.deepEqual(w.sent,[]);
  await assert.rejects(w.call('text.send',{ticket:ticket.ticket},bob));
  await assert.rejects(w.call('text.send',{ticket:ticket.ticket,room:peer}));
  assert.equal((await w.call('text.send',{ticket:ticket.ticket})).state,'sent');
  await assert.rejects(w.call('text.send',{ticket:ticket.ticket}),{code:'expired'});
  assert.deepEqual(w.sent,[draft]);
  assert.equal((await w.call('thread',{room})).messages.at(-1).decision.chosen,'manual');
  assert.equal((await w.call('events')).items[0].seq,2);
  assert.equal((await w.call('summary')).counts.manual,1);
  assert(!JSON.stringify(await w.call('events')).includes(draft.text));
  assert.equal((await w.call('summary')).counts.received,0);
});
test('unknown delivery persists, bars retries and requires an explicit current receipt',async t=>{
  const w=fixture(t);
  let count=0;
  w.rt.sendConfirmed=async()=>{count++;throw new Error('no receipt');};
  const {ticket}=await w.call('text.preview',{room,text:'模拟检查'});
  const request=w.call('text.send',{ticket});
  await assert.rejects(w.call('text.send',{ticket}));
  assert.equal((await request).state,'held');
  assert.deepEqual(recover(w.db,w.clock()),{held:0,stopped:0});
  await assert.rejects(w.call('text.preview',{room,text:'模拟检查'}));
  const item=(await w.call('events')).items[0];
  assert.equal(item.state,'held');
  assert.equal(item.seq,undefined);
  assert.equal((await w.call('rooms')).rooms.find(x=>x.room===room).held,true);
  await assert.rejects(w.call('receipt',{room:peer,result:'failed',key:item.key,revision:0}));
  await w.call('receipt',{room,result:'failed',key:item.key,revision:0});
  assert.equal((await w.call('rooms')).rooms.find(x=>x.room===room).held,false);
  await assert.rejects(w.call('receipt',{room,result:'sent',key:item.key,revision:1}));
  assert.equal(count,1);assert.equal((await w.call('events')).items[0].state,'failed');
});
test('disabled, conflicting, old, multiline control and unauthorized manual sends fail closed',async t=>{
  const w=fixture(t),draft={room,text:'模拟文字'};
  await assert.rejects(createDesk(w.db,{...w.opts,canSend:false})({op:'text.preview',params:draft,actor:alice}));
  for(const fields of [{room:'group:99'},{room:'private:109'},{text:'[CQ:at,qq=all]'},{text:'  '},{text:'x'.repeat(501)},{text:'密钥=abc'},{actor:bob}]){
    await assert.rejects(w.call('text.preview',{...draft,...fields}));
  }
  const a=await w.call('text.preview',draft);
  w.advance(60000);await assert.rejects(w.call('text.send',{ticket:a.ticket}));
  const b=await w.call('text.preview',draft);
  await w.call('room.mode',{room,mode:'paused',revision:0});
  await assert.rejects(w.call('text.send',{ticket:b.ticket}));
  await w.call('room.mode',{room,mode:'auto',revision:1});
  w.offline();await assert.rejects(w.call('text.preview',draft));
  assert.equal(w.sent.length,0);
});
test('a failed directory check does not grant access or repeatedly request contact data',async t=>{
  let hits=0;
  const w=fixture(t,{directory:async()=>{hits++;throw new Error('offline');}});
  const r=await w.call('rooms');
  assert.equal(r.rooms.length,2);
  await w.call('rooms');assert.equal(hits,1);
  w.advance(60000);await w.call('rooms');assert.equal(hits,2);
});
test('contact lookup uses only local identity and two read routes, filtering names in memory',async()=>{
  const called=[];
  const fetchImpl=async(url,options)=>{
    const route=new URL(url).pathname;
    called.push(route);
    assert.deepEqual(JSON.parse(options.body),{});
    return Response.json({status:'ok',retcode:0,data:{
      '/get_login_info':{user_id:102},'/get_status':{online:true,good:true},
      '/get_group_list':[{group_id:11,group_name:'微风社'},{group_id:12,group_name:'旧'}],
      '/get_friend_list':[{user_id:103,remark:'小树',nickname:'木'},{user_id:105,nickname:'无关'}]
    }[route]});
  };
  const get=directoryReader({selfId:'102',onebot:{baseUrl:'http://127.0.0.1:1234',token:'synthetic'},fetchImpl});
  const book=await get(new Set([room,peer]));
  assert.deepEqual([...book.groups],[['11','微风社']]);
  assert.deepEqual([...book.friends],[['103','小树']]);
  assert.deepEqual(called,['/get_login_info','/get_status','/get_group_list','/get_friend_list']);
});
test('desk protocol accepts flat typed requests only and never treats browser keys as identities',()=>{
  assert(validAction({op:'rooms',params:{}}));
  assert(validPacket({actor:alice,op:'summary',params:{}}));
  for(const candidate of [null,{},[],{op:'rooms',params:{a:{}}},{op:'rooms',params:{x:null}},{op:'run',params:{}},
    {op:'rooms',params:{},actor:alice},{op:'thread',params:{constructor:'x'}}])assert(!validAction(candidate));
  assert(!validPacket({actor:'admin',op:'summary',params:{}}));
});
test('local control socket serves only one bounded operation and sanitizes handler failures',{skip:process.platform==='win32'},async t=>{
  const dir=mkdtempSync(join(tmpdir(),'stars-'));
  const path=join(dir,'test.sock');
  const w=fixture(t);
  const server=controlBridge(packet=>w.dispatch(packet));
  server.listen(path);await once(server,'listening');
  t.after(async()=>{await new Promise(resolve=>server.close(resolve));rmSync(dir,{force:true,recursive:true});});
  assert.equal((await requestControl(path,{op:'rooms',params:{},actor:alice})).rooms.length,2);
  await assert.rejects(requestControl(path,{op:'room.mode',params:{revision:2,mode:'auto',room},actor:alice}),{code:'stale'});
  assert.equal(size(w.db,'select count(*) from ledger'),0);
});
