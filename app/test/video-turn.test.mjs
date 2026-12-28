import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(),'video-turn-'));
const prior = process.env.QQ_AGENT_DATA_DIR;
process.env.QQ_AGENT_DATA_DIR = home;
after(()=>{
  if (prior == null) delete process.env.QQ_AGENT_DATA_DIR;
  else process.env.QQ_AGENT_DATA_DIR=prior;
  fs.rmSync(home,{recursive:true,force:true});
});
const {selectVideoTools,bindVideoSession,videoCompletion}=await import('../src/video/turn.js');
const {createWatcher,enabled}=await import('../src/video/watch.js');
const {cancelMessageReads}=await import('../src/core/media-reads.js');
const {projectTranscript}=await import('../src/core/turn-executor-result.js');
const {selectTurnTools}=await import('../src/core/turn-executor-capabilities.js');
const {createDeliveryGuard}=await import('../src/core/delivery-guard.js');
const {getConfig}=await import('../src/core/config.js');
const {executeTool}=await import('../src/tools/tools.js');

const input='BV1Ab1234cDe';
const chatKey='group:100';
const selfId='21';
const model='gemini-4-neon';
const command='/opt/tools/agy';
const config=()=> {
  const cfg=structuredClone(getConfig());
  Object.assign(cfg.api,{apiFormat:'acp',model,acp:{model,command},thinking:{chat:'low'},vision:true});
  cfg.webSearch={enabled:true};
  cfg.messageTypes={images:true,videoFrames:true};
  cfg.onebot.selfId=selfId;
  return cfg;
};
const row=()=>({id:1,mid:'23',senderId:'34',text:'帮我看看 '+input,mentionsSelf:true,eventKind:'message',
  state:'leased',lease_id:'a',self:false});
const request=entry=>({kind:'group',selfId,triggerEntries:[entry]});
const fakeTools=sent=>[{name:'send_message',execute:async(ctx,payload)=>{
  sent.push(payload);ctx.session.sent.push({}); return {content:"ok"};
}},{name:'capture_media_snapshot'},{name:'web_fetch'}];
const plain={messages:[{role:'user',content:'question'}],cacheKey:'old',sessionKey:'reused'};

function turn({watch,complete,tools,entry=row(),refs=[]}={}) {
  const current={...entry};
  const store={findByMid:(k,m)=>k===chatKey && m===entry.mid ? current : null,deliverySource:()=>current};
  const agent={store};
  const session={leaseId:'a',sent:[]};
  const ctx={chatKey,session,store,emit(){},triggerEntries:[entry],mediaSources:new Set()};
  const sent=[];
  if (!tools) {
    tools=fakeTools(sent);
    assert.equal(selectVideoTools(tools,config(),request(entry)),true);
  }
  bindVideoSession(session,tools);
  const delivery=createDeliveryGuard({store,chatKey,triggerEntries:[entry],session,projectionRefs:refs});
  const ctrl=new AbortController();
  const run=videoCompletion({agent,session,chatKey,delivery,projectionRefs:refs,ctx,signal:ctrl.signal,
    watch:watch ?? (async()=>({observation:'private-sentinel'})),complete:complete??(async()=>({ok:true}))});
  const send=(messages,extra={})=>tools[0].execute(ctx,{messages,...extra});
  return {store,session,ctx,ctrl,sent,current,run,send,tools};
}

test('capability selection honours the existing switches, ordinary messages and existing tool policy',()=>{
  const cfg=config();
  assert.equal(enabled(cfg),true);
  for (const mutate of [
    c=>c.api.acp.model='different', c=>c.api.thinking.chat='high',c=>c.api.model='other',
    c=>c.api.apiFormat='other', c=>c.api.vision=false, c=>c.messageTypes.images=false,
    c=>c.messageTypes.videoFrames=false,c=>c.webSearch.enabled=false,c=>c.api.acp.command='agy'
  ]) {
    const c=config();mutate(c);assert.equal(enabled(c),false);
  }
  for (const tools of [fakeTools([]).slice(1),fakeTools([]).slice(0,1)]) {
    assert.equal(selectVideoTools(tools,cfg,request(row())),false);
  }
  const tools=fakeTools([]);
  assert.equal(selectVideoTools(tools,cfg,request({...row(),text:input})),false);
  assert.equal(tools.length,3);
});

test('real capabilities leave only one text tool and do not instantiate plugins or MCP',async()=>{
  const entry=row(),cfg=config();
  const trap=()=>assert.fail('must not load plugins');
  const agent={getIdentityPilot:()=>null,onebot:{selfId},getPlugins:trap,getMcp:trap};
  const caps=selectTurnTools({agent,cfg,persona:cfg.persona,chatKey,chatId:'100',selfNickname:'bot',
    ...request(entry),recentEntries:[entry],stickerEnabled:true});
  assert.deepEqual(caps.openAiTools.map(t=>t.function.name),['send_message']);
  const {ctx,run,session}=turn({tools:caps.builtinToolDefs,entry});
  session.sent=[];
  const calls=[];
  ctx.sender={sendTextBatch:async (key,texts,options)=>{
    calls.push([key,texts,options]);return {sent:[{text:texts[0],messageId:5}],failed:[]};
  }};
  await run(plain);
  assert.ok((await executeTool(caps.toolDefs,ctx,'web_fetch','{}')).isError);
  const result=await executeTool(caps.toolDefs,ctx,'send_message',JSON.stringify({messages:'一张桌子',atUserId:'7'}));
  assert.equal(result.autoFinished,true,JSON.stringify(result));
  assert.equal(calls.length,1);
  assert.equal(calls[0][1].length,1);
  assert.equal(calls[0][2].voice.maxBubbles,1);
  assert.equal(calls[0][2].atUserId,null);
  assert.equal(String(calls[0][2].replyToMessageId),'23');
  assert.ok(!session.handoffDraft);
});

