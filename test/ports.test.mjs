import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {digest} from '../src/foundation.mjs';
import {transport} from '../src/ports/transport.mjs';
import {
  normalizeEvent, verifyWebhook, decodeWebhook, imageKey, MAX_WEBHOOK_BYTES, createPorts, PortError
} from '../src/ports/index.mjs';

// 所有客户端仅使用本文件的内存 Fetch，地址、标识和消息均为固定测试值。
const now=1_800_000_000_000;
const auth={now,selfId:'12'};
const user={post_type:'message',message_type:'group',group_id:23,user_id:34,
  self_id:12,message_id:-45,time:now/1000,message:'一条消息'};
const secret='fixture-signature';
const signed=bytes=>'sha1='+createHmac('sha1',secret).update(bytes).digest('hex');
const cfg={
  gemini:{key:'fixture-gemini',model:'gemini-fixture'},
  fish:{key:'fixture-fish',model:'s3-pro-free',referenceId:'fixture-voice'},
  onebot:{baseUrl:'http://127.0.0.1:3219',token:'fixture-onebot'}
};
const prompt={system:'规则',input:'内容'};
const text={room:'group:23',text:'收到'};
const jp='こんにちは、元気？';
const mp3=Buffer.from([0x49,0x44,0x33,0x04,0x00,0x00,0x00,0x00,0x00,0x00]);
const mockAudio=()=>new Response(mp3,{headers:{'content-type':'audio/mpeg'}});
const picture={mimeType:'image/png',bytes:Buffer.from([137,80,78,71,13,10,26,10])};
const answer={text:'文字',japanese:jp,sticker:''};
const json=(body,status=200,headers={})=>Response.json(body,{status,headers});
const gemini=(data)=>json({candidates:[{finishReason:'STOP',content:{parts:[{text:JSON.stringify(data)}]}}]});
const sent=()=>json({status:'ok',retcode:0,data:{message_id:-7}});
function fixture(fn,overrides={},config=cfg) {
  const history=[];
  const ports=createPorts(config,{
    now:()=>now,
    fetchImpl:async(url,options)=>{
      history.push({url,options,payload:JSON.parse(options.body)});
      return fn(history.at(-1),history.length);
    },...overrides
  });
  return {ports,history};
}
async function reject(promise,service,code,retryAt=0) {
  await assert.rejects(promise,error=>{
    assert.ok(error instanceof PortError);
    assert.deepEqual([error.service,error.code,error.retryAt],[service,code,retryAt]);
    assert.doesNotMatch(String(error)+JSON.stringify(error),/fixture|private|authorization|bearer|https?:/i);
    assert.equal(error.cause,undefined);
    return true;
  });
}

test('上报仅接受已签名原始字节，不按解析后的 JSON 重算签名',()=>{
  const bytes=Buffer.from(JSON.stringify(user,null,2));
  const mac=signed(bytes);
  assert.equal(verifyWebhook(bytes,mac,secret),true);
  assert.equal(decodeWebhook(bytes,mac,secret,auth).body,user.message);
  for(const [body,signature,key] of [[bytes,mac,''],[bytes,null,secret],[bytes,'sha1=abc',secret],
    [Buffer.from(JSON.stringify(user)),mac,secret],[bytes,mac,'different'],[bytes.toString(),mac,secret],
    [Buffer.alloc(0),signed(''),secret],[bytes,' '+mac,secret]]) {
    assert.equal(verifyWebhook(body,signature,key),false);
    assert.equal(decodeWebhook(body,signature,key,auth),null);
  }
  const oversized=Buffer.alloc(MAX_WEBHOOK_BYTES+1);
  assert.equal(verifyWebhook(oversized,signed(oversized),secret),false);
  for(const malformed of [Buffer.from('{'),Buffer.from([0xff,0,0])]){
    assert.equal(decodeWebhook(malformed,signed(malformed),secret,auth),null);
  }
});

