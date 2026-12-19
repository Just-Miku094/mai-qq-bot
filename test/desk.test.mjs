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
test('message search uses the read channel and never contacts QQ, marks read or calls the model',async t=>{
  let called=0;
  const w=fixture(t,{directory:async()=>{called++;}});
  const op='messages.search',params={q:'收到',type:'all',kind:'all',day:''};
  assert(validAction({op,params}));
  assert(validPacket({op,params,actor:alice}));
  w.offline();
  const changes=()=>w.db.prepare('SELECT total_changes() n').get().n;
  const before=changes();
  const result=await w.call(op,params);
  assert.deepEqual(result.items.map(x=>x.room),[peer,room]);
  assert.equal(changes(),before);assert.equal(called,0);
  assert.deepEqual(w.generated,[]);assert.deepEqual(w.sent,[]);
  w.lock();await assert.rejects(w.call(op,params),{code:'offline'});
});
test('message search caps concurrent readers per device and releases them after failures',async t=>{
  const w=fixture(t),op='messages.search',p={q:'收到'};
  const one=w.call(op,p),two=w.call(op,p,bob);
  const again=w.call(op,p),third=w.call(op,p,'3'.repeat(64));
  await Promise.all([one,two,assert.rejects(again,{code:'busy'}),assert.rejects(third,{code:'busy'})]);
  await assert.rejects(w.call(op,{q:' '}));
  assert.equal((await w.call(op,p)).items.length,2);
});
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
test('voice status is scoped and read only, even for deleted or disabled rooms',async t=>{
  const w=fixture(t);
  const read=(room)=>w.call('voice.status',{room});
  const before=size(w.db,'SELECT total_changes()');
  const first=await read(room);
  assert.equal(first.reason,null);assert.equal(first.window.here,0);
  assert.equal(first.window.until,first.at);
  for(const other of ['private:109','private:101','group:12','group:011','unknown',null])
    await assert.rejects(read(other));
  await assert.rejects(w.call('voice.status',{room,now:0}));
  assert.equal(size(w.db,'SELECT total_changes()'),before);
  assert.equal((await w.call('events')).log.length,0);
  await w.call('room.settings',{room,wake:-1,textOnly:true,revision:0});
  assert.equal((await read(room)).reason,'room-text');
  assert.equal((await read(peer)).reason,null);
  await w.call('room.mode',{room,mode:'paused',revision:1});
  assert.equal((await read(room)).reason,'room');
  w.offline();assert.equal((await read(peer)).reason,'connection');
  await w.call('pause',{paused:true,revision:2});
  assert.equal((await read(room)).reason,'global');
  setProperty(w.db,'policy',{...property(w.db,'policy'),groupDeny:['11']});
  await assert.rejects(read(room));
  w.lock();await assert.rejects(read(peer),{code:'offline'});
  assert.deepEqual(w.sent,[]);assert.deepEqual(w.generated,[]);
});
test('voice status shows the later of global, local and rolling limits without disclosing callers',async t=>{
  const w=fixture(t);
  const at=w.clock(),p=property(w.db,'policy'),hour=3600000;
  setProperty(w.db,'policy',{...p,speechHour:3,speechRoom:2});
  const insert=w.db.prepare('INSERT INTO voice_calls VALUES(?,?,?,?)');
  insert.run('old',peer,at-hour,'synthesized');
  insert.run('unmapped','unknown',at-hour+100,'imported');
  insert.run('hidden','group:99',at-800000,'failed');
  insert.run('first',room,at-600000,'failed');
  insert.run('second',room,at-240000,'synthesized');
  const read=(key=room)=>w.call('voice.status',{room:key});
  const initial=await read();
  assert.equal(initial.window.attempts,4);assert.equal(initial.window.here,3);
  assert(initial.window.globalFull&&initial.window.roomFull);
  assert.equal(initial.window.until,at+hour-600000);
  assert.equal(initial.window.unknown,1);
  assert.equal((await read(peer)).window.until,at+hour-800000);
  assert.equal(initial.reason,'hourly');
  assert.doesNotMatch(JSON.stringify(initial),/group:99|hidden|unmapped|synthesized|failed/);
  w.advance(hour-600000-1);
  assert.equal((await read()).reason,'hourly');
  w.advance(1);assert.equal((await read()).reason,null);
  assert.equal((await read()).window.unknown,0);
  assert.equal((await w.call('summary')).usage.providerRemaining,null);
});
test('speech availability includes serialized calls, partial failures and manual provider holds',async t=>{
  const w=fixture(t),at=w.clock();
  const read=(key=room)=>w.call('voice.status',{room:key});
  w.db.prepare("INSERT INTO voice_calls VALUES('slot',?,?,'reserved')").run(room,at);
  assert.equal((await read()).window.until,at+90000);
  assert.equal((await read(peer)).window.until,at+45000);
  w.db.exec("UPDATE voice_calls SET status='failed'");
  assert.equal((await read(peer)).window.until,at+5000);
  w.advance(5000);
  assert.equal((await read(peer)).reason,null);assert.equal((await read()).reason,'cooldown');
  assert.equal((await read()).window.here,1);
  w.db.prepare("INSERT INTO holds VALUES('fish','limited',?,?)").run(at,at+92000);
  assert.equal((await read()).reason,'paused');
  assert.equal((await read()).window.until,at+92000);
  w.db.exec("UPDATE holds SET until_ms=0,code='verification'");
  assert.equal((await read()).window.until,null);
  w.db.exec("DELETE FROM holds");
  w.advance(85000);assert.equal((await read()).reason,null);
  assert.equal((await w.call('summary')).usage.voice.attempts,1);
  assert.equal((await w.call('events')).log.length,0);
});
test('no Japanese line, rejected line, mix and failed synthesis have separate explanations',async t=>{
  const w=fixture(t);
  w.ports.speak=async()=>{throw new Error('vendor details');};
  const choices=[['海浪轻轻拍着岸。','','no-line'],['我见到了白色的小猫。','中文稿','filtered'],
    ['试试换个方向走吧。','別の道を歩こう。','balance'],['晚上好呀。','こんばんは。','failed']];
  for(const [i,[text,japanese,reason]] of choices.entries()){
    w.ports.generate=async()=>({text,japanese});
    assert.equal((await w.receive(30+i,{body:i===2?'今日小记':'发语音'})).kind,'text');
    const item=(await w.call('events')).items[0];
    assert.equal(item.trace.voice,reason);
    assert(!JSON.stringify(item).includes('vendor details'));
  }
  assert.equal(size(w.db,'SELECT count(*) FROM voice_calls'),1);
});
test('diagnostics are bounded, validated on both sides and optional on write failure',async t=>{
  const w=fixture(t);
  for(let i=0;i<516;i++)recordTrace(w.db,'evt-'+i,{trigger:'sample',voice:'invented',visual:'internal',stopped:['room'],draft:'never'});
  assert.equal(size(w.db,"SELECT count(*) FROM service_notes WHERE key GLOB 'trace:*'"),512);
  assert(!readTrace(w.db,'evt-3'));
  assert.deepEqual(readTrace(w.db,'evt-4'),{trigger:'sample'});
  const saved=w.db.prepare("SELECT key,value FROM service_notes WHERE key GLOB 'trace:*' LIMIT 1").get();
  assert.match(saved.key,/^trace:[a-f0-9]{64}$/);assert.equal(saved.value,'{"trigger":"sample"}');
  w.db.prepare("UPDATE service_notes SET value=? WHERE key GLOB 'trace:*'").run('{"trigger":"secret","intent":"request","voice":"toString","prompt":"secret"}');
  assert.deepEqual(readTrace(w.db,'evt-4'),{intent:'request'});
  recordTrace(w.db,'evt-4',{visual:'partial',url:'never'});
  assert.deepEqual(readTrace(w.db,'evt-4'),{visual:'partial'});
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
const rosterQuery=(patch={})=>({room,q:'',kind:'all',page:1,...patch});
const directoryOf=roster=>Object.assign(async()=>({groups:new Map(),friends:new Map()}),{roster});
test('connection summaries expose a bounded list of observations without peer data or transport errors',async t=>{
  const w=fixture(t),now=w.clock(),mark=now-6000;
  w.rt.connection=()=>({state:'degraded',reason:'private-failure',heartbeat:now-3000,
    link:{code:'unstable',since:now-3000,lastGood:mark,changes:[{code:'unstable',at:now-3000,who:'private-name'},
      {code:'ready',at:mark},{code:'private-failure',at:now},{code:'offline',at:now+1},null]}});
  const before=size(w.db,'SELECT total_changes()');
  const s=await w.call('summary');
  assert.deepEqual(s.link.changes,[{code:'unstable',at:now-3000},{code:'ready',at:mark}]);
  assert.equal(s.link.lastGood,mark);assert.equal(s.ready,false);
  for(const v of [s,await w.call('rooms'),await w.call('voice.status',{room}),await w.call('room.status',{room})]){
    assert.equal(v.link.code,'unstable');
    assert.doesNotMatch(JSON.stringify(v),/private-name|private-failure/);
    if(v!==s)assert(!('changes' in v.link));
  }
  w.rt.connection=()=>({state:'degraded',link:{code:'ready'}});
  const unknown=await w.call('room.status',{room});
  assert.equal(unknown.link.code,'degraded');assert.equal(unknown.ready,false);
  w.rt.connection=()=>({state:'private-failure',heartbeat:'untrusted'});
  assert.equal((await w.call('summary')).connection,'idle');
  assert.equal((await w.call('summary')).heartbeat,0);
  assert.equal(size(w.db,'SELECT total_changes()'),before);
  assert.deepEqual(w.sent,[]);assert.deepEqual(w.generated,[]);
});
test('room status never loads a roster, never extends its lifetime and respects holds, reconnects and scope',async t=>{
  let hits=0,signal=new AbortController();
  const w=fixture(t,{directory:directoryOf(async()=>{hits++;return [{person:'104',role:'admin'}];})});
  w.rt.connectionSignal=()=>signal.signal;
  const read=(r=room)=>w.call('room.status',{room:r});
  assert(validAction({op:'room.status',params:{room}}));
  for(const r of ['group:12','private:109','group:011',null])await assert.rejects(read(r));
  await assert.rejects(w.call('room.status',{room,snapshot:1}));
  assert(!('roster' in await read(peer)));
  assert.equal((await read()).roster,'available');
  assert.equal((await w.call('members',{room})).status.snapshot,0);
  assert.equal(hits,0);
  const first=await w.call('roster',rosterQuery());
  assert.equal((await read()).snapshot,first.at);
  signal.abort();
  assert.equal((await read()).roster,'waiting');assert.equal((await read()).snapshot,0);
  signal=new AbortController();
  assert.equal((await read()).snapshot,0);
  const next=await w.call('roster',rosterQuery());
  w.advance(179999);assert.equal((await read()).snapshot,next.at);
  w.advance(1);assert.equal((await read()).snapshot,0);
  w.db.prepare("INSERT INTO holds VALUES('onebot','limited',?,?)").run(w.clock(),w.clock()+3000);
  assert.equal((await read()).roster,'waiting');assert.equal((await read()).link.hold,true);
  assert.equal((await read()).ready,false);
  w.advance(3000);assert.equal((await read()).roster,'available');
  w.offline();assert.equal((await w.call('members',{room})).status.roster,'waiting');
  setProperty(w.db,'policy',{...property(w.db,'policy'),groupDeny:['11']});
  await assert.rejects(read());assert.equal(hits,2);
  w.lock();await assert.rejects(read(peer),{code:'offline'});
});
test('room status represents pending reads and failed lookup cooldown without exposing or retrying the lookup',async t=>{
  let release,hits=0;
  const w=fixture(t,{directory:directoryOf(()=>{hits++;return new Promise((_,reject)=>{release=reject;});})});
  const read=()=>w.call('room.status',{room});
  const work=w.call('roster',rosterQuery());
  assert.equal((await read()).roster,'reading');
  release(new Error('private-error'));await assert.rejects(work,{code:'offline'});
  const after=await read();
  assert.equal(after.roster,'cooldown');assert.equal(after.retryAt,w.clock()+60000);
  assert.doesNotMatch(JSON.stringify(after),/private-error|group:11/);
  w.advance(59999);assert.equal((await read()).roster,'cooldown');
  w.advance(1);assert.equal((await read()).roster,'available');assert.equal(hits,1);
  const isolated=fixture(t);
  assert.equal((await isolated.call('room.status',{room})).roster,'unsupported');
});
const accountRow={group_id:11,user_id:102,nickname:'测试助手',role:'member'};
const commonRow={group_id:11,user_id:103,card:'小舟',nickname:'水草',role:'admin'};
function protocol(rows,{swap=false,good=true}={}){
  const calls=[];
  let attempts=0;
  const dir=directoryReader({selfId:'102',onebot:{baseUrl:'http://127.0.0.1:1245',token:'synthetic'},
    fetchImpl:async(url,opts)=>{
      const u=new URL(url);
      calls.push(u.pathname);
      assert.equal(u.origin,'http://127.0.0.1:1245');
      assert.equal(opts.method,'POST');assert.equal(opts.redirect,'error');assert.equal(opts.credentials,'omit');
      if(u.pathname==='/get_group_member_list'){
        assert.deepEqual(JSON.parse(opts.body),{group_id:11});
        return Response.json({status:'ok',retcode:0,data:rows});
      }
      assert.deepEqual(JSON.parse(opts.body),{});
      if(u.pathname==='/get_login_info')return Response.json({status:'ok',retcode:0,data:{user_id:swap&&attempts++?200:102}});
      assert.equal(u.pathname,'/get_status');
      return Response.json({status:'ok',retcode:0,data:good===null?{online:true}:{online:true,good}});
    }});
  return {dir,calls};
}
test('current roster requires positive login, group, membership and a second identity check',async()=>{
  const {dir,calls}=protocol([accountRow,{...commonRow,age:28,title:'never',area:'never'}]);
  const yes=()=>true;
  const unsafeGroup='group:'+(BigInt(Number.MAX_SAFE_INTEGER)+2n);
  for(const key of [peer,'group:011',unsafeGroup,'/invalid'])await assert.rejects(dir.roster(key,yes));
  await assert.rejects(dir.roster(room,()=>false));assert.equal(calls.length,0);
  assert.deepEqual(await dir.roster(room,yes),[{person:'103',card:'小舟',nickname:'水草',role:'admin'}]);
  assert.deepEqual(calls,['/get_login_info','/get_status','/get_group_member_list','/get_login_info','/get_status']);
  for(const bad of [null,[],[accountRow,commonRow,commonRow],[accountRow,{...commonRow,group_id:12}],
    [accountRow,{...commonRow,group_id:null}],[commonRow],[accountRow,null],[accountRow,{...commonRow,user_id:'0123'}]])
    await assert.rejects(protocol(bad).dir.roster(room,yes));
  for(const opts of [{swap:true},{good:false},{good:null}])await assert.rejects(protocol([accountRow,commonRow],opts).dir.roster(room,yes));
});
test('roster is requested only by an explicit group read and never expands conversation access',async t=>{
  let hits=0;
  const w=fixture(t,{directory:directoryOf(async(key,stillAllowed)=>{
    hits++;assert.equal(key,room);assert(stillAllowed());
    return [{person:'102',card:'测试助手'},{person:'103',card:'小 舟',nickname:'海草',role:'admin'},
      {person:'105',nickname:'清风',role:'owner'},{person:'106',nickname:'blocked'},
      {person:'107',nickname:'deleted'},{person:'108',nickname:'private deny'},
      {person:'110',card:'https://example.invalid',nickname:'token:secret',role:'never'}];
  })});
  w.db.prepare("INSERT INTO people VALUES('107','',0,0,0,NULL,NULL,0,?)").run('{"deleted":true}');
  setProperty(w.db,'policy',{...property(w.db,'policy'),blocked:['106'],privateDeny:['108']});
  const before=size(w.db,'SELECT total_changes()');
  await w.call('rooms');await w.call('members',{room});assert.equal(hits,0);
  for(const bad of [{room:peer},{room:'group:13'},{room:'group:12'},{room:'group:011'},{q:'\t'},{q:'x'.repeat(101)},
    {page:-1},{page:1.2},{page:301},{role:'manager'},{kind:'unknown'},{group_id:11},{actor:alice},{q:null}])
    await assert.rejects(w.call('roster',rosterQuery(bad)));
  assert.equal(hits,0);
  const data=await w.call('roster',rosterQuery());
  assert.equal(data.total,3);assert.equal(data.managers,2);assert.equal(data.active,1);
  assert.deepEqual(data.members.map(x=>x.person),['105','103','110']);
  assert.equal(data.members[2].name,'110');assert.equal(data.members[2].role,'unknown');
  assert.equal(data.members[1].count,1);assert.equal(data.members[0].count,0);
  assert.doesNotMatch(JSON.stringify(data),/never|blocked|deleted|测试助手|private deny|secret|example|alias/);
  for(const [patch,n] of [[{q:'小 舟'},1],[{q:'海草'},1],[{q:'１０５'},1],[{q:'secret'},0],[{kind:'active'},1],
    [{kind:'leaders'},2],[{kind:'quiet'},2],[{kind:'quiet',q:'海草'},0]])
    assert.equal((await w.call('roster',rosterQuery(patch))).matched,n);
  await assert.rejects(w.call('thread',{room:'private:105'}));
  await assert.rejects(w.call('text.preview',{room:'private:105',text:'模拟'}));
  assert.equal(size(w.db,'SELECT total_changes()'),before);
  assert.equal(hits,1);assert.equal(w.sent.length,0);
});
test('cached roster filters blocked people again and never serves an offline or closed desk',async t=>{
  const w=fixture(t,{directory:directoryOf(async()=>[{person:'105',role:'member'},{person:'103',role:'admin'}])});
  const read=()=>w.call('roster',rosterQuery());
  assert.equal((await read()).total,2);
  const p=property(w.db,'policy');
  setProperty(w.db,'policy',{...p,blocked:['105']});assert.equal((await read()).total,1);
  setProperty(w.db,'policy',{...p,groupDeny:['11']});await assert.rejects(read());
  setProperty(w.db,'policy',p);w.offline();
  await assert.rejects(read(),{code:'offline'});
  assert.equal((await w.call('members',{room})).members.length,1);
  w.lock();await assert.rejects(read(),{code:'offline'});
});
test('roster loads are coalesced, bounded and expire, keeping pages and safe filters consistent',async t=>{
  let calls=0;
  const w=fixture(t,{directory:directoryOf(async()=>{
    calls++;
    return Array.from({length:92},(_,i)=>({person:String(i+200),nickname:'测试者'+i,role:'member'}));
  })});
  const get=(page,actor)=>w.call('roster',rosterQuery({page}),actor);
  const data=await Promise.all([get(1,alice),get(2,bob),get(3,alice)]);
  assert.equal(calls,1);
  assert.deepEqual(data.map(x=>x.members.length),[40,40,12]);
  assert.equal(new Set(data.flatMap(x=>x.members.map(p=>p.person))).size,92);
  assert.equal((await get(300)).page,3);
  assert(data.every(d=>d.pages===3&&d.expires-d.at===180000));
  w.advance(179999);await get(1);assert.equal(calls,1);
  w.advance(1);await get(1);assert.equal(calls,2);
});
test('a transport reconnect invalidates the member cache, including in-flight results',async t=>{
  let calls=0,link=new AbortController(),release;
  const w=fixture(t,{directory:directoryOf(async()=>{
    calls++;
    if(calls===2)return new Promise(resolve=>{release=resolve;});
    return [{person:'103',role:'member',card:'小舟'.repeat(40)}];
  })});
  w.rt.connectionSignal=()=>link.signal;
  const read=()=>w.call('roster',rosterQuery());
  const first=await read();assert.equal(first.members[0].card.length,80);
  link.abort();link=new AbortController();
  const pending=read();await Promise.resolve();
  link.abort();link=new AbortController();release([{person:'103',role:'owner',card:'stale'}]);
  await assert.rejects(pending,{code:'offline'});
  assert.equal((await read()).members[0].role,'member');
  assert.equal(calls,3);
});
test('returning to an open roster only rechecks the same snapshot and cannot refresh QQ',async t=>{
  let calls=0,link=new AbortController();
  const w=fixture(t,{directory:directoryOf(async()=>{
    calls++;return [{person:'103',role:'member'},{person:'105',role:'admin'}];
  })});
  w.rt.connectionSignal=()=>link.signal;
  const get=snapshot=>w.call('roster',rosterQuery({snapshot}));
  for(const bad of [null,-1,0,'1',false,1.2])await assert.rejects(get(bad),{code:'invalid'});
  await assert.rejects(get(w.clock()),{code:'expired'});assert.equal(calls,0);
  const first=await w.call('roster',rosterQuery());
  const p=property(w.db,'policy');
  setProperty(w.db,'policy',{...p,blocked:['105']});
  w.advance(45000);
  const resumed=await get(first.at);
  assert.equal(resumed.total,1);assert.equal(resumed.remaining,135000);
  assert.equal(resumed.members[0].person,'103');
  await assert.rejects(get(first.at+1),{code:'expired'});
  link.abort();link=new AbortController();
  await assert.rejects(get(first.at),{code:'expired'});assert.equal(calls,1);
  const next=await w.call('roster',rosterQuery());
  await assert.rejects(get(first.at),{code:'expired'});
  w.advance(180000);await assert.rejects(get(next.at),{code:'expired'});
  assert.equal(calls,2);assert.equal(w.sent.length,0);
});
test('roster failure is not retried by searching and revocation during a request discards it',async t=>{
  let hits=0;
  const w=fixture(t,{directory:directoryOf(async()=>{hits++;throw new Error('private response');})});
  for(const q of ['','a','b'])await assert.rejects(w.call('roster',rosterQuery({q})),{code:'offline',message:'Control refused'});
  assert.equal(hits,1);w.advance(60000);
  await assert.rejects(w.call('roster',rosterQuery()));assert.equal(hits,2);
  let release;
  const target=fixture(t,{directory:directoryOf(()=>new Promise(resolve=>{release=resolve;}))});
  const work=target.call('roster',rosterQuery());await Promise.resolve();
  target.lock();release([{person:'203',card:'never'}]);await assert.rejects(work,{code:'offline'});
  assert.equal(size(target.db,'SELECT count(*) FROM ledger'),0);
});
test('desk protocol accepts flat typed requests only and never treats browser keys as identities',()=>{
  assert(validAction({op:'voice.status',params:{room}}));
  assert(validAction({op:'roster',params:rosterQuery()}));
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