test('observation reused on correction, never mutates input or advances the conversation thread',async()=>{
  let watched=0, calls=0;
  const {run,session}=turn({watch:async()=>{ watched++;return {observation:'private-sentinel'};},
    complete:async args=>{
      calls++;args.beforeRequest();assert.equal(args.cacheKey,'');assert.equal(args.sessionKey,'');
      assert.match(args.messages.at(-1).content,/private-sentinel/);return {};
    }});
  await run(plain);await run(plain);
  assert.equal(watched,1);assert.equal(calls,2);
  assert.equal(plain.messages.length,1);
  assert.doesNotMatch(JSON.stringify(session),/private-sentinel/);
  assert.deepEqual(projectTranscript({session}),{transientRecall:true,providerTranscriptDelta:[],forceThreadRollover:'multimodal-context'});
});

test('no redirects, raw CQ, mass mentions, multiple deliveries or forged recipient',async()=>{
  const {run,send,sent}=turn();
  assert.ok((await send('before')).isError);
  await run(plain);
  for (const text of ['@all','["a","b"]','https://example.test','[CQ:at,qq=all]','a'.repeat(601),['a','b'],'\u200ba']) {
    assert.ok((await send(text)).isError);
  }
  const results=await Promise.all([send('第一段',{atUserId:34,done:true,summary:'bad',replyToMessageId:8}),send('再发')]);
  assert.ok(results[0].autoFinished && results[1].isError);
  assert.deepEqual(sent,[{messages:['第一段'],replyToMessageId:'23'}]);
});

for (const stage of ['observation','reply']) test('mid-flight recall stops '+stage+' even on late resolution',async()=>{
  const gate=Promise.withResolvers();
  let linked;
  const wait=async({signal})=>{
    linked=signal;
    await gate.promise;
    return {observation:'ignored'};
  };
  const {run,store,send}=turn({[stage==='reply'?'complete':'watch']:wait});
  const work=run(plain);
  await new Promise(resolve=>setImmediate(resolve));
  cancelMessageReads(store,'group:101','23');
  assert.equal(linked.aborted,false);
  cancelMessageReads(store,chatKey,'23');
  assert.ok(linked.aborted);
  gate.resolve();
  await assert.rejects(work,{code:'DELIVERY_CANCELLED'});
  assert.ok((await send('no')).isError);
});

test('source identity, lease, author, original text and recall rechecked before each send',async()=>{
  for (const change of [{self:true},{id:9},{lease_id:'other'},{state:'acked'},{eventKind:'recalled'},
    {senderId:'4'},{text:'rewritten'},{mentionsSelf:false}]) {
    const {run,current,send,sent}=turn();
    await run(plain);Object.assign(current,change);
    await assert.rejects(send('stop'),{code:'DELIVERY_CANCELLED'});
    assert.equal(sent.length,0);
  }
});

test('duplicate ticket stops a second reply; no confirmed evidence on refusal',async()=>{
  let passed=0;
  for (const reason of ['duplicate','too_large','too_long','unavailable','cooldown','budget','busy']) {
    const {run}=turn({watch:async()=>({reason}),complete:async args=>{
      passed++;assert.match(args.messages.at(-1).content,/未看到/);
    }});
    if (reason==='duplicate') await assert.rejects(run(plain),{code:'DELIVERY_CANCELLED'});
    else await run(plain);
  }
  assert.equal(passed,6);
});

test('one process gate before booking, no second job, usage exactly once and no retained bytes',async()=>{
  const gate=Promise.withResolvers();
  let jobs=0;
  const usage=[];
  const buffer=Buffer.alloc(128,1);
  const watch=createWatcher({allowed:()=>true,book:()=>{jobs++;return 'ok';},
    download:async()=>{await gate.promise;return {buffer,audio:true};},
    observer:({recordUsage,access})=>async()=>{access.assertOpen();recordUsage({totalTokens:9});return 'ok';}});
  const call=()=>watch({agent:{sessions:{recordExternalUsage:(...args)=>usage.push(args)}},chatKey,entry:row(),
    input,command,signal:new AbortController().signal,check(){}});
  const first=call();assert.deepEqual(await call(),{reason:'busy'});
  gate.resolve();assert.equal((await first).observation,'ok');
  assert.deepEqual(usage,[[{totalTokens:9},{model,feature:'video'}]]);
  assert.equal(jobs,1);assert.ok(buffer.every(v=>v===0));
});

test('quota, preflight and late policy changes cannot start a model; discarded bytes wiped',async()=>{
  for (const stage of ['before','ticket','after']) {
    let ready=stage!=='before',books=0,models=0;
    const buffer=Buffer.alloc(64,42);
    const watch=createWatcher({allowed:()=>ready,book:()=>{books++;return stage==='ticket'?'budget':'ok';},
      download:async()=>{ready=false;return {buffer};},observer:()=>{models++;}});
    const result=await watch({agent:{},chatKey,entry:row(),input,command,signal:new AbortController().signal,check(){}});
    assert.equal(result.reason,stage==='ticket'?'budget':'unavailable');
    assert.equal(books,stage==='before'?0:1);
    if (stage==='after') assert.ok(buffer.every(v=>v===0));
    assert.equal(models,0);
  }
});