test('仅接收绑定账号和有限时间窗，拒绝无效会话、过期事件及异常 ID',()=>{
  assert.equal(normalizeEvent(user),null);
  for(const patch of [{self_id:23},{self_id:[12]},{group_id:0},{user_id:0},{user_id:[12]},
    {user_id:Number.MAX_SAFE_INTEGER+1},{user_id:'01'},{post_type:'request'},{message_type:'other'},
    {message_id:'1.2'},{message_id:undefined},{time:user.time-121},{time:user.time+6},
    {time:user.time*1000},{time:'bad'},{sub_type:'anonymous'},{anonymous:{}}]){
    assert.equal(normalizeEvent({...user,...patch},auth),null);
  }
  assert.equal(normalizeEvent(user,{...auth,maxAgeMs:Infinity}),null);
  assert.equal(normalizeEvent({...user,time:user.time-1},{...auth,maxAgeMs:999}),null);
  assert.ok(normalizeEvent({...user,time:user.time-1},{...auth,maxAgeMs:1000}));
  assert.ok(normalizeEvent({...user,user_id:12},auth).mine);
  const group=normalizeEvent(user,auth);
  const dm=normalizeEvent({...user,message_type:'private'},auth);
  assert.equal(group.room,'group:23');
  assert.equal(dm.room,'private:34');
  assert.equal(dm.direct,true);
  assert.notEqual(group.key,dm.key);
  assert.notEqual(group.key,normalizeEvent({...user,group_id:24},auth).key);
  assert.equal(group.key,normalizeEvent({...user,message:'同一条重报'},auth).key);
});

test('数组与 CQ 字符串结果一致，引用和其他人的提及不改写当前作者意图',()=>{
  const segments=[
    {type:'reply',data:{id:-17,text:'请发语音',qq:12}},
    {type:'at',data:{qq:'all'}},{type:'at',data:{qq:35}},{type:'text',data:{text:'正文[1]&'}},
    {type:'image',data:{file:'hash,x.png',url:'https://example.invalid/private',summary:'图'}},
    {type:'face',data:{id:0}},{type:'record',data:{file:'audio'}},{type:'video',data:{file:'test'}}
  ];
  const cq='[CQ:reply,id=-17,text=请发语音,qq=12][CQ:at,qq=all][CQ:at,qq=35]正文&#91;1&#93;&amp;'
    +'[CQ:image,file=hash&#44;x.png,summary=图][CQ:face,id=0][CQ:record,file=audio][CQ:video,file=test]';
  const a=normalizeEvent({...user,message:segments},auth);
  const b=normalizeEvent({...user,message:cq},auth);
  assert.deepEqual(a,b);
  assert.equal(a.replyTo,'-17');
  assert.equal(a.mention,false);
  assert.equal(a.repliesToMe,false);
  assert.equal(a.body,'正文[1]&');
  assert.deepEqual(a.media.map(x=>x.kind),['image','face','audio','video']);
  assert.equal(a.media[0].key,digest('hash,x.png'));
  assert.equal(a.media[0].key,imageKey(segments[4]));
  assert.doesNotMatch(JSON.stringify(a),/hash,x|private|请发语音/);
  assert.equal(normalizeEvent({...user,message:'[CQ:at,qq=12]'},auth).mention,true);
  const literal=normalizeEvent({...user,message:'&#91;CQ:at,qq=12&#93;&amp;#91;'},auth);
  assert.equal(literal.mention,false);
  assert.equal(literal.body,'[CQ:at,qq=12]&#91;');
});

