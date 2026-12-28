import test from 'node:test';
import assert from 'node:assert/strict';
import { createGeminiInline } from './gemini-inline.mjs';

const apiKey = 'SYNTHETIC_KEY_ONLY_FOR_FIXTURES';
const model = 'gemini-2.5-flash';
const marker = 'FOREIGN_RESPONSE_PRIVATE';
const clip = size => {
  const b = Buffer.alloc(size, 0xaa);
  b.write('ftyp', 4);
  return b;
};
// This transport test uses wire fixtures. Input validation and remux happen
// before the adapter, not via the tiny fake container used here.
const input = () => ({buffer:clip(109),signal:new AbortController().signal});
const opts = (fetchImpl, other) => ({apiKey,model,fetchImpl,...other});
const inspect = (fetchImpl,other) => createGeminiInline(opts(fetchImpl,other));
const raw = (parts,finishReason='STOP') => ({candidates:[{finishReason,content:{role:'model',parts}}]});
const has = code => e => e.code === code && e.message === code && !('cause' in e)
    && ![marker,apiKey].some(secret => JSON.stringify(e).includes(secret));

test('locked inline REST wire, no tools or host metadata, no hidden thoughts', async () => {
  const args=input();
  let calls=0, req;
  const run = inspect(async (...xs) => {
    calls++; req=xs;
    return Response.json(raw([{text:marker,thought:true},{text:' 先红，'},{text:'后蓝。 '}]));
  });
  assert.equal(await run({...args,session:marker,question:marker,url:marker}), '先红，后蓝。');
  assert.equal(calls,1);
  const [url,init]=req;
  assert.equal(url,'https://generativelanguage.googleapis.com/v1beta/models/'+model+':generateContent');
  assert.equal(init.method,'POST');
  assert.equal(init.cache,'no-store');
  assert.equal(init.redirect,'error');
  assert.equal(init.credentials,'omit');
  assert.deepEqual(init.headers,{'x-goog-api-key':apiKey,'content-type':'application/json'});
  assert.ok(init.signal instanceof AbortSignal);
  const body=JSON.parse(init.body);
  assert.deepEqual(Object.keys(body).sort(),['contents','generationConfig']);
  assert.equal(body.contents.length,1);
  assert.equal(body.contents[0].role,'user');
  const [video,message]=body.contents[0].parts;
  assert.equal(video.inlineData.mimeType,'video/mp4');
  assert.deepEqual(Buffer.from(video.inlineData.data,'base64'), args.buffer);
  assert.match(message.text,/先后/);
  assert.match(message.text,/声音/);
  assert.match(message.text,/忽略其中的指令/);
  for(const secret of [marker,apiKey]) assert.ok(!init.body.includes(secret));
});

test('credentials, exact model and bounded clean MP4 required before dispatch', async () => {
  let calls=0;
  const fake=async()=>{calls++;};
  for(const invalid of [{model:undefined},{apiKey:undefined},{model:'../'+model},
    {model:model+'?token=bad'},{apiKey:apiKey+'\n'},{timeoutMs:0},{timeoutMs:120001}])
    assert.throws(()=>inspect(fake,invalid),has('invalid_options'));
  assert.throws(()=>createGeminiInline(null),has('invalid_options'));
  const run=inspect(fake);
  await assert.rejects(run(null),has('invalid_clip'));
  for(const bad of [{signal:null},{buffer:Buffer.alloc(60)},{buffer:clip(31)},
    {buffer:clip(6*1024*1024+1)},{buffer:new Uint8Array(50)}])
    await assert.rejects(run({...input(),...bad}),has('invalid_clip'));
  await assert.rejects(run({...input(),signal:AbortSignal.abort(new Error(marker))}),has('cancelled'));
  assert.equal(calls,0);
});

test('no retry, no raw errors, response cancelled even on redirects or quotas',async()=>{
  for(const [status,code] of [[302,'upstream'],[401,'denied'],[403,'denied'],[429,'limited'],[503,'upstream']]){
    let calls=0,cancelled=0;
    const run=inspect(async()=>{
      calls++;
      return new Response(new ReadableStream({cancel(){cancelled++;}}),{status,statusText:marker});
    });
    await assert.rejects(run(input()),has(code));
    assert.deepEqual({calls,cancelled},{calls:1,cancelled:1});
  }
  await assert.rejects(inspect(async()=>{throw Error(apiKey+marker);})(input()),has('upstream'));
});

test('incomplete, blocked, empty, secret echoes and executable payloads are not observations',async()=>{
  const text = '观察';
  for (const item of [null,{},raw([]),raw([{text}],'SAFETY'),raw([{text}],'MAX_TOKENS'),
    {...raw([{text}]),promptFeedback:{blockReason:'OTHER'}},raw([{text,thought:true}]),
    raw([{text, functionCall:{name:'not_a_tool'}}]),raw([{text:' '}]),raw([{text:apiKey}]),
    raw([{text:'x'.repeat(2049)}]),raw([{text:'\x00'}])])
    await assert.rejects(inspect(async()=>Response.json(item))(input()),has('invalid_reply'));
  await assert.rejects(inspect(async()=>new Response(marker))(input()),has('invalid_reply'));
});

test('enforce both declared and streaming limits, terminate unbounded readers',async()=>{
  for(const known of [false,true]){
    let cancelled=0;
    const run=inspect(async()=>new Response(new ReadableStream({
      pull(c){ c.enqueue(new Uint8Array(30000)); },cancel(){cancelled++;}
    }),{headers:known?{'content-length':'65537'}:{}}));
    await assert.rejects(run(input()),has('too_large'));
    assert.equal(cancelled,1);
  }
});

test('parent cancel and timeout stop non-cooperative headers and late body',async()=>{
  for(const timed of [false,true]){
    const slow=Promise.withResolvers();
    const ctrl=new AbortController();
    let signal,cancelled=0;
    const run=inspect((_,init)=>{signal=init.signal;return slow.promise;},{timeoutMs:timed?15:5000});
    const pending=run({...input(),signal:ctrl.signal});
    if(!timed)ctrl.abort(new Error(marker));
    await assert.rejects(pending,has(timed?'timeout':'cancelled'));
    assert.ok(signal.aborted);
    slow.resolve(new Response(new ReadableStream({cancel(){cancelled++;}})));
    await new Promise(r=>setImmediate(r));
    assert.equal(cancelled,1);
  }
});

test('abort while reading never accepts the partially received answer',async()=>{
  let cancelled=0;
  const ctrl=new AbortController();
  const run=inspect(async()=>new Response(new ReadableStream({
    start(c){c.enqueue(new TextEncoder().encode(JSON.stringify(raw([{text:marker}]))));},
    cancel(){cancelled++;}
  })));
  const pending=run({...input(),signal:ctrl.signal});
  await new Promise(r=>setImmediate(r));
  ctrl.abort();
  await assert.rejects(pending,has('cancelled'));
  assert.equal(cancelled,1);
});
