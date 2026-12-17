import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {png} from '../fixtures/pixel.mjs';
import {currentImage} from '../src/ports/current-image.mjs';
import {normalizeEvent} from '../src/ports/onebot.mjs';

const now=Date.UTC(2026,0,1);
const onebot={baseUrl:'http://127.0.0.1:4001',token:'sample'};
const url='https://multimedia.nt.qq.com.cn/download?appid=1407&fileid='+'a'.repeat(103)+'&rkey='+'b'.repeat(87)+'&spec=0';
const bytes=png();
const file=createHash('md5').update(bytes).digest('hex').toUpperCase()+'.png';
const image={type:'image',data:{file,sub_type:0,summary:'[图片]',url}};
const original={time:now/1000,user_id:101,message_id:23,message_type:'group',group_id:11,sender:{user_id:101},message:[image]};
function fixture({proof=original,response,body=bytes,status=200,mutate}={}){
  const raw=structuredClone(original);
  raw.message[0].data.url='https://example.invalid/untrusted';
  const signal=new AbortController();
  const event=normalizeEvent({...raw,post_type:'message',self_id:102},{now,selfId:'102'});
  event.connection=signal.signal;
  const calls=[];
  const read=currentImage({onebot,selfId:'102',clock:()=>now,fetchImpl:async(uri,init)=>{
    calls.push({uri,init});
    if(calls.length===1){
      if(mutate)mutate(signal);
      return new Response(JSON.stringify({status:'ok',retcode:0,data:proof}),{status});
    }
    return response??new Response(body,{headers:{'content-type':'application/octet-stream'}});
  }});
  return {calls,event,run:(allowed=()=>true)=>read(event,allowed),signal};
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