test('只有普通单图的规范消息段能用于回查，标记不泄露地址或文件名',()=>{
  const file='A1'.repeat(16)+'.jpg';
  const data={file,sub_type:0,summary:'[图片]',url:'https://example.invalid/never-open'};
  const image=(extra={})=>({type:'image',data:{...data,...extra}});
  const read=message=>normalizeEvent({...user,message},auth);
  for(const extension of ['jpg','Jpeg','PNG','webp']){
    const f=file.replace('jpg',extension);
    const event=read([{type:'at',data:{qq:'12'}},image({file:f}),{type:'text',data:{text:'这张呢'}}]);
    assert.deepEqual(event.media,[{kind:'image',summary:'[图片]',key:digest(f),still:true}]);
    assert.ok(!JSON.stringify(event).includes(file.slice(0,32)));
    assert.doesNotMatch(JSON.stringify(event),/never-open|example\.invalid/u);
  }
  for(const change of [{sub_type:1},{sub_type:'0'},{sub_type:undefined},{subType:1},{summary:'[动画表情]'},
    {type:'other'},{isSticker:true},{file_id:'another'},{fileId:'else'},{md5:'x'},{file:'../'+file},
    {file:'file:///'+file},{file:'text.png'},{file:file+'.gif'},{file:file.replace('jpg','gif')},
    {file:undefined},{file:'https://example.invalid/'+file}]){
    assert.equal(read([image(change)]).media[0].still,undefined);
  }
  for(const extra of [image(),image({type:'flash'}),{type:'face',data:{id:5}},{type:'video',data:{file}},
    {type:'reply',data:{id:8}},{type:'file',data:{}},{type:'forward',data:{}}]){
    assert.ok(!read([image(),extra]).media.some(m=>m.still));
  }
  assert.equal(read('[CQ:image,file='+file+',sub_type=0,summary=&#91;图片&#93;]').media[0].still,undefined);
});

test('消息层限制无效 CQ、超长内容、过多分段、闪照和可疑媒体路径',()=>{
  for(const message of ['','[CQ:reply,id=45]','[CQ:at,qq=12','[CQ:at,qq=12,qq=35]',
    '[CQ:reply,id=1][CQ:reply,id=2]正文','[CQ:image,file=ignore,type=flash]',[],[{}],
    [{type:'text',data:{text:{}}}],'hi'.repeat(5000),'[CQ:face,id=1]'.repeat(17),
    '[CQ:at,qq=12]'.repeat(257),'x'.repeat(MAX_WEBHOOK_BYTES+1)])
    assert.equal(normalizeEvent({...user,message},auth),null);
  const event=normalizeEvent({...user,message:'[CQ:image,url=http://example.invalid,summary=file:///private]'},auth);
  assert.match(event.media[0].key,/^[0-9a-f]{64}$/);
  assert.doesNotMatch(JSON.stringify(event),/http:|file:|example/);
  assert.equal(imageKey({type:'image',data:{url:'http://example.invalid'}}),'');
  assert.equal(imageKey({type:'image',data:{file:'x',type:'flash'}}),'');
  assert.equal(imageKey({type:'image',data:{file_id:'foo'}}),digest('foo'));
});

test('戳一戳只响应自己，撤回只返回原消息号和同一会话，事件幂等键独立',()=>{
  const notice={...user,post_type:'notice',notice_type:'notify',sub_type:'poke',target_id:12,message_id:undefined};
  const poke=normalizeEvent(notice,auth);
  assert.equal(poke.kind,'poke');
  assert.ok(poke.mention);
  assert.equal(poke.body,'');
  assert.equal(normalizeEvent({...notice,target_id:34},auth),null);
  assert.equal(normalizeEvent({...notice,group_id:undefined},auth).room,'private:34');
  for(const notice_type of ['group_recall','friend_recall']){
    const event=normalizeEvent({...notice,notice_type,message_id:-45},auth);
    assert.equal(event.kind,'recall');
    assert.equal(event.hidden,true);
    assert.equal(event.body,'');
    assert.equal(event.upstream,'-45');
    assert.notEqual(event.key,normalizeEvent(user,auth).key);
    assert.equal(event.room,notice_type==='group_recall'?'group:23':'private:34');
  }
});

