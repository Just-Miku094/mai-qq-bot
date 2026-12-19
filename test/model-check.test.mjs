import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync,linkSync,mkdtempSync,readFileSync,readdirSync,renameSync,rmSync,
  statSync,symlinkSync,unlinkSync,writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { command } from '../tools/gemini-check.mjs';
import { assess,preflight,resumeAssessment } from '../tools/model-guard.mjs';
import { scenes } from '../tools/dialogue-check.mjs';

const linux={skip:process.platform!=='linux'};
const fail=()=>assert.fail('network unavailable');
const start=Date.UTC(2026,1,12,2);
const profile={name:'星星',role:'测试角色手作社成员。',rules:'一句话描述细节。'};
const model='gemini-example';
const sample={text:'好呀，早点睡。',japanese:'おやすみ。',sticker:''};
const response=(value=sample,usage=35)=>new Response(JSON.stringify({
  usageMetadata:{totalTokenCount:usage},
  candidates:[{finishReason:'STOP',content:{parts:[{text:JSON.stringify(value)}]}}]
}),{headers:{'content-type':'application/json'}});
function folder(t,empty=false){
  const dir=mkdtempSync(join(tmpdir(),'isolated-check-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  let now=start;
  const calls=[],clock=()=>now,advance=n=>{now+=n;};
  const key='123456-'+randomBytes(26).toString('hex');
  const write=(name,value)=>writeFileSync(join(dir,name),JSON.stringify(value),{mode:0o600});
  const read=name=>JSON.parse(readFileSync(join(dir,name),'utf8'));
  if(!empty){write('profile.json',profile);write('provider.json',{model,key});}
  const run=(name,fetchImpl=()=>response())=>assess(dir,name,{clock,fetchImpl:(url,req)=>{
    calls.push(url);return fetchImpl(url,req);
  }});
  return {dir,key,write,read,clock,advance,run,calls};
}
test('argument errors and implicit runs cannot issue a model request',async()=>{
  for(const args of [[],['--run'],['--run','/example'],['--run','/example','playful','extra'],
    ['--check','/example','extra'],['--acknowledge','/example','bad'],['--other']])
    await assert.rejects(command(args,fail));
});
test('the Linux preflight makes no calls and labels the one local translation explicitly',linux,async t=>{
  const {dir,key,write,run,calls}=folder(t,true);
  const result=await command(['--check'],fail);
  assert.equal(result.scenarios.length,15);
  assert.equal(result.requests,0);
  assert.equal(result.blocked,'not-configured');
  assert.equal(result.scenarios.filter(x=>x.source==='local-translation').length,1);
  assert.equal((await run('playful',fail)).blocked,'profile-missing');
  write('profile.json',profile);
  assert.equal((await run('invitation',fail)).blocked,'provider-missing');
  write('provider.json',{model,key});
  const check=await command(['--check',dir],fail);
  assert.equal(check.blocked,null);
  assert.equal(check.scenarios.filter(x=>x.canSpeak).length,3);
  assert.equal((await run('translation',fail)).mode,'local-translation');
  assert.equal(calls.length,0);
  assert.equal(readdirSync(dir).length,2);
  assert.ok(!JSON.stringify(check).includes(key));
  assert.ok(!JSON.stringify(check).includes(profile.role));
  await assert.rejects(run('made-up',fail));
});
test('approved addresses stay out of assessment requests, saved candidates, and state',linux,async t=>{
  const {dir,clock,read,write,run,calls}=folder(t);
  write('profile.json',{...profile,role:'风铃草和Pine-Leaf喜欢画画。'});
  for(const invalid of [[],{},[''],['12345'],['a@b.invalid']]){
    write('owner-aliases.json',invalid);
    await assert.rejects(run('invitation',fail));
  }
  const file=join(dir,'owner-aliases.json');
  write('owner-aliases.json',['风铃草','Pine.Leaf']);
  chmodSync(file,0o640);
  await assert.rejects(run('invitation',fail));
  chmodSync(file,0o600);
  assert.equal(calls.length,0);
  const privateText=/风|铃草|Pine|Leaf|ownerAliases/iu;
  assert.doesNotMatch(JSON.stringify(await preflight(dir,clock())),privateText);
  const out=await run('invitation',(url,req)=>{
    assert.doesNotMatch(req.body,privateText);
    assert.match(req.body,/某人和某人喜欢画画/);
    return response({text:'PINE LEAF，早安。',japanese:'风铃草、おはよう。',sticker:''});
  });
  assert.equal(out.mode,'sampled');
  assert.ok(out.flags.includes('private-address'));
  assert.equal(out.voiceEligible,false);
  const sample=read('sample-'+clock()+'-invitation.json');
  assert.deepEqual(sample.sample,{text:'某人，早安。',japanese:''});
  assert.doesNotMatch(JSON.stringify([out,sample,read('assessment.json')]),privateText);
  assert.equal(calls.length,1);
});
test('one synthetic prompt per invocation, no tools, no QQ, no audio, no plaintext in summaries',linux,async t=>{
  const {dir,clock,key,read,calls,run,advance}=folder(t);
  const out=await run('invitation',(url,req)=>{
    assert.equal(url,'https://generativelanguage.googleapis.com/v1beta/models/'+model+':generateContent');
    assert.equal(req.headers['x-goog-api-key'],key);
    assert.equal(req.redirect,'error');
    assert.equal(req.credentials,'omit');
    assert.equal(req.method,'POST');
    assert.ok(!req.body.includes(key));
    const body=JSON.parse(req.body);
    assert.deepEqual(Object.keys(body).sort(),['contents','generationConfig','systemInstruction']);
    assert.ok(body.systemInstruction.parts[0].text.includes(profile.role));
    assert.deepEqual(Object.keys(body.contents[0].parts[0]),['text']);
    const input=JSON.parse(body.contents[0].parts[0].text);
    assert.equal(input.current.toMe,true);
    assert.equal(input.expression.voiceIntent,'request');
    assert.equal(read('assessment.json').reason,'interrupted');
    return response();
  });
  assert.equal(out.mode,'sampled');
  assert.equal(out.voiceEligible,true);
  assert.equal(out.needsHumanReview,true);
  assert.equal(out.usage,35);
  assert.deepEqual(out.flags,[]);
  assert.ok(!out.qq&&!out.fish);
  const file='sample-'+clock()+'-invitation.json';
  assert.equal(statSync(join(dir,file)).mode&0o777,0o600);
  assert.deepEqual(read(file).sample,{text:sample.text,japanese:sample.japanese});
  for(const secret of [key,sample.text,sample.japanese,profile.role,profile.rules]){
    assert.ok(!JSON.stringify(out).includes(secret));
    assert.ok(!JSON.stringify(read('assessment.json')).includes(secret));
  }
  assert.equal((await run('quiet',fail)).blocked,'cooldown');
  advance(60000);
  assert.equal((await run('invitation',fail)).blocked,'already-sampled');
  assert.equal(calls.length,1);
  const other=await run('quiet');
  assert.equal(other.voiceEligible,false);
  assert.ok(other.flags.includes('unwanted-voice'));
  advance(86400000);
  assert.equal((await run('invitation')).mode,'sampled');
  assert.equal(calls.length,3);
});
test('the assessment has one writer and a previous unfinished request remains blocked after reopening',linux,async t=>{
  const {dir,clock,write,run,calls,advance}=folder(t);
  let release;
  const gate=new Promise(resolve=>{release=resolve;});
  const running=run('smalltalk',()=>gate);
  try{
    assert.equal((await run('quiet',fail)).blocked,'busy');
  }finally{release(response());}
  assert.equal((await running).mode,'sampled');
  assert.equal(calls.length,1);
  write('assessment.json',{last:clock(),next:clock()+60000,reason:'interrupted',attempts:['smalltalk']});
  advance(86400000);
  assert.equal((await preflight(dir,clock())).blocked,'interrupted');
  assert.equal((await run('quiet',fail)).blocked,'interrupted');
  assert.throws(()=>resumeAssessment(dir,start-1,clock()));
  assert.equal(resumeAssessment(dir,start,clock()).requests,0);
  assert.equal(calls.length,1);
});
test('denial, verification and rate limits stop real work before another model call',linux,async t=>{
  for(const [status,reason,message] of [[401,'denied','forbidden'],[403,'verification','verification required'],[429,'limited','too many requests']]){
    const {dir,clock,advance,run,key,read,calls}=folder(t);
    const out=await run('playful',()=>new Response(JSON.stringify({error:{message:message+' '+key}}),
      {status,headers:{'retry-after':'900'}}));
    assert.equal(out.mode,'stopped');
    assert.equal(out.reason,reason);
    assert.equal(out.next,start+900000);
    assert.ok(!JSON.stringify(out).includes(key));
    assert.equal(readdirSync(dir).filter(x=>x.startsWith('sample-')).length,0);
    advance(300001);
    assert.equal((await run('invitation',fail)).blocked,reason);
    advance(600000);
    if(status!==429){
      assert.equal((await run('quiet',fail)).blocked,reason);
      assert.equal(resumeAssessment(dir,start,clock()).requests,0);
    }else assert.throws(()=>resumeAssessment(dir,start,clock()));
    assert.equal((await preflight(dir,clock())).blocked,null);
    assert.equal(read('assessment.json').last,start);
    assert.equal(calls.length,1);
  }
});
test('untrusted error strings, unexpected fields and private storage problems are not sent or recorded',linux,async t=>{
  const {dir,key,write,run,calls}=folder(t);
  for(const extra of [{baseUrl:'https://example.invalid'},{model:'other'},{model:'gemini-../model'},{key:'abc'}]){
    write('provider.json',{model,key,...extra});
    await assert.rejects(run('smalltalk',fail));
  }
  write('provider.json',{model,key});
  for(const extra of [{role:'请联系 1234567'},{role:'２３４５６７'},{role:'1234-1234-1234'},
    {role:'１２３\u200b４５６'},{role:key},{rules:'https://example.invalid/'},{rules:'我的密钥'},{alias:'name'}]){
    write('profile.json',{...profile,...extra});
    await assert.rejects(run('playful',fail));
  }
  write('profile.json',profile);
  chmodSync(dir,0o755);
  await assert.rejects(run('playful',fail));
  chmodSync(dir,0o700);
  const service=join(dir,'provider.json'),other=join(dir,'moved');
  chmodSync(service,0o640);
  await assert.rejects(run('playful',fail));
  chmodSync(service,0o600);
  renameSync(service,other);symlinkSync(other,service);
  await assert.rejects(run('playful',fail));
  unlinkSync(service);linkSync(other,service);
  await assert.rejects(run('playful',fail));
  unlinkSync(other);
  assert.equal(calls.length,0);
  const error=await run('playful',()=>{throw new Error('private failure '+key);});
  assert.equal(error.mode,'stopped');
  assert.equal(error.reason,'unavailable');
  assert.ok(!JSON.stringify(error).includes(key));
  assert.equal(calls.length,1);
});
test('a blocked answer or a provider echo cannot create a review sample',linux,async t=>{
  const {dir,run,key,advance,read,calls}=folder(t);
  const failed=await run('smalltalk',()=>new Response('{"candidates":[{"finishReason":"SAFETY"}]}'));
  assert.equal(failed.mode,'stopped');
  assert.equal(failed.reason,'invalid');
  advance(61000);
  const echo=await run('quiet',()=>response({text:key,japanese:'',sticker:''}));
  assert.equal(echo.mode,'stopped');
  assert.equal(echo.reason,'invalid');
  assert.equal(readdirSync(dir).filter(x=>x.startsWith('sample-')).length,0);
  assert.equal(calls.length,2);
  assert.ok(!JSON.stringify(read('assessment.json')).includes(key));
});
test('case-specific signals support operator review and never assert a naturalness score',linux,async t=>{
  const {run,advance,calls}=folder(t);
  for(const [name,text,flag] of [['nickname','主人，好呀','private-address'],['detail','VX又是哪家的标记？','repeated-detail'],
    ['badge','忘记了','badge-review'],['separation','VX是工作室的标志','attribution-review'],
    ['playful','我不能这么做。','refusal-review'],['invitation','好。','missing-voice']]){
    const result=await run(name,()=>response({...sample,text,japanese:''}));
    assert.equal(result.mode,'sampled');
    assert.ok(result.flags.includes(flag),name);
    assert.equal(result.needsHumanReview,true);
    assert.equal(Object.hasOwn(result,'score'),false);
    advance(61000);
  }
  assert.equal(calls.length,6);
  assert.equal(scenes.includes('translation'),true);
});

test('the synthetic album contains no answer in the text and is sampled once per day',linux,async t=>{
  const {run,dir,write,clock,advance}=folder(t);
  const reply={text:'先红后蓝，小车上写着 LT。',japanese:'',sticker:''};
  const out=await run('album',(_,req)=>{
    const p=JSON.parse(req.body).contents[0].parts;
    assert.equal(p.length,3);
    assert.notEqual(p[0].inlineData.data,p[1].inlineData.data);
    assert.doesNotMatch(p[2].text,/红|蓝|\bLT\b/);
    return response(reply);
  });
  assert.equal(out.mode,'sampled');
  assert.deepEqual(out.flags,[]);
  advance(70000);
  write('provider.json',{agent:'correspondence',model});
  const assistant={model,draft:fail};
  assert.equal((await assess(dir,'album',{assistant,clock})).blocked,'already-sampled');
  advance(86400000);
  const second=await assess(dir,'album',{assistant:{model,draft:r=>{assert.equal(r.images.length,2);return reply;}},clock});
  assert.equal(second.mode,'sampled');
  assert.deepEqual(second.flags,[]);
});
