import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash,randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as pause } from 'node:timers/promises';
import { MAX_WEBHOOK_BYTES,createPorts } from '../src/ports/index.mjs';
import { eventFrames,controlFrame } from '../src/ports/ws-frames.mjs';
import { forwardEvents } from '../src/ports/ws-events.mjs';
import { createRuntime,bindAccount } from '../src/runtime.mjs';
import { createDesk } from '../src/control/desk.mjs';
import { open,setProperty,size } from '../src/storage.mjs';
import { policy } from '../src/policy.mjs';
import { canMerge } from '../src/sequence.mjs';
import {png} from '../fixtures/pixel.mjs';

const start=1_900_000_000_000,now=()=>start;
const wsSecret=randomBytes(24).toString('hex'),apiSecret=randomBytes(24).toString('hex');
const account='102';
const uri=port=>'ws://127.0.0.1:'+port;
const login=(self=102)=>({status:'ok',retcode:0,data:{user_id:self}});
const lifecycle=(fields={})=>({post_type:'meta_event',meta_event_type:'lifecycle',sub_type:'connect',self_id:102,time:start/1000,...fields});
const beat=(good=true,online=true)=>lifecycle({meta_event_type:'heartbeat',interval:15000,status:{online,good}});
const chat=(n=1,extra={})=>({time:start/1000,post_type:'message',message_type:'group',group_id:11,
  self_id:102,user_id:101,message_id:n,message:'[CQ:at,qq=102]今天过得怎么样呀',...extra});
const recall=(n=1)=>({post_type:'notice',notice_type:'group_recall',time:start/1000,group_id:11,
  self_id:102,user_id:101,message_id:n});
const response=obj=>new Response(JSON.stringify(obj),{headers:{'content-type':'application/json'}});
const decision=()=>response({candidates:[{finishReason:'STOP',content:{parts:[
  {text:JSON.stringify({text:'今天刚散完步回来。',japanese:'',sticker:''})}
]}}]});

function frame(value,opcode=1,fin=true){
  const data=Buffer.isBuffer(value)?value:Buffer.from(JSON.stringify(value));
  const n=data.length;
  const header=Buffer.alloc(n<=125?2:n<=65535?4:10);
  header[0]=(fin?128:0)|opcode;
  header[1]=n<=125?n:n<=65535?126:127;
  if(n>65535)header.writeBigUInt64BE(BigInt(n),2);
  else if(n>125)header.writeUInt16BE(n,2);
  return Buffer.concat([header,data]);
}
function unmask(data){
  assert.ok(data.length>=6 && (data[1]&128) && data.length===(data[1]&127)+6);
  const bytes=Buffer.from(data.subarray(6));
  for(let i=0;i<bytes.length;i++)bytes[i]^=data[2+(i%4)];
  return {opcode:data[0],bytes};
}
function recorder(){
  const objects=[],controls=[];
  const reader=eventFrames({onText:value=>{objects.push(value);},onControl:(n,b)=>{controls.push([n,b]);}});
  return {...reader,objects,controls};
}

test('split transport headers, text continuations and interleaved controls reassemble exact UTF-8 once',()=>{
  const original=chat(7,{message:'猫🐾'.repeat(12)}),data=Buffer.from(JSON.stringify(original));
  const split=data.indexOf(Buffer.from('🐾'))+2;
  const ping=Buffer.from('alive');
  const packet=Buffer.concat([frame(data.subarray(0,split),1,false),frame(ping,9),
    frame(data.subarray(split),0),frame(lifecycle()),frame(beat()),frame(Buffer.of(3,232),8),frame(chat())]);
  for(const step of [1,2,3,19,packet.length]){
    const r=recorder();
    for(let i=0;i<packet.length&&r.controls.length<2;i+=step)r.push(packet.subarray(i,i+step));
    assert.deepEqual(r.objects,[original,lifecycle(),beat()]);
    assert.deepEqual(r.controls,[[9,ping],[8,Buffer.of(3,232)]]);
    assert.equal(r.partial(),false);
  }
});

test('frame budget covers extended lengths and every fragment before allocating payloads',()=>{
  for(const length of [125,126,65535,65536,MAX_WEBHOOK_BYTES]){
    const obj={line:'a'.repeat(length-11)},packet=frame(obj),r=recorder();
    assert.equal(Buffer.byteLength(JSON.stringify(obj)),length);
    for(let pos=0;pos<packet.length;pos+=1307)r.push(packet.subarray(pos,pos+1307));
    assert.deepEqual(r.objects,[obj]);
  }
  const large=Buffer.alloc(10);
  large[0]=129;large[1]=127;large.writeBigUInt64BE(BigInt(MAX_WEBHOOK_BYTES)+1n,2);
  assert.throws(()=>recorder().push(large));
  const split=recorder();
  split.push(frame(Buffer.alloc(MAX_WEBHOOK_BYTES),1,false));
  assert.equal(split.partial(),true);
  assert.throws(()=>split.push(Buffer.of(128,1)));
  const fragments=recorder();
  fragments.push(Buffer.of(1,0));
  for(let n=1;n<1024;n++)fragments.push(Buffer.of(0,0));
  assert.throws(()=>fragments.push(Buffer.of(128,0)));
});

test('invalid masks, continuation order, control lengths, close codes, text and binary all stop the stream',()=>{
  for(const bad of [Buffer.of(129,128),Buffer.of(193,0),Buffer.of(128,0),Buffer.of(9,0),Buffer.of(130,0),
    Buffer.of(139,0),Buffer.of(137,126,0,126),Buffer.of(129,126,0,120),Buffer.of(129,127,0,0,0,0,0,0,0,1),
    Buffer.of(129,127,0,0,0,1,0,0,0,0),Buffer.of(1,0,129,0),frame(Buffer.of(1),8),
    frame(Buffer.of(3,237),8),frame(Buffer.of(3,232,255),8),frame(Buffer.of(255)),frame(null),frame([]),
    frame('not an event'),frame(Buffer.from('{'))]){
    const r=recorder();
    assert.throws(()=>r.push(bad));
    assert.equal(r.objects.length,0);
  }
  for(const opcode of [8,9,10]){
    const b=Buffer.alloc(125,0x1b);
    assert.deepEqual(unmask(controlFrame(opcode,b)),{opcode:128+opcode,bytes:b});
  }
  assert.throws(()=>controlFrame(1,Buffer.from('hello')));
  assert.throws(()=>controlFrame(10,Buffer.alloc(126)));
});

async function eventually(predicate,ms=4500){
  const end=performance.now()+ms;
  while(!predicate()&&performance.now()<end)await pause(5);
  assert.ok(predicate(),'expected condition was not reached');
}