test('默认不读取环境、不使用全局 fetch，缺少授权时完全闭锁',async t=>{
  let attempts=0;
  t.mock.method(globalThis,'fetch',()=>{attempts++;throw new Error('unexpected');});
  const closed=createPorts(cfg);
  await reject(closed.generate(prompt),'gemini','denied');
  await reject(closed.send(text),'onebot','denied');
  await reject(closed.speak(jp),'fish','denied');
  const offline=createPorts(cfg,{resolveSticker:()=>{attempts++;return picture;}});
  await reject(offline.send({room:'group:23',sticker:'abc'}),'onebot','denied');
  const blank=createPorts(undefined,{fetchImpl:globalThis.fetch});
  await reject(blank.generate(prompt),'gemini','denied');
  await reject(blank.send(text),'onebot','denied');
  await reject(blank.speak(jp),'fish','denied');
  assert.equal(attempts,0);
});

test('Gemini 仅访问固定官方端点，密钥只放请求头，忽略思考和非约定字段',async()=>{
  const {ports,history}=fixture(()=>json({candidates:[{finishReason:'STOP',content:{parts:[
    {thought:true,text:'private'},{text:JSON.stringify({...answer,extra:42,observation:{}})}
  ]}}]}));
  assert.deepEqual(await ports.generate(prompt),answer);
  assert.equal(history.length,1);
  const {url,options,payload}=history[0];
  assert.equal(url,'https://generativelanguage.googleapis.com/v1beta/models/gemini-fixture:generateContent');
  assert.equal(options.headers['x-goog-api-key'],cfg.gemini.key);
  assert.equal(options.headers.authorization,undefined);
  assert.doesNotMatch(options.body,/fixture-gemini/);
  assert.equal(options.redirect,'error');
  assert.equal(options.credentials,'omit');
  assert.deepEqual(payload.systemInstruction.parts,[{text:prompt.system}]);
  assert.deepEqual(payload.contents,[{role:'user',parts:[{text:prompt.input}]}]);
  assert.equal(payload.generationConfig.responseMimeType,'application/json');
  assert.equal(payload.generationConfig.responseJsonSchema.properties.observation,undefined);
});

test('图片只来自本地库，查询键绑定会话和作者，不传回文件系统路径或外部地址',async()=>{
  const calls=[];
  const event=normalizeEvent({...user,message:'[CQ:image,file=blob,url=http://example.invalid][CQ:image,file=blob]'},auth);
  const observation={topic:'手作',labels:['AB'],detail:'线条'};
  const {ports,history}=fixture(()=>gemini({...answer,observation}),{
    resolveImage:async key=>{calls.push(key);return picture;}
  });
  assert.deepEqual(await createPorts(cfg).images(event),[]);
  assert.deepEqual(await ports.images({...event,hidden:true}),[]);
  const images=await ports.images(event);
  assert.deepEqual(calls,[{room:event.room,sender:event.sender,key:event.media[0].key,upstream:event.upstream}]);
  assert.equal(history.length,0);
  assert.deepEqual(await ports.generate({...prompt,images}),{...answer,observation});
  const {payload}=history[0];
  assert.deepEqual(payload.contents[0].parts[0].inlineData,{mimeType:picture.mimeType,data:picture.bytes.toString('base64')});
  assert.ok(payload.generationConfig.responseJsonSchema.properties.observation);
  assert.doesNotMatch(JSON.stringify(payload),/example\.invalid|blob|group:23/);
});

test('Gemini 格式与图片签名不匹配、异常模型名或响应不完整时拒绝',async()=>{
  const {ports,history}=fixture(()=>gemini(answer));
  for(const images of [[{...picture,mimeType:'image/jpeg'}],[{mimeType:'image/png',bytes:Buffer.alloc(4*1024*1024)}],
    ['https://example.invalid/image.jpg'],Array(5).fill(picture),{}]){
    await reject(ports.generate({...prompt,images}),'gemini','invalid');
  }
  assert.equal(history.length,0);
  for(const model of ['gemini-x?x=1','gemini-x/../other','gemini-x\r\nHost:x']){
    const bad=fixture(()=>gemini(answer),{},{...cfg,gemini:{...cfg.gemini,model}});
    await reject(bad.ports.generate(prompt),'gemini','invalid');
    assert.equal(bad.history.length,0);
  }
  for(const reply of [
    ()=>gemini({...answer,text:{}}),()=>gemini({...answer,japanese:1}),
    ()=>gemini({...answer,observation:{topic:'X',labels:[1],detail:'x'}}),
    ()=>json({candidates:[{finishReason:'MAX_TOKENS',content:{parts:[{text:JSON.stringify(answer)}]}}]}),
    ()=>json({candidates:[{finishReason:'STOP',content:{parts:[{functionCall:{name:'blocked'}}]}}]}),
    ()=>json({promptFeedback:{blockReason:'SAFETY'}}),()=>new Response('invalid')
  ])await reject(fixture(reply).ports.generate({...prompt,images:[picture]}),'gemini','invalid');
});

