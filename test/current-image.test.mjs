import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {png} from '../fixtures/pixel.mjs';
import {currentImage,visualLayout} from '../src/ports/current-image.mjs';
import {normalizeEvent} from '../src/ports/onebot.mjs';

const now=Date.UTC(2026,0,1);
const onebot={baseUrl:'http://127.0.0.1:4001',token:'sample'};
const url='https://multimedia.nt.qq.com.cn/download?appid=1407&fileid='+'a'.repeat(103)+'&rkey='+'b'.repeat(87)+'&spec=0';
const bytes=png();
const file=createHash('md5').update(bytes).digest('hex').toUpperCase()+'.png';
const image={type:'image',data:{file,sub_type:0,summary:'[图片]',url}};
const original={time:now/1000,user_id:101,message_id:23,message_type:'group',group_id:11,sender:{user_id:101},message:[image]};
function fixture({eventData=original,proof=eventData,response,body=bytes,status=200,mutate,convert,download}={}){
  const raw=structuredClone(eventData);
  raw.message[0].data.url='https://example.invalid/untrusted';
  const signal=new AbortController();
  const event=normalizeEvent({...raw,post_type:'message',self_id:102},{now,selfId:'102'});
  event.connection=signal.signal;
  const calls=[],reports=[];
  const read=currentImage({onebot,selfId:'102',clock:()=>now,convert,fetchImpl:async(uri,init)=>{
    calls.push({uri,init});
    if(calls.length===1){
      if(mutate)mutate(signal);
      return new Response(JSON.stringify({status:'ok',retcode:0,data:proof}),{status});
    }
    return download?download(uri,calls.length-2):response??new Response(body,{headers:{'content-type':'application/octet-stream'}});
  }});
  return {calls,reports,event,run:(allowed=()=>true)=>read(event,allowed,s=>reports.push(s)),signal};
}
test('a second authenticated message check binds fresh bytes without forwarding the protocol credential',async()=>{
  const {calls,run,event}=fixture();
  assert.deepEqual(await run(),[{mimeType:'image/png',bytes}]);
  assert.equal(calls.length,2);
  assert.equal(calls[0].uri,onebot.baseUrl+'/get_msg');
  assert.equal(calls[0].init.headers.authorization,'Bearer sample');
  assert.deepEqual(JSON.parse(calls[0].init.body),{message_id:23});
  assert.equal(calls[1].uri,url);
  assert.equal(calls[1].init.credentials,'omit');
  assert.equal(calls[1].init.redirect,'error');
  assert.equal(calls[1].init.referrerPolicy,'no-referrer');
  assert.deepEqual(Object.keys(calls[1].init.headers),['accept']);
  assert.doesNotMatch(JSON.stringify(event),/fileid|rkey|example|https|\.png/);
});
test('no attempt for a historical, retracted, mixed, flash, disabled or unconfirmed picture',async()=>{
  for(const patch of [{at:now-30001},{at:now+1},{connection:null},{mine:true},{hidden:true},{kind:'recall'},
    {upstream:'1000000000000000000'},{media:[]},{media:[{kind:'image',summary:'[图片]'}]}]){
    const {event,run,calls}=fixture();
    Object.assign(event,patch);
    assert.deepEqual(await run(),[]);
    assert.equal(calls.length,0);
  }
  const {run,calls}=fixture();
  assert.deepEqual(await run(()=>false),[]);
  assert.equal(calls.length,0);
});
test('the current sender, time, account, room and ordinary single image must match twice',async()=>{
  for(const patch of [{user_id:103},{self_id:103},{post_type:'notice'},{sender:{}},{time:now/1000-1},
    {message_id:999},{group_id:14},{message_type:'private'},{deleted:true},{recalled:true},{hidden:true},
    {message:[image,image]},{message:[image,{type:'text',data:{text:'other'}}]},
    ...[{file:'0'.repeat(32)+'.jpg'},{type:'flash'},{sub_type:1},{isSticker:true}].map(x=>({
      message:[{...image,data:{...image.data,...x}}]}))]){
    const {run,calls}=fixture({proof:{...original,...patch}});
    assert.deepEqual(await run(),[]);
    assert.equal(calls.length,1);
  }
  const {run,calls}=fixture({mutate:s=>s.abort()});
  assert.deepEqual(await run(),[]);
  assert.equal(calls.length,1);
  await assert.rejects(fixture({status:403}).run(),{code:'denied'});
});
test('refuse redirection, changed bytes, oversized files, other origins, paths and query keys',async()=>{
  for(const u of [url.replace('https','http'),url.replace('.cn','.cn.example.invalid'),url.replace('.cn','.cn@127.0.0.1'),
    url.replace('.cn','.cn:443'),url.replace('download','other'),url.replace('1407','1234'),url+'&spec=0',
    url+'#x',url+'&key=x',url.replace('fileid=','fileid=%2f'),url.replace('rkey=','token=')]){
    const {run,calls}=fixture({proof:{...original,message:[{...image,data:{...image.data,url:u}}]}});
    assert.deepEqual(await run(),[]);
    assert.equal(calls.length,1);
  }
  for(const opt of [{response:new Response(null,{status:301})},{body:png(1,1,120)},
    {body:'bad'},{body:Buffer.alloc(3*1024*1024+1)},{response:new Response(bytes,{headers:{'content-length':'4000000'}})}]){
    const {run,calls}=fixture(opt);
    assert.deepEqual(await run(),[]);
    assert.equal(calls.length,2);
  }
});