// Fake local server, never a QQ connection. Captures no tokens beyond a boolean check.
async function peer(t,options={}){
  const server=createServer(),sockets=[],requests=[],frames=[];
  server.on('upgrade',(req,socket)=>{
    socket.on('error',()=>{});
    socket.on('data',data=>frames.push(data));
    sockets.push(socket);
    requests.push({path:req.url,token:req.headers.authorization==='Bearer '+wsSecret,
      version:req.headers['sec-websocket-version'],noExtra:!req.headers['sec-websocket-extensions']});
    if(options.status){
      socket.end('HTTP/1.1 '+options.status+' Failed\r\n'+(options.extra??'')+'Content-length: 0\r\nConnection: close\r\n\r\n');
      return;
    }
    const accept=createHash('sha1').update(req.headers['sec-websocket-key']+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    const response='HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n'+
      'Sec-WebSocket-Accept: '+(options.wrongKey?'wrong':accept)+'\r\n'+(options.extra??'')+'\r\n';
    socket.write(Buffer.concat([Buffer.from(response),...(options.head??[lifecycle()]).map(x=>frame(x))]));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(async()=>{for(const socket of sockets)socket.destroy();await new Promise(resolve=>server.close(resolve));});
  return {requests,sockets,frames,url:uri(server.address().port),write(...items){
    sockets.at(-1).write(Buffer.concat(items.map(x=>Buffer.isBuffer(x)?x:frame(x))));
  }};
}
function makeStream(t,server,override={}){
  const accepted=[],friends=[];
  const stream=forwardEvents({config:{url:server.url,token:wsSecret},selfId:account,clock:now,
    verifyIdentity:async()=>({online:true,good:true}),engine:{accept:async e=>{accepted.push(e);return {reason:'saved'};}},
    onFriend:request=>friends.push(request),...override});
  t.after(stream.close);
  return {stream,accepted,friends};
}
test('only loopback event and root endpoints accept a token, never query, foreign host or API endpoints',()=>{
  const args={engine:{accept(){}},verifyIdentity:async()=>{},selfId:account};
  const config=url=>({url,token:wsSecret});
  for(const url of ['ws://localhost:1001','wss://127.0.0.1:1001','ws://0.0.0.0:1001','ws://127.0.0.1:0',
    'ws://127.0.0.1:65536','ws://127.0.0.1','ws://127.0.0.1:81/api','ws://127.0.0.1:81/?access_token=x',
    'ws://127.0.0.1:81/#x','ws://a@127.0.0.1:81','ws://[::ffff:127.0.0.1]:1234/event','ws://127.0.0.1:12/a/../event']){
    assert.throws(()=>forwardEvents({...args,config:config(url)}),/local/);
  }
  for(const token of [null,'','\nunsafe','one two'])assert.throws(()=>forwardEvents({...args,config:{url:uri(1),token}}));
  for(const url of ['ws://[::1]:1/event/',uri(1),uri(2)+'/event',uri(3)+'/']){
    const stream=forwardEvents({...args,config:config(url)});
    assert.equal(stream.status().state,'idle');
    stream.close();
  }
});

test('real loopback upgrade uses an authorization header, handles sorted events, replies only to control frames',async t=>{
  const server=await peer(t,{head:[lifecycle(),chat(1),beat()]});
  const {stream,accepted,friends}=makeStream(t,server,{config:{url:server.url+'/event',token:wsSecret}});
  assert.equal(server.requests.length,0);
  await stream.start();
  assert.equal(stream.ready(),true);
  assert.throws(()=>stream.start());
  assert.deepEqual(server.requests,[{path:'/event',token:true,version:'13',noExtra:true}]);
  const ping=Buffer.from('echo this');
  server.write({status:'ok',echo:1},chat(2,{time:start/1000-121}),chat(3,{message:[
    {type:'image',data:{file:'item',url:'https://example.invalid/image'}}]}),
    {post_type:'request',request_type:'friend',flag:'demo-only',user_id:105,self_id:102,time:start/1000},
    frame(ping,9),recall(3));
  await eventually(()=>server.frames.length>0&&accepted.length===3);
  assert.deepEqual(accepted.map(e=>[e.upstream,e.kind]),[['1','message'],['3','message'],['3','recall']]);
  assert.equal(accepted[1].eventDigest,undefined);
  assert.equal(accepted[1].media[0].kind,'image');
  assert.equal(friends.length,1);
  assert.doesNotMatch(JSON.stringify(friends),/demo-only/);
  assert.deepEqual(unmask(Buffer.concat(server.frames)),{opcode:138,bytes:ping});
  assert.equal(stream.status().heartbeat,start);
  assert.ok(!JSON.stringify(stream.status()).includes(wsSecret));
  const old=accepted[0].connection;
  stream.close();
  assert.equal(old.aborted,true);
  assert.equal(stream.status().state,'closed');
});
test('redirects, denials, limited, wrong handshake or unsupported extensions never retry or receive',async t=>{
  for(const [options,reason] of [[{status:302},'handshake'],[{status:403},'denied'],[{status:429},'limited'],
    [{wrongKey:true},'handshake'],[{extra:'Sec-WebSocket-Extensions: permessage-deflate\r\n'},'handshake'],
    [{extra:'Sec-WebSocket-Protocol: foreign\r\n'},'handshake'],[{extra:'X-Self-ID: 103\r\n'},'identity'],
    [{extra:'X-Self-ID: 102\r\nX-Self-ID: 103\r\n'},'identity']]){
    const server=await peer(t,options);
    const {stream,accepted}=makeStream(t,server);
    await assert.rejects(stream.start(),new RegExp(reason));
    assert.equal(stream.status().state,'blocked');
    assert.equal(stream.status().attempts,0);
    assert.equal(accepted.length,0);
    assert.equal(server.requests.length,1);
  }
});
test('a server retry-after delay survives upgrade refusal without initiating another request',async t=>{
  const server=await peer(t,{status:429,extra:'Retry-After: 900\r\n'}),holds=[];
  const {stream}=makeStream(t,server,{onBlocked:error=>holds.push(error)});
  await assert.rejects(stream.start(),/limited/);
  assert.deepEqual(holds,[{code:'limited',retryAt:start+900000}]);
  assert.equal(stream.status().attempts,0);
  assert.equal(server.requests.length,1);
});

test('no implicit trust before lifecycle, wrong-account handshake and foreign events stop receipt',async t=>{
  for(const [head,why] of [[[chat()],'unconfirmed'],[[lifecycle({time:1}),chat()],'unconfirmed'],
    [[lifecycle({self_id:103})],'identity'],[[lifecycle({sub_type:'disable'})],'disabled'],
    [[{...beat(),interval:0}],'protocol']]){
    const server=await peer(t,{head});
    const {stream,accepted}=makeStream(t,server);
    await assert.rejects(stream.start(),new RegExp(why));
    assert.equal(accepted.length,0);
    assert.equal(stream.status().state,'blocked');
  }
  const server=await peer(t);
  const {stream,accepted}=makeStream(t,server);
  await stream.start();
  server.write(chat(1,{self_id:103}),chat(2));
  await eventually(()=>stream.status().state==='blocked');
  assert.equal(stream.status().reason,'identity');
  assert.equal(accepted.length,0);
});
test('only accepted changes appear in the bounded connection history, with no stale permission',async t=>{
  let stamp=start;
  const server=await peer(t);
  const {stream}=makeStream(t,server,{clock:()=>stamp,verifyIdentity:async()=>({online:true,good:false})});
  await stream.start();
  const link=()=>stream.status().link;
  assert.equal(link().code,'unstable');assert.equal(link().lastGood,0);
  const send=async(offset,good,online,code)=>{
    stamp=start+offset*1000;
    server.write({...beat(good,online),time:stamp/1000});
    await eventually(()=>link().code===code&&stream.status().heartbeat===stamp);
    assert.equal(stream.ready(),code==='ready');
  };
  await send(1,true,true,'ready');
  const old=stream.signal();
  await send(2,true,true,'ready');
  assert.equal(link().since,start+1000);assert.equal(link().lastGood,start+2000);
  await send(3,false,true,'unstable');
  assert.ok(old.aborted);assert.equal(stream.signal(),undefined);
  await send(4,false,false,'offline');
  server.write({...beat(true,true),time:start/1000+4},{...beat(false,true),time:start/1000+4});
  await send(5,false,false,'offline');
  assert.equal(link().since,start+4000);
  assert.equal(link().lastGood,start+2000);
  await send(6,true,true,'ready');
  await send(7,false,true,'unstable');
  await send(8,true,true,'ready');
  assert.notEqual(stream.signal(),old);
  const list=link().changes;
  assert.deepEqual(list.map(x=>x.code),['ready','unstable','ready','offline','unstable','ready']);
  assert(list.every(x=>Object.keys(x).sort().join(' ')==='at code'));
  list[0].code='blocked';list.length=0;
  assert.equal(link().changes[0].code,'ready');assert.equal(link().changes.length,6);
  stream.close();assert.equal(link().code,'closed');assert.equal(stream.ready(),false);
});
test('an unhealthy heartbeat withdraws the session, preserves recalls and never reactivates queued work',async t=>{
  const server=await peer(t,{head:[beat(false)],extra:'X-Self-ID: 102\r\n'});
  const {stream,accepted}=makeStream(t,server);
  await stream.start();
  assert.equal(stream.status().state,'degraded');
  assert.equal(stream.ready(),false);
  const next=(offset,good=true)=>({...beat(good),time:start/1000+offset});
  server.write(beat(),chat(1),next(1),chat(2),next(1,false),next(1),lifecycle(),chat(3),recall(2),beat(true,false),chat(4),next(2),chat(5));
  await eventually(()=>accepted.length===6);
  assert.deepEqual(accepted.map(e=>e.kind+e.upstream),['message1','message2','message3','recall2','message4','message5']);
  assert.deepEqual(accepted.map(e=>e.connection.aborted),[true,true,true,true,true,false]);
  assert.equal(canMerge({...accepted[5],seq:2,mention:false},{...accepted[1],seq:1}),false);
  assert.equal(stream.ready(),true);
});
test('storage failure blocks new work and redacts the underlying reason',async t=>{
  const server=await peer(t);
  const {stream}=makeStream(t,server,{engine:{accept(){throw new Error('sensitive');}}});
  await stream.start();
  const signal=stream.signal();
  server.write(chat(),chat(2));
  await eventually(()=>stream.status().state==='blocked');
  assert.equal(stream.status().reason,'storage');
  assert.equal(signal.aborted,true);
  assert.doesNotMatch(JSON.stringify(stream.status()),/sensitive/);
});
test('shutdown before the read-only login check finishes prevents a late connection',async t=>{
  const server=await peer(t);
  let resume;
  const {stream}=makeStream(t,server,{verifyIdentity:()=>new Promise(resolve=>{resume=resolve;})});
  const pending=stream.start();
  assert.equal(stream.status().state,'checking');
  stream.close();resume();
  await assert.rejects(pending,/closed/);
  assert.equal(server.requests.length,0);
  assert.equal(stream.status().state,'closed');
});

async function demo(t,options={}){
  const server=await peer(t);
  let time=start;
  const db=open(':memory:',{create:true});
  setProperty(db,'policy',policy({owner:'101',groupAllow:['11'],privateAllow:['101'],merge:false,...options.policy}));
  setProperty(db,'persona',{role:'虚构的测试角色'});
  bindAccount(db,{selfId:account,now:time});
  const calls={login:0,generation:0,send:0};
  const baseUrl='http://127.0.0.1:4444';
  const fetchImpl=async(url,request)=>{
    if(url.startsWith('https://generativelanguage.googleapis.com/')){
      calls.generation++;
      return options.generate?options.generate():decision();
    }
    if(options.bytes&&[photoLink,photoLink.replace('1407','1406'),clipLink].includes(url)){
      assert.equal(request.credentials,'omit');
      assert.equal(request.headers.authorization,undefined);
      return options.bytes(url);
    }
    assert.equal(request.headers.authorization,'Bearer '+apiSecret);
    assert.equal(request.redirect,'error');
    if(options.faces&&url===baseUrl+'/fetch_sys_faces')return options.faces(request);
    if(options.proof&&url===baseUrl+'/get_msg')return options.proof(request);
    if(url===baseUrl+'/get_login_info'){
      calls.login++;
      assert.equal(request.body,'{}');
      return options.login?options.login():response(login());
    }
    if(url===baseUrl+'/get_status'){
      assert.equal(request.body,'{}');
      if(options.status)return options.status(request.signal);
      return response({status:'ok',retcode:0,data:options.health??{online:true,good:true}});
    }
    assert.ok(url===baseUrl+'/send_group_msg'||url===baseUrl+'/send_private_msg');
    calls.send++;
    if(options.send)return options.send(request,url);
    return response({status:'ok',retcode:0,data:{message_id:700+calls.send}});
  };
  const args={db,selfId:account,fetchImpl,clock:()=>time,enableReminders:true,enableSocial:!!options.social,receivePictures:!!options.pictures,
    convertMedia:options.convertMedia,enableFaces:!!options.faces,
    services:{onebot:{token:apiSecret,baseUrl},gemini:{model:'gemini-example',key:'demo'}},
    eventSocket:{url:server.url,token:wsSecret}};
  if(options.assistant){
    args.assistant=options.assistant;
    delete args.services.gemini;
  }
  const runtime=createRuntime(args);
  t.after(async()=>{await runtime.close();db.close();});
  return {args,server,db,runtime,calls,advance:delta=>{time+=delta;}};
}

test('operator delivery checks the live account again and uses a single plain text segment',async t=>{
  const packets=[];
  let available=true;
  const {args,runtime,calls,db}=await demo(t,{
    login:()=>{if(!available)throw new Error('offline');return response(login());},
    send:(request,url)=>{
      packets.push({path:new URL(url).pathname,body:JSON.parse(request.body)});
      return response({status:'ok',retcode:0,data:{message_id:190}});
    }
  });
  await runtime.connect();
  db.exec("INSERT INTO rooms VALUES('group:11','group')");
  db.prepare("INSERT INTO entries VALUES('group:11',1,'11',?,'101',0,'message','在吗','[]',NULL,0,0)").run(start-1);
  const action=createDesk(db,{selfId:account,rt:runtime,clock:args.clock,canSend:true});
  const call=(op,params={})=>action({actor:'a'.repeat(64),op,params});
  const preview=()=>call('text.preview',{room:'group:11',text:'下午好'});
  const ticket=await preview();
  assert.equal(calls.send,0);
  assert.equal((await call('text.send',{ticket:ticket.ticket})).state,'sent');
  assert.deepEqual(packets,[{path:'/send_group_msg',body:{group_id:11,message:[{type:'text',data:{text:'下午好'}}]}}]);
  assert.equal((await call('thread',{room:'group:11'})).messages.at(-1).decision.chosen,'manual');
  assert.equal(calls.login,2);
  const second=await demo(t);
  assert.equal(await second.runtime.sendConfirmed({room:'group:11',text:'未连接',authorize:()=>true}),null);
  available=false;
  assert.equal(await runtime.sendConfirmed({room:'group:11',text:'无法复核',authorize:()=>true}),null);
  assert.equal(calls.send,1);
  assert.equal(calls.generation,0);
});

test('operator confirmation becomes invalid if a pause and resume happen during identity verification',async t=>{
  let unblock,reads=0;
  const {args,runtime,calls,db}=await demo(t,{login:async()=>{
    if(++reads>1)await new Promise(r=>{unblock=r;});
    return response(login());
  }});
  await runtime.connect();
  db.exec("INSERT INTO rooms VALUES('private:101','private')");
  db.prepare("INSERT INTO entries VALUES('private:101',1,'13',?,'101',0,'message','在吗','[]',NULL,0,0)").run(start-1);
  const action=createDesk(db,{selfId:account,rt:runtime,clock:args.clock,canSend:true});
  const call=(op,params={})=>action({actor:'b'.repeat(64),op,params});
  const {ticket}=await call('text.preview',{room:'private:101',text:'下午好'});
  const sending=call('text.send',{ticket});
  await eventually(()=>!!unblock);
  await call('pause',{paused:true,revision:0});
  await call('pause',{paused:false,revision:1});
  unblock();
  assert.equal((await sending).state,'stopped');
  assert.equal(calls.send,0);
  assert.equal((await call('summary')).counts.held,0);
});

test('a personal agent has one task at a time, no key fallback and no send after disconnect',async t=>{
  let waiting,signal,task;
  const assistant={model:'gemini-4-hydrogen',draft:(request,s)=>{
    task=request;signal=s;
    return new Promise(resolve=>{waiting=resolve;});
  }};
  const {runtime,calls,server,db,args}=await demo(t,{assistant});
  await runtime.connect();
  server.write(chat(1));
  await eventually(()=>!!waiting);
  assert.equal(signal.aborted,false);
  assert.deepEqual(Object.keys(task).sort(),['images','input','system']);
  assert.equal(JSON.parse(task.input).scene,'群聊');
  const closing=runtime.close();
  assert.equal(signal.aborted,true);
  waiting({text:'晚安呀',japanese:'',sticker:''});
  await closing;
  assert.deepEqual(calls,{login:1,generation:0,send:0});
  assert.equal(size(db,"SELECT count(*) FROM ledger WHERE state='stopped'"),1);
  for(const patch of [{capacity:2},{assistant:{...assistant,model:'other'}},
    {services:{...args.services,gemini:{key:'demo'}}},{assistant:{...assistant,draft:null}}])
    assert.throws(()=>createRuntime({...args,...patch}),/correspondence/);
});

test('a personal draft goes only to the local test peer and is not replayed',async t=>{
  let drafts=0;
  const assistant={model:'gemini-4-hydrogen',draft:async()=>{
    drafts++;
    return {text:'晚安呀',japanese:'',sticker:''};
  }};
  const {runtime,calls,server,db}=await demo(t,{assistant});
  await runtime.connect();
  server.write(chat(1),chat(1));
  await eventually(()=>calls.send===1&&!runtime.status().active);
  assert.deepEqual(calls,{login:1,generation:0,send:1});
  assert.equal(size(db,"SELECT count(*) FROM ledger WHERE state='sent'"),1);
  assert.equal(drafts,1);
});

test('runtime has no network side effect until connect, mutually exclusive input modes and no unsigned image bridge',async t=>{
  const {runtime,calls,args,server}=await demo(t);
  assert.deepEqual(calls,{login:0,generation:0,send:0});
  assert.equal(runtime.connection().state,'idle');
  await assert.rejects(runtime.listen(0));
  await runtime.close();
  await assert.rejects(runtime.connect());
  for(const patch of [{secret:randomBytes(24).toString('hex')},{readMedia:async()=>null},{mediaBridge:{}},
    {eventSocket:null},{eventSocket:{url:'ws://example.invalid:1',token:wsSecret}}])
    assert.throws(()=>createRuntime({...args,...patch}));
  const http=createRuntime({...args,eventSocket:undefined,secret:randomBytes(24).toString('hex')});
  await assert.rejects(http.connect());
  await http.close();
  assert.equal(server.requests.length,0);
});

test('HTTP account mismatch, authorization errors or verification hold forbid WebSocket connection',async t=>{
  for(const loginResponse of [()=>response(login(999)),()=>new Response('',{status:403}),()=>new Response('',{status:429}),
    ()=>new Response('{"error":{"message":"verification required"}}',{status:403})]){
    const {runtime,server,calls}=await demo(t,{login:loginResponse});
    await assert.rejects(runtime.connect(),/identity|denied|limited|verification/);
    assert.equal(runtime.connection().state,'blocked');
    assert.equal(server.requests.length,0);
    assert.deepEqual(calls,{login:1,generation:0,send:0});
  }
});

test('a credential denial survives a new runtime on the same store without a second probe',async t=>{
  const {runtime,args,calls,server}=await demo(t,{login:()=>new Response('',{status:401})});
  await assert.rejects(runtime.connect(),/denied/);
  assert.equal(runtime.usage().daily.onebot.hold.code,'denied');
  await runtime.close();
  const second=createRuntime(args);
  try {
    await assert.rejects(second.connect(),/suspended/);
    assert.equal(second.connection().state,'blocked');
    assert.deepEqual(calls,{login:1,generation:0,send:0});
    assert.equal(server.requests.length,0);
  } finally {await second.close();}
});

test('a dropped stream cancels generation and reconnects only after checking identity, without replaying a duplicate',async t=>{
  let resume;
  const gate=new Promise(resolve=>{resume=()=>resolve(decision());});
  let first=true;
  const {server,runtime,calls,db}=await demo(t,{generate(){if(first){first=false;return gate;}return decision();}});
  try{
    await runtime.connect();
    await assert.rejects(runtime.connect(),/started/);
    server.write(chat(1));
    await eventually(()=>calls.generation===1);
    server.sockets[0].destroy();
    await eventually(()=>runtime.connection().state==='retry');
    await eventually(()=>server.sockets.length===2&&runtime.connection().state==='ready');
    assert.equal(calls.login,2);
    resume();
    await eventually(()=>runtime.status().active===0);
    assert.equal(calls.send,0);
    server.write(chat(1),chat(2));
    await eventually(()=>calls.send===1&&runtime.status().active===0);
    assert.deepEqual(calls,{login:2,generation:2,send:1});
    assert.equal(size(db,'SELECT count(*) FROM ledger'),2);
    assert.equal(size(db,"SELECT count(*) FROM ledger WHERE state='stopped'"),1);
    assert.equal(size(db,"SELECT count(*) FROM ledger WHERE state='sent'"),1);
    assert.equal(server.frames.length,0);
  } finally {resume();}
});

test('a recovered connection ignores delayed commands, records the gap and still honors an earlier recall',async t=>{
  const {db,server,runtime,advance,calls}=await demo(t,{social:true});
  const historical=chat(44,{message:[{type:'text',data:{text:'帆布包刚画好了'}}],time:start/1000+2});
  const input={from:start,until:start+8000,room:'group:11',checkedAt:start+8000,items:[{event:historical,visible:true}]};
  assert.throws(()=>runtime.history.review(input));
  await runtime.connect();
  assert.deepEqual(runtime.history.status().gaps,[]);
  server.write(chat(1));
  await eventually(()=>calls.send===1&&!runtime.status().active);
  server.sockets.at(-1).destroy();
  await eventually(()=>runtime.connection().state==='retry');
  advance(8000);
  await eventually(()=>runtime.connection().state==='ready');
  assert.deepEqual(runtime.history.status().gaps,[{from:start,until:start+8000,partial:false}]);
  server.write(chat(4),historical,recall(1),
    {post_type:'request',request_type:'friend',flag:'old',user_id:105,self_id:102,time:start/1000+4},frame(Buffer.of(93),9));
  await eventually(()=>server.frames.length>0);
  assert.equal(size(db,'SELECT count(*) FROM social_items'),0);
  assert.equal(size(db,'SELECT count(*) FROM entries WHERE hidden=1'),1);
  assert.equal(size(db,'SELECT count(*) FROM ledger'),1);
  const review=runtime.history.review(input);
  assert.equal(review.eligible,1);
  assert.equal(runtime.history.review(input,{confirmed:true,proof:review.proof}).imported,1);
  assert.deepEqual(calls,{login:2,generation:1,send:1});
  const at=start/1000+8;
  server.write({...historical,time:at},chat(9,{time:at}));
  await eventually(()=>calls.send===2&&!runtime.status().active);
  assert.deepEqual(calls,{login:2,generation:2,send:2});
  assert.equal(size(db,"SELECT count(*) FROM ledger WHERE reason='history'"),1);
  assert.equal(size(db,'SELECT count(*) FROM ledger'),3);
  server.write({...beat(false),time:at+1});
  await eventually(()=>runtime.connection().state==='degraded');
  assert.throws(()=>runtime.history.review(input));
  await runtime.close();
  assert.throws(()=>runtime.history.review(input));
});

test('a restarted receiver does not execute buffered input or reuse old history authority',async t=>{
  const {db,server,args,runtime,advance,calls}=await demo(t);
  await runtime.connect();
  await runtime.close();
  advance(9000);
  const again=createRuntime(args);
  try {
    await again.connect();
    assert.deepEqual(again.history.status().gaps,[{from:start,until:start+9000,partial:false}]);
    const gap=again.history.status().gaps[0];
    const input={...gap,room:'group:11',items:[],checkedAt:start+9000};
    assert.equal(again.history.review(input).total,0);
    assert.throws(()=>runtime.history.review(input));
    server.write(chat(5),chat(6,{time:start/1000+9}));
    await eventually(()=>calls.send===1&&!again.status().active);
    assert.equal(size(db,'SELECT count(*) FROM ledger'),1);
    assert.equal(size(db,"SELECT count(*) FROM entries WHERE upstream='5'"),0);
  }finally{await again.close();}
});

test('failure to persist an observation stops the stream before accepting the first message',async t=>{
  const {db,server,runtime,calls}=await demo(t);
  db.exec("CREATE TRIGGER reject_observation BEFORE INSERT ON service_notes WHEN NEW.key='runtime:stream-history' BEGIN SELECT raise(ABORT,'hidden'); END");
  await assert.rejects(runtime.connect(),/storage/);
  assert.equal(runtime.connection().state,'blocked');
  assert.equal(server.requests.length,1);
  assert.equal(runtime.history.status().last,null);
  assert.deepEqual(calls,{login:1,generation:0,send:0});
});

test('disconnect between building an outbound media segment and dispatch cancels the HTTP request',async()=>{
  const active=new AbortController();
  const ports=createPorts({onebot:{baseUrl:'http://127.0.0.1:4444',token:apiSecret}},
    {fetchImpl:async()=>assert.fail('must not send'),resolveSticker:async()=>{
      active.abort();
      return {mimeType:'image/gif',bytes:Buffer.from('GIF89a_test_')};
    }});
  await assert.rejects(ports.send({room:'private:101',sticker:'a',connection:active.signal}),{code:'offline'});
});

test('reminders wait for a healthy stream and never drain during an unhealthy interval',async t=>{
  const {runtime,calls,advance,server,db}=await demo(t);
  runtime.reminder({person:'101',room:'private:101',key:'stable',text:'提醒',due:start+60000});
  advance(60000);
  assert.equal((await runtime.tick()).reminder,'idle');
  await runtime.connect();
  server.write(beat(false));
  await eventually(()=>runtime.connection().state==='degraded');
  assert.equal((await runtime.tick()).reminder,'idle');
  assert.equal(size(db,"SELECT count(*) FROM schedule WHERE state='pending'"),1);
  assert.equal(calls.send,0);
  server.write({...beat(),time:start/1000+60});
  await eventually(()=>runtime.connection().state==='ready');
  assert.equal((await runtime.tick()).reminder,'sent');
  assert.equal(calls.send,1);
});

test('degraded login only records allowed history, recalls require the original sender, and stale health is ignored',async t=>{
  const {runtime,calls,server,db,advance}=await demo(t,{health:{online:true,good:false},social:true});
  await runtime.connect();
  assert.equal(runtime.connection().state,'degraded');
  server.write(chat(1),chat(2,{group_id:20}),chat(3,{user_id:102}),chat(4,{time:start/1000-130}),
    {...recall(1),user_id:104},chat(5));
  await eventually(()=>size(db,'SELECT count(*) FROM ledger')===2);
  assert.equal(size(db,'SELECT count(*) FROM retractions'),0);
  assert.equal(size(db,'SELECT count(*) FROM entries WHERE hidden=0'),2);
  assert.equal(size(db,"SELECT count(*) FROM ledger WHERE state='stopped'"),2);
  assert.deepEqual(calls,{login:1,generation:0,send:0});
  advance(2000);
  server.write({...recall(1),operator_id:104},{...beat(false),time:start/1000+1},beat(),chat(6));
  await eventually(()=>size(db,'SELECT count(*) FROM ledger')===3);
  assert.equal(size(db,"SELECT count(*) FROM entries WHERE hidden=1 AND body=''"),1);
  assert.equal(runtime.connection().state,'degraded');
  server.write({...beat(),time:start/1000+2},chat(1),chat(5),chat(7,{time:start/1000+2}));
  await eventually(()=>runtime.status().active===0&&calls.send===1);
  assert.equal(size(db,"SELECT count(*) FROM ledger WHERE state='sent'"),1);
  assert.equal(size(db,'SELECT count(*) FROM ledger'),4);
  assert.deepEqual(runtime.history.status().gaps,[{from:start,until:start+2000,partial:false}]);
  assert.equal(calls.generation,1);
});

test('an idle cold start permits one fresh addressed greeting only after checking identity and a healthy status',async t=>{
  let count=0;
  const {runtime,calls,server,advance}=await demo(t,{status:async()=>response({status:'ok',retcode:0,
    data:{online:true,good:++count>1}})});
  await runtime.connect();
  assert.equal(runtime.connection().state,'degraded');
  advance(3000);
  server.write(chat(1),chat(2,{time:start/1000+3}));
  await eventually(()=>calls.send===1&&!runtime.status().active);
  assert.equal(runtime.connection().state,'ready');
  assert.deepEqual(calls,{login:2,generation:1,send:1});
  assert.equal(count,2);
});

test('a fresh addressed greeting after a quiet interval waits for verified recovery before its only response',async t=>{
  const {runtime,server,calls,db,advance}=await demo(t);
  await runtime.connect();
  server.write(beat());
  await eventually(()=>runtime.connection().heartbeat===start);
  advance(30000);
  server.write({...beat(false),time:start/1000+30});
  await eventually(()=>runtime.connection().state==='degraded');
  advance(5000);
  const message=chat(71,{time:start/1000+35});
  server.write(message,message);
  await eventually(()=>size(db,"SELECT count(*) FROM ledger WHERE state IN ('stopped','sent')")===1);
  assert.equal(calls.send,1);
  assert.deepEqual(calls,{login:2,generation:1,send:1});
  assert.equal(runtime.connection().state,'ready');
  assert.equal(server.requests.length,1);
  assert.equal(size(db,'SELECT count(*) FROM entries WHERE mine=0'),1);
  assert.deepEqual(runtime.history.status().gaps,[{from:start,until:start+35000,partial:false}]);
});

const healthReply=(good=true,online=true)=>response({status:'ok',retcode:0,data:{online,good}});

async function quietInterval(t,options={}){
  const w=await demo(t,options);
  await w.runtime.connect();
  w.server.write(beat());
  await eventually(()=>w.runtime.connection().heartbeat===start);
  w.advance(30000);
  w.server.write({...beat(false),time:start/1000+30});
  await eventually(()=>w.runtime.connection().state==='degraded');
  w.advance(5000);
  const at=start/1000+35;
  return {...w,at,fresh:(n,fields={})=>chat(n,{time:at,...fields})};
}

const photoBytes=png();
const photoLink='https://multimedia.nt.qq.com.cn/download?appid=1407&fileid='+'a'.repeat(56)+'&rkey='+'b'.repeat(77)+'&spec=0';
const clipLink='https://multimedia.nt.qq.com.cn/download?appid=1415&format=origin&orgfmt=t264&spec=0&rkey='+'c'.repeat(120);
const still={type:'image',data:{file:createHash('md5').update(photoBytes).digest('hex')+'.png',summary:'[图片]',
  sub_type:0,url:'https://example.invalid/never-use'}};
const atBot={type:'at',data:{qq:'102'}};
const caption=(text='这个模型上写着什么字母？')=>({type:'text',data:{text}});
function photoProof(message){
  const data=structuredClone(message);
  data.sender={user_id:message.user_id};
  for(const item of data.message){
    if(item.type==='image')item.data.url=data.message_type==='private'?photoLink.replace('1407','1406'):photoLink;
    if(item.type==='video')item.data.url=clipLink;
  }
  return response({status:'ok',retcode:0,data});
}

test('an addressed still after idle waits for the login, message and image checks before one draft',async t=>{
  for(const direct of [false,true]){
    let count=0,allow,prompt,pic;
    const order=[];
    const {server,db,runtime,fresh,calls}=await quietInterval(t,{
      pictures:true,
      status:()=>++count===1?healthReply():new Promise(resolve=>{allow=()=>resolve(healthReply());}),
      proof:request=>{order.push('proof');assert.deepEqual(JSON.parse(request.body),{message_id:81});return photoProof(pic);},
      bytes:()=>{order.push('bytes');return new Response(photoBytes);},
      assistant:{model:'gemini-4-hydrogen',draft:async task=>{
        order.push('draft');prompt=task;
        return {text:'写的是 RV 呀。',japanese:'',sticker:'',observation:{topic:'模型',labels:['RV'],detail:'车身'}};
      }}
    });
    pic=fresh(81,direct?{message_type:'private',message:[still]}:{message:[atBot,caption(),still]});
    server.write(pic,pic);
    await eventually(()=>!!allow||size(db,"SELECT count(*) FROM ledger WHERE state='stopped'")===1);
    assert.equal(typeof allow,'function');
    assert.deepEqual(order,[]);
    assert.equal(runtime.connection().state,'degraded');
    assert.equal(size(db,"SELECT count(*) FROM ledger WHERE state='received'"),1);
    allow();
    await eventually(()=>!runtime.status().active&&size(db,"SELECT count(*) FROM ledger WHERE state='sent'")===1);
    assert.deepEqual(order,['proof','bytes','draft']);
    assert.deepEqual(prompt.images,[{bytes:photoBytes,mimeType:'image/png'}]);
    assert.equal(JSON.parse(prompt.input).images.attached,true);
    assert.doesNotMatch(prompt.input,/example\.invalid|rkey|fileid|\.png/i);
    assert.deepEqual(calls,{login:2,generation:0,send:1});
    assert.equal(size(db,'SELECT count(*) FROM visuals'),1);
    assert.equal(size(db,'SELECT count(*) FROM clip_store'),0);
    assert.equal(size(db,'SELECT count(*) FROM ledger'),1);
    assert.equal(server.requests.length,1);
    assert.equal(runtime.connection().state,'ready');
  }
});

test('idle recovery ignores unsupported segments, unaddressed pictures, commands and disabled photos',async t=>{
  for(const pictures of [true,false]){
    let proofs=0;
    const {server,fresh,runtime,calls,db}=await quietInterval(t,{pictures,proof:()=>{proofs++;return response({});}});
    const fake=data=>({...still,data:{...still.data,...data}});
    const messages=[
      [still,caption()],[atBot,caption('记住我的工作室叫星环'),still],[atBot,caption(' /settings'),still],
      [atBot,caption(),still,still],[atBot,caption(),fake({type:'flash'})],[atBot,caption(),fake({sub_type:1})],
      [atBot,caption(),fake({file:'local'})],[atBot,caption(),fake({summary:'[动画表情]'})],
      [atBot,caption(),{type:'record',data:{file:'sample'}}],[atBot,caption(),{type:'forward',data:{}}],
      [atBot,still,{type:'face',data:{id:2}}],'[CQ:at,qq=102]图片[CQ:image,type=flash,file=item]',
      [atBot,caption(),fake({isSticker:true})],[atBot,caption(),fake({flash:true})]
    ];
    if(!pictures)messages.push([atBot,caption(),still]);
    server.write(...messages.map((message,i)=>fresh(201+i,{message})),frame(Buffer.of(21),9));
    await eventually(()=>server.frames.length>0&&!runtime.status().waiting);
    assert.equal(size(db,'SELECT count(*) FROM ledger'),messages.length);
    assert.equal(runtime.connection().state,'degraded');
    assert.deepEqual(calls,{login:1,generation:0,send:0});
    assert.equal(proofs,0);
    assert.equal(size(db,'SELECT count(*) FROM decisions'),0);
    assert.equal(size(db,'SELECT count(*) FROM preferences'),0);
    assert.equal(size(db,'SELECT count(*) FROM notes'),0);
  }
});

test('an idle photo with changed mention, author, content or bad health never yields a substitute draft',async t=>{
  for(const cause of ['mention','sender','bytes','status','time']){
    let pic,count=0,reads=0,downloads=0;
    const {server,fresh,runtime,calls,db,advance}=await quietInterval(t,{
      pictures:true,status:()=>healthReply(++count===1||cause!=='status'),
      proof:()=>{
        reads++;
        const copy=structuredClone(pic);
        if(cause==='mention')copy.message[0].data.qq='103';
        if(cause==='sender')copy.user_id=103;
        return photoProof(copy);
      },
      bytes:()=>{downloads++;if(cause==='time')advance(5200);return new Response(cause==='bytes'?png(1,1,135):photoBytes);}
    });
    pic=fresh(93,{message:[atBot,caption(),still]});
    server.write(pic,pic);
    await eventually(()=>size(db,"SELECT count(*) FROM ledger WHERE state IN ('ignored','stopped','sent')")===1);
    assert.equal(count,2);
    assert.equal(reads,cause==='status'?0:1);
    assert.equal(downloads,['bytes','time'].includes(cause)?1:0);
    assert.equal(calls.generation+calls.send,0);
    assert.equal(size(db,'SELECT count(*) FROM visuals'),0);
    assert.equal(runtime.connection().state,cause==='status'?'degraded':'ready');
    server.write(pic,frame(Buffer.of(22),9));
    await eventually(()=>server.frames.length>0);
    assert.equal(calls.generation+calls.send,0);
    assert.equal(size(db,'SELECT count(*) FROM ledger'),1);
  }
});

test('a recall during the second message check cancels an idle picture before any image download',async t=>{
  let resolveProof,pic,reads=0;
  const {server,fresh,calls,db,at,runtime}=await quietInterval(t,{
    pictures:true,proof:()=>new Promise(resolve=>{resolveProof=()=>resolve(photoProof(pic));}),
    bytes:()=>{reads++;return new Response(photoBytes);}
  });
  pic=fresh(95,{message:[atBot,still]});
  server.write(pic);
  await eventually(()=>!!resolveProof);
  server.write({...recall(95),time:at});
  await eventually(()=>size(db,"SELECT count(*) FROM entries WHERE hidden=1")===1);
  resolveProof();
  await eventually(()=>!runtime.status().active);
  assert.equal(reads+calls.generation+calls.send,0);
  assert.equal(size(db,'SELECT count(*) FROM visuals'),0);
  assert.equal(size(db,"SELECT count(*) FROM ledger WHERE state='stopped'"),1);
});

test('an idle picture is remembered for its author only, then a recall removes the observation',async t=>{
  const inputs=[];
  let pic,fetches=0;
  const {server,fresh,at,runtime,db,advance,calls}=await quietInterval(t,{
    pictures:true,proof:()=>photoProof(pic),
    bytes:()=>{fetches++;return new Response(photoBytes);},
    assistant:{model:'gemini-4-hydrogen',draft:async task=>{
      inputs.push(JSON.parse(task.input));
      return inputs.length===1?{text:'写的是 RV 呀。',sticker:'',japanese:'',observation:null}:
        {text:'',sticker:'',japanese:''};
    }}
  });
  pic=fresh(101,{message:[atBot,caption(),still]});
  server.write(pic);
  await eventually(()=>calls.send===1&&!runtime.status().active);
  assert.equal(size(db,'SELECT count(*) FROM visuals'),1);
  for(const [i,person] of [101,103].entries()){
    advance(2000);
    server.write(chat(102+i,{time:at+2*(i+1),user_id:person,message:[atBot,caption('刚才那张模型上的字母还记得吗？')]}));
    await eventually(()=>inputs.length===i+2&&!runtime.status().active);
  }
  assert.equal(inputs[1].images.attached,false);
  assert.deepEqual(inputs[1].images.earlier.map(r=>r.observed),[['RV']]);
  assert.equal(inputs[1].images.earlier[0].authorExplained,undefined);
  assert.equal(inputs[2].images?.earlier?.length??0,0);
  assert.equal(fetches,1);
  assert.equal(calls.send,1);
  assert.equal(size(db,"SELECT count(*) FROM ledger WHERE reason='empty-draft'"),2);
  server.write({...recall(101),time:at+4});
  await eventually(()=>size(db,'SELECT count(*) FROM visuals')===0);
  assert.equal(size(db,'SELECT count(*) FROM entries WHERE hidden=1'),1);
});

test('fresh photos respect an offline heartbeat and a provider hold even after a successful login',async t=>{
  for(const deny of [false,true]){
    let reads=0,downloads=0;
    const {server,fresh,at,runtime,db,calls}=await quietInterval(t,{
      pictures:true,proof:()=>{reads++;return new Response(null,{status:403});},
      bytes:()=>{downloads++;return new Response(photoBytes);}
    });
    if(!deny)server.write({...beat(false,false),time:at-1});
    server.write(fresh(110,{message:[atBot,caption(),still]}));
    await eventually(()=>size(db,"SELECT count(*) FROM ledger WHERE state='stopped'")===1);
    assert.equal(calls.login,deny?2:1);
    assert.equal(reads,deny?1:0);
    assert.equal(downloads+calls.generation+calls.send,0);
    assert.equal(size(db,"SELECT count(*) FROM holds WHERE service='onebot' AND code='denied'"),deny?1:0);
    assert.equal(size(db,'SELECT count(*) FROM visuals'),0);
    assert.equal(runtime.connection().state,deny?'ready':'degraded');
  }
});

test('a DM and a direct quote can reconcile a quiet stream, an unrelated room cannot',async t=>{
  for(const direct of [false,true]){
    const {fresh,server,db,runtime,calls}=await quietInterval(t);
    if(!direct){
      db.prepare("INSERT INTO rooms VALUES('group:11','group')").run();
      db.prepare("INSERT INTO entries VALUES('group:11',1,'99',?,'102',1,'message','答复','[]',NULL,0,0)").run(start);
    }
    const active=direct?{message_type:'private',message:'你好呀'}:{message:'[CQ:reply,id=99]刚才那句呢？'};
    server.write(fresh(80,{...active,group_id:22,user_id:104}),fresh(81,active));
    await eventually(()=>calls.send===1&&!runtime.status().active);
    assert.deepEqual(calls,{login:2,generation:1,send:1});
    assert.equal(size(db,'SELECT count(*) FROM entries WHERE mine=0'),1);
  }
});

test('an incoming message cannot upgrade bad, absent or offline status and repeated requests share a cooldown',async t=>{
  for(const health of [{online:true,good:false},{online:true},{online:false,good:true}]){
    let count=0;
    const {server,calls,db,runtime,fresh}=await quietInterval(t,{status:()=>++count===1?
      healthReply():response({status:'ok',retcode:0,data:health})});
    server.write(fresh(9),fresh(10),fresh(11));
    await eventually(()=>size(db,"SELECT count(*) FROM ledger WHERE state='stopped'")===3);
    server.write(fresh(12));
    await eventually(()=>size(db,"SELECT count(*) FROM ledger WHERE state='stopped'")===4);
    assert.equal(count,2);
    assert.equal(runtime.connection().state,'degraded');
    assert.deepEqual(calls,{login:2,generation:0,send:0});
  }
});

test('degraded commands, ordinary chatter, stale frames, untrusted metadata and denied rooms never request recovery',async t=>{
  const {runtime,server,db,calls,fresh,at}=await quietInterval(t,{social:true});
  const atMe='[CQ:at,qq=102]';
  const inactive=[
    {time:at-4},{time:at+1},{time:at-5},{group_id:33},{user_id:102},{message:'普通闲聊'},
    {message:atMe+'记住我的饮料是咖啡'},{message:atMe+'以后只用文字'},{message:atMe+' /settings'},
    {message:atMe+'给我设个提醒'},{message:atMe+'[CQ:image,file=local]'},
    {message:atMe+'忘掉我的饮料'},{sender:{user_id:999}},{hidden:true},{deleted:true},{recalled:true},
    {message:atMe+'天'.repeat(501)},{message:'[CQ:reply,id=404]谁呀'}
  ];
  server.write(...inactive.map((e,n)=>fresh(n+1,e)),
    {post_type:'request',request_type:'friend',flag:'ignored',user_id:104,self_id:102,time:at},frame(Buffer.of(38),9));
  await eventually(()=>server.frames.length>0&&!runtime.status().waiting);
  assert.equal(runtime.connection().state,'degraded');
  assert.deepEqual(calls,{login:1,generation:0,send:0});
  for(const table of ['preferences','notes','social_items','decisions'])assert.equal(size(db,'SELECT count(*) FROM '+table),0);
  assert.equal(size(db,"SELECT count(*) FROM entries WHERE upstream IN ('13','14','15','16')"),0);
  server.write({...beat(false,false),time:at-1},fresh(90));
  await eventually(()=>size(db,"SELECT count(*) FROM entries WHERE upstream='90'")===1);
  assert.deepEqual(calls,{login:1,generation:0,send:0});
});

test('one bounded recovery check covers concurrent arrivals and a recall invalidates only its own draft',async t=>{
  let resume,requests=0;
  const {fresh,server,db,calls,runtime,at}=await quietInterval(t,{status:()=>++requests===1?healthReply():
    new Promise(resolve=>{resume=()=>resolve(healthReply());})});
  server.write(...Array.from({length:11},(_,n)=>fresh(100+n)),fresh(111,{message_type:'private',message:'你在吗？'}),
    {...recall(100),time:at});
  await eventually(()=>!!resume&&size(db,'SELECT count(*) FROM ledger')===12&&size(db,'SELECT count(*) FROM retractions')===1);
  assert.equal(runtime.status().waiting,2);
  assert.equal(runtime.status().active,0);
  assert.deepEqual(calls,{login:2,generation:0,send:0});
  assert.equal(requests,2);
  assert.equal((await runtime.tick()).reminder,'idle');
  resume();
  await eventually(()=>!runtime.status().active&&!runtime.status().waiting);
  assert.equal(size(db,"SELECT count(*) FROM ledger WHERE state='stopped'"),11);
  assert.equal(size(db,"SELECT count(*) FROM ledger WHERE state='received'"),0);
  assert.equal(calls.generation,1);
  assert.equal(calls.send,1);
  assert.equal(size(db,"SELECT count(*) FROM entries WHERE mine=1 AND room='private:101' AND reply_to='111'"),1);
  assert.equal(size(db,"SELECT count(*) FROM entries WHERE mine=1 AND room='group:11'"),0);
});

test('a newer heartbeat, close, lost connection or stale request cancels pending work, even on late success',async t=>{
  for(const outcome of ['bad','good','close','disconnect','expired']){
    let resume,signal,count=0;
    const {runtime,calls,server,db,advance,at,fresh}=await quietInterval(t,{status:s=>++count===1?healthReply():
      new Promise(resolve=>{signal=s;resume=()=>resolve(healthReply());})});
    server.write(fresh(89));
    await eventually(()=>!!resume);
    advance(outcome==='expired'?2100:1000);
    if(outcome==='disconnect')server.sockets[0].destroy();
    if(outcome==='close')await runtime.close();
    if(outcome==='bad'||outcome==='good')server.write({...beat(outcome==='good'),time:at+1});
    if(outcome!=='expired')await eventually(()=>signal.aborted);
    resume();
    await eventually(()=>!runtime.status().waiting);
    assert.equal(size(db,"SELECT count(*) FROM ledger WHERE state='stopped'"),1);
    assert.deepEqual(calls,{login:2,generation:0,send:0});
    assert.equal(runtime.connection().state==='ready',outcome==='good');
    await runtime.close();
  }
});

test('identity changes or provider denial during a recovery probe stop the stream and preserve holds',async t=>{
  for(const code of ['identity','limited','verification','denied']){
    let tries=0;
    const {runtime,calls,db,server,fresh}=await quietInterval(t,{login:()=>{
      if(++tries===1)return response(login());
      if(code==='identity')return response(login(105));
      if(code==='verification')return new Response('{"error":{"message":"verification required"}}',{status:403});
      return new Response('',{status:code==='limited'?429:403});
    }});
    server.write(fresh(82));
    await eventually(()=>runtime.connection().state==='blocked'&&!runtime.status().waiting);
    assert.equal(runtime.connection().reason,code);
    if(code!=='identity')assert.equal(runtime.usage().daily.onebot.hold.code,code);
    assert.equal(size(db,"SELECT count(*) FROM ledger WHERE state='stopped'"),1);
    assert.deepEqual(calls,{login:2,generation:0,send:0});
  }
});

test('stale frames do not take the one live slot and a room cannot drain a burst on recovery',async t=>{
  const {runtime,server,db,calls,fresh,at}=await quietInterval(t);
  server.write(fresh(11,{time:at-4}),fresh(12,{time:at+1}),fresh(13),fresh(14),fresh(15));
  await eventually(()=>size(db,"SELECT count(*) FROM ledger WHERE state IN ('sent','stopped')")===5);
  assert.deepEqual(calls,{login:2,generation:1,send:1});
  assert.equal(size(db,"SELECT count(*) FROM entries WHERE mine=1 AND reply_to='13'"),1);
  assert.equal(runtime.status().waiting,0);
  assert.equal(runtime.connection().heartbeat,start+30000);
});

test('recovery never outruns a new access decision, a stale queue or an uncommitted checkpoint',async t=>{
  for(const mode of ['access','checkpoint','backlog']){
    let resume,release,count=0;
    const {runtime,server,db,calls,fresh,advance}=await quietInterval(t,{status:()=>++count===1?healthReply():
      new Promise(resolve=>{resume=()=>resolve(healthReply());}),
      generate:()=>new Promise(resolve=>{release=()=>resolve(decision());})});
    server.write(fresh(19),...(mode==='backlog'?[fresh(20,{message_type:'private',message:'问候'})]:[]));
    await eventually(()=>!!resume);
    if(mode==='access')setProperty(db,'policy',policy({owner:'101',groupAllow:['12']}));
    if(mode==='checkpoint')db.exec("CREATE TRIGGER no_snapshot BEFORE INSERT ON service_notes WHEN NEW.key='runtime:stream-history' BEGIN SELECT RAISE(ABORT,'no write'); END");
    resume();
    if(mode==='backlog'){
      await eventually(()=>!!release);
      advance(6000);
      release();
    }
    await eventually(()=>!runtime.status().waiting&&!runtime.status().active);
    if(mode==='checkpoint')assert.equal(runtime.connection().reason,'storage');
    assert.equal(calls.send,mode==='backlog'?1:0);
    assert.equal(calls.generation,mode==='backlog'?1:0);
    assert.equal(size(db,"SELECT count(*) FROM ledger WHERE state='stopped'"),1);
  }
});

test('unanswered health check times out, stays degraded, and a later login result cannot revive it',async t=>{
  let signal,finish,count=0;
  const {server,fresh,runtime,calls,db}=await quietInterval(t,{status:s=>++count===1?healthReply():
    new Promise(resolve=>{signal=s;finish=()=>resolve(healthReply());})});
  server.write(fresh(14));
  await eventually(()=>!!signal);
  await eventually(()=>signal.aborted&&runtime.status().waiting===0);
  finish();
  await pause(10);
  assert.equal(runtime.connection().state,'degraded');
  assert.deepEqual(calls,{login:2,generation:0,send:0});
  assert.equal(size(db,"SELECT count(*) FROM ledger WHERE state='stopped'"),1);
});

test('unknown delivery after connection loss stays held across reconnect and repeated events',async t=>{
  let rejectSend;
  const {runtime,server,calls,db}=await demo(t,{send:()=>new Promise((resolve,reject)=>{rejectSend=reject;})});
  await runtime.connect();
  server.write(chat(8));
  await eventually(()=>!!rejectSend);
  assert.equal(size(db,"SELECT count(*) FROM ledger WHERE state='dispatching'"),1);
  server.sockets[0].destroy();
  try{
    await eventually(()=>runtime.connection().state==='retry');
  } finally {rejectSend(new Error('ack missing'));}
  await eventually(()=>runtime.connection().state==='ready');
  server.write(chat(8),frame(Buffer.of(42),9));
  await eventually(()=>server.frames.length>0);
  assert.equal(size(db,"SELECT count(*) FROM ledger WHERE state='held'"),1);
  assert.equal(size(db,'SELECT count(*) FROM entries WHERE mine=1'),0);
  assert.deepEqual(calls,{login:2,generation:1,send:1});
});

test('friend intake and image references on the forward socket grant no file or action capability',async t=>{
  const {runtime,db,calls,server}=await demo(t,{social:true});
  await runtime.connect();
  const request={time:start/1000,post_type:'request',request_type:'friend',self_id:102,user_id:103,
    flag:'synthetic-request',comment:'private-comment'};
  const manager={role:'owner',person:'101',room:'private:101'};
  server.write(request,request,chat(8,{message:[{type:'at',data:{qq:'102'}},{type:'text',data:{text:'在吗'}},
    {type:'image',data:{file:'untrusted',url:'https://example.invalid/test'}}]}));
  await eventually(()=>calls.send===1&&runtime.status().active===0);
  const snapshot=runtime.social.overview(manager);
  assert.equal(snapshot.friends.length,1);
  assert.doesNotMatch(JSON.stringify(snapshot),/synthetic-request|private-comment/);
  assert.equal(size(db,'SELECT count(*) FROM clip_store'),0);
  assert.equal(size(db,'SELECT count(*) FROM visuals'),0);
  assert.equal(size(db,'SELECT count(*) FROM entries WHERE mine=0'),1);
  assert.equal(server.frames.length,0);
});

test('after a transport error a changed HTTP identity prevents another upgrade',async t=>{
  let attempts=0;
  const {runtime,server,calls}=await demo(t,{login:()=>response(login(++attempts===1?102:105))});
  await runtime.connect();
  server.sockets[0].destroy();
  await eventually(()=>runtime.connection().state==='blocked');
  assert.equal(runtime.connection().reason,'identity');
  assert.equal(server.requests.length,1);
  assert.deepEqual(calls,{login:2,generation:0,send:0});
});

test('malformed frames and policy close are terminal even when a valid event follows in the same chunk',async t=>{
  for(const invalid of [Buffer.of(130,0),frame(Buffer.of(3,240),8),frame(Buffer.of(255))]){
    const server=await peer(t);
    const {stream,accepted}=makeStream(t,server);
    await stream.start();
    server.write(invalid,chat());
    await eventually(()=>stream.status().state==='blocked');
    assert.equal(stream.status().attempts,0);
    assert.equal(accepted.length,0);
  }
});

test('shutdown aborts a pending HTTP identity read and never starts the status check',async t=>{
  let read;
  const {args,runtime,server}=await demo(t);
  await runtime.close();
  const checks=[];
  const next=createRuntime({...args,fetchImpl:(url,{signal})=>{
    read=signal;
    checks.push(url);
    return new Promise(resolve=>signal.addEventListener('abort',()=>resolve(response(login())),{once:true}));
  }});
  const connecting=next.connect();
  assert.equal(read.aborted,false);
  const waiting=assert.rejects(connecting,/closed/);
  await next.close();
  await waiting;
  assert.equal(read.aborted,true);
  assert.equal(checks.length,1);
  assert.ok(checks[0].endsWith('/get_login_info'));
  assert.equal(server.requests.length,0);
});

test('watchdog cancels stalled fragments, missing heartbeats and unanswered pings even on an open socket',async t=>{
  let time=0;
  const monotonic=()=>time;
  const stalled=await peer(t),silent=await peer(t,{head:[beat()]}),unresponsive=await peer(t);
  const a=makeStream(t,stalled,{monotonic}).stream,b=makeStream(t,silent,{monotonic}).stream,
    c=makeStream(t,unresponsive,{monotonic}).stream;
  await Promise.all([a.start(),b.start(),c.start()]);
  const signals=[a.signal(),b.signal(),c.signal()];
  stalled.write(frame(Buffer.of(1),9),Buffer.of(129,12,123));
  await eventually(()=>stalled.frames.length===1);
  time=46_000;
  await eventually(()=>unresponsive.frames.length>0&&a.status().state==='retry'&&b.status().state==='retry');
  assert.equal(a.status().reason,'incomplete');
  assert.equal(b.status().reason,'heartbeat');
  a.close();b.close();
  const {opcode,bytes}=unmask(unresponsive.frames[0]);
  assert.equal(opcode,137);
  assert.equal(bytes.length,8);
  unresponsive.write(frame(Buffer.alloc(1),10));
  time+=11_000;
  await eventually(()=>c.status().state==='retry');
  assert.equal(c.status().reason,'unresponsive');
  assert.ok(signals.every(s=>s.aborted));
  c.close();
});

test('an addressed MP4 and photo survive idle verification as two views with no album observation',async t=>{
  const bytes=Buffer.from('000000186674797069736f6d0000020069736f6d69736f32','hex');
  const movie={type:'video',data:{file:createHash('md5').update(bytes).digest('hex')+'.mp4'}};
  const board=Buffer.from('ffd8ffc0000b080001000101011100ffda0008010100003f0000ffd9','hex');
  let pic,received,decoded=0;
  const {db,server,runtime,fresh,calls,advance}=await quietInterval(t,{
    pictures:true,proof:()=>photoProof(pic),
    bytes:url=>new Response(url===clipLink?bytes:photoBytes),
    convertMedia:async(buffer,signal)=>{
      assert.equal(signal.aborted,false);
      assert.deepEqual(buffer,bytes);
      decoded++;
      advance(6300);
      return {bytes:board,frames:9,columns:3,ms:36900};
    },
    assistant:{model:'gemini-4-hydrogen',draft:async task=>{
      received=task;
      return {text:'它先亮了一下，然后就转过去了。',japanese:'',sticker:'',observation:{topic:'测试',labels:['RV'],detail:'车身'}};
    }}
  });
  pic=fresh(81,{message:[atBot,caption('小车动了吗？'),movie,still]});
  server.write(pic,pic);
  await eventually(()=>!runtime.status().active&&size(db,'SELECT count(*) FROM ledger')===1);
  assert.equal(decoded,1);
  assert.deepEqual(received.images.map(p=>p.bytes),[board,photoBytes]);
  const data=JSON.parse(received.input);
  assert.deepEqual(data.current.media,['video','image']);
  assert.deepEqual(data.images.views.map(v=>v.slot),[1,2]);
  assert.match(received.system,/没收到声音/);
  assert.equal(calls.send,1);
  assert.equal(size(db,'SELECT count(*) FROM visuals'),0);
  assert.equal(size(db,"SELECT count(*) FROM service_notes WHERE key GLOB 'trace:*' AND json_extract(value,'$.visual')='album'"),1);
});

const replyTo=id=>({type:'reply',data:{id}});
const face=id=>({type:'face',data:{id}});
const silent={text:'',sticker:'',japanese:''};
async function visualChat(t,opt={}){
  const probes=[],drafts=[],links=new Map();
  const simulated=await demo(t,{
    pictures:true,policy:{groupAllow:['11','12'],wake:0,...opt.policy},
    proof:req=>{
      const {message_id:n}=JSON.parse(req.body);
      probes.push(n);
      return opt.proof?opt.proof(n,links):photoProof(links.get(n));
    },
    bytes:()=>new Response(photoBytes),
    assistant:{model:'gemini-4-hydrogen',draft:async task=>{
      drafts.push(task);
      return opt.draft?opt.draft(task):{...silent,text:'写着 RV。',observation:{topic:'小车',detail:'两扇窗',labels:['RV']}};
    }},
    faces:opt.faces
  });
  await simulated.runtime.connect();
  const post=(n,message,fields={})=>{
    const item=chat(n,{message,...fields});
    links.set(n,item);
    simulated.server.write(item);
    return item;
  };
  const settled=async n=>eventually(()=>!simulated.runtime.status().active&&!simulated.runtime.status().waiting&&
    size(simulated.db,"SELECT count(*) FROM ledger WHERE state NOT IN ('planning','received','dispatching')")===n);
  return {...simulated,post,probes,drafts,settled};
}
test('a picture followed immediately by an addressed question yields one response and links the right source',async t=>{
  const {post,probes,drafts,settled,calls,db,server}=await visualChat(t,{policy:{merge:true}});
  post(75,[still]);
  post(76,[atBot,caption('看看这个模型上写着什么？')]);
  await settled(2);
  assert.deepEqual(probes,[75]);
  assert.equal(drafts.length,1);
  assert.equal(calls.send,1);
  const data=JSON.parse(drafts[0].input);
  assert.ok(data.images.recent&&data.images.attached);
  assert.deepEqual(drafts[0].images.map(x=>x.bytes),[photoBytes]);
  assert.deepEqual(data.current.media,['image']);
  assert.equal(data.current.toMe,true);
  assert.equal(data.quote.who,'对方');
  assert.equal(data.previous.length,0);
  assert.doesNotMatch(drafts[0].input,/rkey|https|fileid|\.png/);
  assert.equal(size(db,"SELECT count(*) FROM entries WHERE upstream='76' AND media='[]'"),1);
  assert.equal(size(db,"SELECT count(*) FROM ledger WHERE state='joined'"),1);
  assert.equal(size(db,"SELECT count(*) FROM service_notes WHERE key GLOB 'trace:*' AND json_extract(value,'$.reference')='paired'"),1);
  const record=JSON.parse(db.prepare('SELECT labels FROM visuals').get().labels);
  assert.deepEqual([record.from,record.caption],[1,2]);
  server.write(recall(76));
  await eventually(()=>size(db,'SELECT count(*) FROM visuals')===0);
  assert.equal(size(db,"SELECT count(*) FROM entries WHERE upstream='75' AND hidden=0"),1);
});
test('a previously silent group image is read only on the next relevant question and not again',async t=>{
  const {post,probes,drafts,settled,advance,db}=await visualChat(t);
  post(77,[still]);await settled(1);
  assert.equal(probes.length+drafts.length,0);
  advance(4000);
  post(78,[atBot,caption('这张图上是什么字母？')],{time:start/1000+4});await settled(2);
  assert.deepEqual(probes,[77]);
  assert.equal(JSON.parse(drafts[0].input).images.recent,true);
  assert.equal(size(db,"SELECT count(*) FROM service_notes WHERE key GLOB 'trace:*' AND json_extract(value,'$.reference')='recent'"),1);
  advance(3000);
  post(79,[atBot,caption('再看看这张图上有什么？')],{time:start/1000+7});await settled(3);
  assert.deepEqual(probes,[77]);
  assert.equal(drafts[1].images.length,0);
  assert.ok(JSON.parse(drafts[1].input).images.earlier.some(x=>x.observed.includes('RV')));
});
test('an explicit quote may cross an interruption only if the referenced image belongs to the current speaker',async t=>{
  const w=await visualChat(t);
  w.post(21,[still]);w.post(22,[still],{user_id:104});
  w.post(23,[atBot,caption('看看这张图有啥？')]);await w.settled(3);
  assert.deepEqual(w.probes,[]);
  w.post(24,[replyTo(22),atBot,caption('这是什么？')]);await w.settled(4);
  assert.deepEqual(w.probes,[]);
  w.post(25,[replyTo(21),atBot,caption('这个怎么样？')]);await w.settled(5);
  assert.deepEqual(w.probes,[21]);
  assert.equal(w.drafts[2].images.length,1);
  assert.equal(size(w.db,"SELECT count(*) FROM service_notes WHERE key GLOB 'trace:*' AND json_extract(value,'$.reference')='quote'"),1);
});
test('unrelated text, different rooms, unknown segments, closed windows and recalls cannot authorize a read',async t=>{
  for(const why of ['other','room','author','empty','age','voice','unknown','recall','command','link','old','other-mention','ref','month','time','news','models']){
    const w=await visualChat(t,{draft:()=>silent});
    w.post(41,[still]);await w.settled(1);
    if(why==='recall'){
      w.server.write(recall(41));
      await eventually(()=>size(w.db,'SELECT count(*) FROM entries WHERE hidden=1')===1);
    }
    const extra=why==='room'?{group_id:12}:why==='author'?{user_id:104}:{};
    if(why==='age'){w.advance(30001);extra.time=start/1000+30;}
    const line={other:'晚上吃什么？',voice:'听到我刚发的视频声音了吗',command:'不要看这张图',link:'看看这张图 https://example.invalid',
      month:'这个月天气怎么样？',time:'这段时间忙什么？',news:'上面的新闻你怎么看？',models:'这个大模型怎么用？',
      old:'上次的图还记得吗？',empty:''}[why]??'看看这张图上的字';
    const msg=[atBot,caption(line)];
    if(why==='unknown')msg.push({type:'forward',data:{id:'x'}});
    if(why==='other-mention')msg.push({type:'at',data:{qq:'105'}});
    if(why==='ref')msg.unshift(replyTo(42));
    w.post(42,msg,extra);await w.settled(2);
    assert.equal(w.probes.length,0,why);
  }
});
test('withdrawal of the original image aborts a pending follow-up before delivery',async t=>{
  let resume;
  const w=await visualChat(t,{draft:()=>new Promise(resolve=>{resume=()=>resolve({...silent,text:'小车的灯亮了。'});})});
  w.post(47,[still]);await w.settled(1);
  w.post(48,[atBot,caption('你觉得这个怎么样？')]);
  await eventually(()=>!!resume);
  w.server.write(recall(47));
  await eventually(()=>size(w.db,'SELECT count(*) FROM entries WHERE hidden=1')===1);
  resume();
  await w.settled(2);
  assert.deepEqual(w.probes,[47]);
  assert.equal(w.calls.send,0);
  assert.equal(size(w.db,"SELECT count(*) FROM ledger WHERE reason='withdrawn'"),1);
});
test('a QQ face names the reaction, never the sender, and does not erase a real picture beside it',async t=>{
  let loads=0;
  const w=await visualChat(t,{faces:req=>{
    loads++;
    assert.equal(req.body,'{}');
    return response({retcode:0,status:'ok',data:{packs:[{emojis:[
      {q_sid:'1',q_des:'/微笑',url:'https://example.invalid/untrusted'},{q_sid:2,q_des:'/捂脸'}
    ]}]}});
  }});
  await eventually(()=>w.runtime.faceName('1')==='微笑');
  w.post(61,[atBot,face(1),face(99),face(2)]);await w.settled(1);
  w.post(62,[atBot,caption('看看这个'),face(2),still]);await w.settled(2);
  assert.equal(loads,1);
  assert.deepEqual(w.probes,[62]);
  const first=JSON.parse(w.drafts[0].input),second=JSON.parse(w.drafts[1].input);
  assert.deepEqual(first.expression.faces,['微笑','','捂脸']);
  assert.deepEqual(second.expression.faces,['捂脸']);
  assert.equal(w.drafts[1].images.length,1);
  assert.equal(second.images.views.length,1);
  assert.ok(second.previous.some(r=>r.faces?.includes('微笑')));
  assert.doesNotMatch(w.drafts[1].input,/https|untrusted|q_sid|q_des/);
  assert.equal(size(w.db,'SELECT count(*) FROM visuals'),0);
});