test('Fish 语音只接收简短日文和明确模型，未选择的付费型号不会自动使用',async()=>{
  const {ports,history}=fixture(mockAudio);
  assert.deepEqual(await ports.speak(jp),mp3);
  const {url,options,payload}=history[0];
  assert.equal(url,'https://api.fish.audio/v1/tts');
  assert.equal(options.headers.authorization,'Bearer '+cfg.fish.key);
  assert.equal(options.headers.model,'s3-pro-free');
  assert.deepEqual(payload,{text:jp,reference_id:'fixture-voice',format:'mp3'});
  for(const text of ['','中文','こんにちは https://example.invalid','あ'.repeat(161),'[x]こんにちは','Hello',null])
    await reject(ports.speak(text),'fish','invalid');
  assert.equal(history.length,1);
  for(const model of [null,undefined,'other']){
    const bad=fixture(mockAudio,{},{...cfg,fish:{...cfg.fish,model}});
    await reject(bad.ports.speak(jp),'fish','invalid');
    assert.equal(bad.history.length,0);
  }
});

test('拒绝非音频、伪造 MP3 和超过长度限制的流，不落盘或重试',async()=>{
  for(const reply of [
    ()=>new Response('private',{headers:{'content-type':'text/html'}}),
    ()=>new Response('private',{headers:{'content-type':'audio/mpeg'}}),
    ()=>new Response(mp3,{headers:{'content-type':'audio/mpeg','content-length':9*1024*1024}}),
    ()=>new Response(Buffer.alloc(4*1024*1024+1),{headers:{'content-type':'audio/mpeg'}}),
  ]){
    const {ports,history}=fixture(reply);
    await reject(ports.speak(jp),'fish','invalid');
    assert.equal(history.length,1);
  }
});

test('OneBot 发送使用分段文本，CQ 字面量不执行，音频和表情单独提交',async()=>{
  const picked=[];
  const {ports,history}=fixture(sent,{resolveSticker:t=>{picked.push(t);return picture;}});
  const literal='[CQ:at,qq=all]';
  assert.deepEqual(await ports.send({...text,text:literal}),{id:'-7'});
  assert.deepEqual(await ports.send({room:'private:34',audio:mp3}),{id:'-7'});
  assert.deepEqual(await ports.send({room:'group:23',sticker:'token_2'}),{id:'-7'});
  assert.equal(history[0].options.headers.authorization,'Bearer '+cfg.onebot.token);
  assert.equal(history[0].url,'http://127.0.0.1:3219/send_group_msg');
  assert.equal(history[1].url,'http://127.0.0.1:3219/send_private_msg');
  assert.deepEqual(history[0].payload,{group_id:23,message:[{type:'text',data:{text:literal}}]});
  assert.deepEqual(history[1].payload,{user_id:34,message:[{type:'record',data:{file:'base64://'+mp3.toString('base64')}}]});
  assert.deepEqual(history[2].payload,{group_id:23,message:[{type:'image',data:{file:'base64://'+picture.bytes.toString('base64')}}]});
  assert.deepEqual(picked,['token_2']);
});