const jpeg=Buffer.from('ffd8ffc0000b080001000101011100ffda0008010100003f0000ffd9','hex');
const gif=Buffer.concat([Buffer.from('GIF89a'),Buffer.alloc(20),Buffer.of(59)]);
const mp4=Buffer.from('000000186674797069736f6d0000020069736f6d69736f32','hex');
const filename=(body,ext)=>createHash('md5').update(body).digest('hex')+'.'+ext;
const reaction=body=>({type:'image',data:{file:filename(body,'jpg'),url,sub_type:1,summary:'[动画表情]'}});
const movieUrl='https://multimedia.nt.qq.com.cn/download?appid=1415&format=origin&orgfmt=t264&spec=0&rkey='+'r'.repeat(230);
const movie={type:'video',data:{file:filename(mp4,'mp4'),url:movieUrl}};
const convert=async(bytes,signal)=>{
  assert.equal(signal.aborted,false);
  if(bytes.equals(mp4))return {bytes:jpeg,frames:9,columns:3,ms:36900};
  if(bytes.equals(gif))return {bytes:jpeg,frames:6,columns:3,ms:0};
  assert.fail('unexpected format');
};
test('the signed proof binds a mixed album in order, recognizes renamed GIFs and distinguishes static reactions',async()=>{
  const message=[{type:'reply',data:{id:'31'}},image,reaction(jpeg),reaction(gif),movie,{type:'text',data:{text:'看这几张'}}];
  const {run,calls,reports,event}=fixture({eventData:{...original,message},convert,
    download:(_,n)=>new Response([bytes,jpeg,gif,mp4][n])});
  const photos=await run();
  assert.deepEqual(photos.map(p=>p.mimeType),['image/png','image/jpeg','image/jpeg','image/jpeg']);
  assert.deepEqual(visualLayout(photos),[
    {slot:1,kind:'image',frames:1,columns:1,ms:0},
    {slot:2,kind:'reaction',frames:1,columns:1,ms:0},
    {slot:3,kind:'gif',frames:6,columns:3,ms:0},
    {slot:4,kind:'video',frames:9,columns:3,ms:36900}
  ]);
  assert.equal(visualLayout(photos.slice()),undefined);
  assert.equal(event.media.some(m=>m.still),false);
  assert.doesNotMatch(JSON.stringify(event),/fileid|rkey|https|\.jpg|\.mp4|\.png/);
  assert.equal(calls.length,5);
  for(const {init} of calls.slice(1)){
    assert.equal(init.redirect,'error');
    assert.equal(init.credentials,'omit');
    assert.equal(init.headers.authorization,undefined);
  }
  assert.deepEqual(reports,['album']);
});
test('a missing part does not renumber its siblings or resend the same file',async()=>{
  const {reports,run,calls}=fixture({eventData:{...original,message:[movie,image,image]},convert,
    download:(_,n)=>new Response(n?bytes:Buffer.alloc(20))});
  const photos=await run();
  assert.equal(photos.length,2);
  assert.equal(calls.length,3);
  assert.deepEqual(visualLayout(photos).map(v=>v.slot),[2,3]);
  assert.deepEqual(reports,['partial']);
});
test('no decoder access from unknown, flash, forwarded, edited, mismatched or recalled media',async()=>{
  const at={type:'at',data:{qq:'102'}};
  for(const item of [{type:'file',data:{}},{type:'forward',data:{}},{type:'image',data:{...image.data,type:'flash'}},
    {type:'video',data:{...movie.data,file:'local.mp4'}},{type:'image',data:{...reaction(gif).data,flash:true}}]){
    const {run,calls}=fixture({eventData:{...original,message:[movie,item]},convert});
    assert.deepEqual(await run(),[]);
    assert.equal(calls.length,0);
  }
  for(const message of [[at,image,movie],[movie,image],[at,movie,reaction(bytes)],[at,movie,image,{type:'reply',data:{id:44}}]]){
    const {run,calls}=fixture({eventData:{...original,message:[at,movie,image]},proof:{...original,message},convert});
    assert.deepEqual(await run(),[]);
    assert.equal(calls.length,1);
  }
  const a=fixture({eventData:{...original,message:[movie]},body:mp4,
    convert:async(...args)=>{a.signal.abort();return convert(...args);}});
  assert.deepEqual(await a.run(),[]);
  assert.deepEqual(a.reports,['expired']);
  const b=fixture({eventData:{...original,message:[movie]},body:mp4,convert:async()=>({bytes:jpeg,frames:1,columns:1,ms:3000})});
  assert.deepEqual(await b.run(),[]);
  assert.deepEqual(b.reports,['decode']);
});
test('only current room video variants with exact byte identity pass',async()=>{
  const eventData={...original,message:[movie]};
  for(const u of [movieUrl.replace('t264','t265'),movieUrl.replace('origin&orgfmt=t264&spec=0','t264&orgfmt=t265&spec=200300')]){
    const {run,reports}=fixture({eventData,proof:{...original,message:[{...movie,data:{...movie.data,url:u}}]},body:mp4,convert});
    assert.equal((await run()).length,1);
    assert.deepEqual(reports,['video']);
  }
  for(const u of [movieUrl.replace('1415','1413'),movieUrl.replace('t264','text'),movieUrl.replace('origin','t264'),
    movieUrl+'&spec=0',movieUrl+'#x',movieUrl.replace('https','http'),movieUrl.replace('rkey=','rkey=../')]){
    const {run,reports,calls}=fixture({eventData,proof:{...original,message:[{...movie,data:{...movie.data,url:u}}]},body:mp4,convert});
    assert.deepEqual(await run(),[]);
    assert.equal(calls.length,1);
    assert.deepEqual(reports,['address']);
  }
  const {run,reports}=fixture({eventData,body:Buffer.concat([mp4,Buffer.of(0)]),convert});
  assert.deepEqual(await run(),[]);
  assert.deepEqual(reports,['mismatch']);
});

test('larger albums verify every slot but only the first four are candidates',async()=>{
  const eventData={...original,message:[image,image,image,image,movie]};
  const allowed=fixture({eventData,convert});
  const photos=await allowed.run();
  assert.deepEqual(visualLayout(photos).map(v=>v.slot),[1,2,3,4]);
  assert.equal(allowed.calls.length,2);
  assert.deepEqual(allowed.reports,['partial']);
  const changed=fixture({eventData,proof:{...original,message:Array(5).fill(image)},convert});
  assert.deepEqual(await changed.run(),[]);
  assert.equal(changed.calls.length,1);
  const tooLarge=fixture({eventData:{...original,message:[movie,image]},convert,
    download:()=>new Response(mp4,{headers:{'content-length':'90000000'}})});
  assert.deepEqual(await tooLarge.run(),[]);
  assert.equal(tooLarge.calls.length,2);
  assert.deepEqual(tooLarge.reports,['size']);
});