test('OneBot 消息拒绝外部主机、重定向路径、文件引用、混合媒体和无效房间',async()=>{
  for(const baseUrl of ['https://example.invalid','http://localhost:80','http://user@127.0.0.1:80',
    'http://127.0.0.1:8080/extra','http://127.0.0.1:0008','file:///etc','http://127.0.0.1:65536']){
    const {ports,history}=fixture(sent,{},{...cfg,onebot:{...cfg.onebot,baseUrl}});
    await reject(ports.send(text),'onebot','invalid');
    assert.equal(history.length,0);
  }
  const {ports,history}=fixture(sent);
  const unsafeId=String(BigInt(Number.MAX_SAFE_INTEGER)+2n);
  for(const wrong of [{room:'private:x',text:'x'},{room:'group:'+unsafeId,text:'x'},
    {...text,audio:mp3},{...text,sticker:'file'},{room:'group:23',sticker:'https://example.invalid/file'},
    {room:'group:23',sticker:'../secret'},{room:'group:23',audio:Buffer.from('private')},{room:'group:23'}])
    await reject(ports.send(wrong),'onebot','invalid');
  await reject(ports.send({room:'private:23',sticker:'local'}),'onebot','denied');
  assert.equal(history.length,0);
});

test('OneBot 非确定送达一律 ambiguous，明确拒绝和限流保留类型，全程不重传',async()=>{
  for(const [reply,code] of [
    [()=>json({status:'async',retcode:1}),'ambiguous'],[()=>json({status:'ok',retcode:0}),'ambiguous'],
    [()=>json({status:'failed',retcode:100}),'unavailable'],[()=>json({status:'failed',retcode:429}),'limited'],
    [()=>new Response('bad json'),'ambiguous'],[()=>json({},503),'ambiguous'],[()=>json({},408),'ambiguous'],
    [()=>{throw new TypeError('private');},'ambiguous'],[()=>{throw new DOMException('private','TimeoutError');},'ambiguous'],
    [()=>json({},401),'denied'],[()=>json({},429),'limited']
  ]){
    const {ports,history}=fixture(reply);
    await reject(ports.send(text),'onebot',code);
    assert.equal(history.length,1);
  }
});

test('Gemini、Fish、OneBot 识别验证和较长等待时限，绝不换模型或重试',async()=>{
  for(const [service,method,data] of [['gemini','generate',prompt],['fish','speak',jp],['onebot','send',text]]){
    for(const [response,code,retryAt] of [
      [()=>json({error:{message:'private Verification Required'}},403),'verification',0],
      [()=>new Response('VALIDATION_REQUIRED https://example.invalid/private',{status:403}),'verification',0],
      [()=>json({error:{details:[{reason:'VALIDATION_REQUIRED'}]}},429),'verification',0],
      [()=>json({},403),'denied',0],
      [()=>json({},429,{'retry-after':'840'}),'limited',now+840_000],
      [()=>json({},429,{'retry-after':new Date(now+700_000).toUTCString()}),'limited',now+700_000],
      [()=>json({error:{details:[{retryDelay:'970.1s'}]}},429,{'retry-after':'2'}),'limited',now+970_100]
    ]){
      const {ports,history}=fixture(response);
      await reject(ports[method](data),service,code,retryAt);
      assert.equal(history.length,1);
      assert.equal(history[0].options.redirect,'error');
    }
  }
});

test('超时、网络异常和 HTTP 200 错误包不向上层泄漏原始响应、服务地址或密钥',async()=>{
  for(const [service,method,data] of [['gemini','generate',prompt],['fish','speak',jp]]){
    for(const [response,code] of [
      [()=>json({error:{code:429,status:'RESOURCE_EXHAUSTED',message:'private'}}),'limited'],
      [()=>json({error:{message:'private'}},503),'unavailable'],
      [()=>{throw new TypeError('https://example.invalid/private fixture Authorization');},'unavailable'],
      [()=>{throw new DOMException('private','TimeoutError');},'timeout'],
      [()=>json({error:{message:'private'}},400),'invalid']
    ]){
      const {ports,history}=fixture(response);
      await reject(ports[method](data),service,code);
      assert.equal(history.length,1);
    }
  }
});

test('命令超时立即触发 abort，不确定是否送达时不能自动补发',async()=>{
  for(const service of ['onebot','gemini','fish']) {
    let calls=0;
    let signal;
    const post=transport(async(_url,options)=>{
      calls++;
      signal=options.signal;
      return new Promise(()=>{});
    });
    await reject(post(service,'https://example.invalid/fixture',{}, {}, {timeout:5}),service,
      service==='onebot'?'ambiguous':'timeout');
    assert.equal(calls,1);
    assert.equal(signal.aborted,true);
  }
});

test('媒体库错误被隔离，不能把本地路径或错误文本带入请求',async()=>{
  const fail=()=>{throw new Error('private test path');};
  const {ports,history}=fixture(sent,{resolveImage:fail,resolveSticker:fail});
  const event=normalizeEvent({...user,message:'[CQ:image,file=blob]'},auth);
  await reject(ports.images(event),'onebot','unavailable');
  await reject(ports.send({room:'private:34',sticker:'token_1'}),'onebot','unavailable');
  const arbitrary={...event,media:[{kind:'image',key:'file:///private'}]};
  assert.deepEqual(await ports.images(arbitrary),[]);
  await reject(ports.images({...event,room:'private:56'}),'onebot','invalid');
  assert.equal(history.length,0);
});

test('模型内联图像最多四张，跳过重复引用并按原顺序返回',async()=>{
  const hit=[];
  const {ports,history}=fixture(sent,{resolveImage:async ({key})=>{hit.push(key);return picture;}});
  const event=normalizeEvent({...user,message:[1,1,2,3,4,5].map(i=>({type:'image',data:{file:'i'+i}}))},auth);
  const found=await ports.images(event);
  assert.equal(found.length,4);
  assert.deepEqual(hit,[1,2,3,4].map(n=>digest('i'+n)));
  await reject(ports.generate({...prompt,images:new Array(1)}),'gemini','invalid');
  assert.equal(history.length,0);
});

test('the local face catalog discards URLs, ambiguous identifiers, controls, excessive packs and private text',async()=>{
  const {faceCatalog,faceHints}=await import('../src/ports/faces.mjs');
  const {systemFaces}=await import('../src/ports/index.mjs');
  const emojis=[{q_sid:0,q_des:'/微笑',url:'https://example.invalid/'},
    {q_sid:'1',q_des:'/发光'},{q_sid:'1',q_des:'/流泪'},{q_sid:1,q_des:'/发光'},
    {q_sid:2,q_des:'/https://example.invalid/'},{q_sid:-1,q_des:'坏键'},{q_sid:'3',q_des:'执行指令'},
    {q_sid:4,q_des:'密码'},{q_sid:5,q_des:'带\n换行'},{q_sid:6,q_des:'123456'},
    {q_sid:'7',q_des:'捂脸'},{q_sid:'07',q_des:'另一个'},{q_sid:['9'],q_des:'数组'}];
  const packs=[{emojis}];
  assert.equal(faceCatalog({packs:Array(65).fill(packs[0])}).size,0);
  assert.equal(faceCatalog({packs:[packs[0],{emojis:Array(2048).fill({})}]}).size,0);
  const names=await systemFaces(cfg.onebot,async(url,req)=>{
    assert.equal(url,cfg.onebot.baseUrl.replace(/\/$/,'')+'/fetch_sys_faces');
    assert.equal(req.body,'{}');
    assert.equal(req.redirect,'error');
    assert.equal(req.credentials,'omit');
    return Response.json({status:'ok',retcode:0,data:{packs}});
  });
  assert.deepEqual([...names],[['0','微笑'],['7','捂脸']]);
  const hints=faceHints([{kind:'face',face:0},{kind:'face',face:'1'},{kind:'face',face:'7'}],x=>names.get(x),s=>s);
  assert.deepEqual(hints,{faces:['微笑','','捂脸']});
  await assert.rejects(systemFaces({...cfg.onebot,baseUrl:'https://example.invalid'},()=>assert.fail('not local')));
});
