import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { createAcpVideo } from '../src/video/acp-video.js';

const command = '/fixture/agy';
const canary = 'DO_NOT_RETURN_ABC.invalid/private';
const model = 'gemini-4-neon';
const clip = Buffer.alloc(96, 123);
clip.write('ftyp',4);
const line = '蓝色变成黄色。';
const initOK = {protocolVersion:1,agentCapabilities:{promptCapabilities:{embeddedContext:true}}};
const usage = {inputTokens:11,outputTokens:6,cachedReadTokens:4,totalTokens:17};
const checked = {promptTokens:11,completionTokens:6,totalTokens:17,cachedTokens:4};
const ok = {stopReason:'end_turn',usage};
const fault = (code, more={}) => Object.assign(new Error(canary), {code,...more});
function fails(p, code) {
  return assert.rejects(p, e => {
    assert.equal(e.code,code);
    assert.equal(e.message,code);
    assert.ok(!JSON.stringify(e).includes(canary));
    return true;
  });
}

function fixture(opts={}) {
  const rows=[], sessions=[], captured=[];
  let paused = false;
  const access = {
    assertOpen() {if(paused) throw fault('ACP_ACCESS_DENIED');},
    capture(e){captured.push(e);paused=true;}
  };
  const connection = () => {
    const sid='clip-'+sessions.length;
    const log = {sid,requests:[],events:[],closed:0};
    sessions.push(log);
    let notify, server;
    let selected=opts.selected??model, level=opts.level??'low';
    const configOptions = () => [
      ...(opts.missingModel?[]:[{id:'model', currentValue:selected}]),
      ...(opts.missingEffort?[]:[{id:opts.option??'thought_level',currentValue:level}])
    ];
    const update = (sessionUpdate,content,sessionId=sid) =>
      notify({method:'session/update',params:{sessionId,update:{sessionUpdate,content}}});
    const message = (text,sessionId) => update('agent_message_chunk',{type:'text',text},sessionId);
    Object.assign(log,{message,update,server:request=>server(request)});
    return {
      setHandlers(n,h){notify=n;server=h;},
      start(cmd,args,cwd) {
        Object.assign(log,{cmd,args,cwd,initial:readdirSync(cwd),mode:statSync(cwd).mode & 0o777});
      },
      notify(method,p) {log.events.push([method,p]);},
      async close(){log.closed++;},
      async request(method,p,timeoutMs,signal){
        log.requests.push({method,p,timeoutMs,signal});
        if(method==='initialize') return opts.init??initOK;
        if(method==='session/new') {
          if(opts.pauseAfterNew) paused=true;
          return {sessionId:sid,configOptions:configOptions()};
        }
        if(method==='session/set_config_option'){
          message(canary);
          if(p.configId==='model'){if(!opts.stuckModel)selected=p.value;}
          else if(!opts.stuckLevel)level=p.value;
          return {configOptions:configOptions()};
        }
        if(method==='session/close'){
          if(opts.atClose) await opts.atClose(log);
          return {};
        }
        if(method!=='session/prompt') throw fault('unexpected_method');
        if(opts.reply) return opts.reply({sid,signal,update,message,server,log});
        message(line);
        return ok;
      }
    };
  };
  const observe = createAcpVideo({command,connection,access,timeoutMs:opts.timeoutMs??3000,
    recordUsage(row){rows.push(row);if(opts.badAccounting)throw fault('private');return opts.account?.();}});
  const run = (ctrl=new AbortController(),buffer=clip) => observe({buffer,signal:ctrl.signal});
  const calls = m=>sessions.flatMap(s=>s.requests.filter(r=>r.method===m));
  function cleaned(prompts) {
    assert.equal(calls('session/prompt').length,prompts);
    assert.equal(rows.length,prompts);
    for (const s of sessions){
      assert.equal(s.closed,1);
      assert.equal(existsSync(s.cwd),false);
      assert.ok(s.requests.filter(r=>r.method==='session/prompt').length<=1);
      if(s.requests.some(r=>r.method==='session/new')){
        assert.equal(s.requests.at(-1).method,'session/close');
        assert.deepEqual(s.requests.at(-1).p,{sessionId:s.sid});
      }
    }
  }
  return {observe,run,rows,sessions,calls,cleaned,captured,pause(){paused=true;}};
}

test('reject malformed options, pre-cancelled calls and invalid blobs before spawning',async()=>{
  for(const opts of [{command:'agy'},{command:'/tmp/other'},{timeoutMs:0},{timeoutMs:45001},{timeoutMs:0.1},
    {connection:null},{recordUsage:null}])
    assert.throws(()=>createAcpVideo({command,recordUsage(){},...opts}),{code:'invalid_options'});
  const f=fixture();
  const c=new AbortController();c.abort(fault('halt'));
  await fails(f.run(c),'cancelled');
  await fails(f.observe({buffer:clip}),'invalid_clip');
  for(const b of [null,clip.subarray(0,31),new Uint8Array(clip),Buffer.alloc(96),Buffer.concat([clip,Buffer.alloc(6*1024*1024)])])
    await fails(f.run(undefined,b),'invalid_clip');
  assert.equal(f.sessions.length,0);f.cleaned(0);
});

test('embedded MP4 arrives intact, fresh sandbox per session, no user context, no MCP', async()=>{
  const f=fixture({selected:'other',level:'high',option:'reasoning_effort',reply({message,update}){
    message(canary,'different');
    update('agent_thought_chunk',{type:'text',text:canary});
    message(line.slice(0,2));message(line.slice(2));
    return {...ok,output:canary};
  }});
  assert.equal(await f.run(),line);
  f.sessions[0].message(canary);
  assert.equal(await f.run(),line);
  f.cleaned(2);
  assert.deepEqual(f.rows,[checked,checked]);
  assert.ok(f.rows.every(Object.isFrozen));
  assert.equal(new Set(f.sessions.map(s=>s.cwd)).size,2);
  for(const s of f.sessions){
    assert.equal(s.cmd,command);
    assert.deepEqual(s.args,['acp','--sandbox','--include-default-customizations=false','--disable-telemetry']);
    assert.deepEqual(s.initial,[]);assert.equal(s.mode,0o700);
    assert.deepEqual(s.requests.map(r=>r.method),['initialize','session/new','session/set_config_option',
      'session/set_config_option','session/prompt','session/close']);
    assert.deepEqual(s.requests[0].p.clientCapabilities,{fs:{readTextFile:false,writeTextFile:false},terminal:false});
    assert.deepEqual(s.requests[1].p,{cwd:s.cwd,mcpServers:[]});
    assert.deepEqual(s.requests.slice(2,4).map(r=>r.p),[
      {sessionId:s.sid,configId:'model',value:model},{sessionId:s.sid,configId:'reasoning_effort',value:'low'}]);
    const {sessionId,prompt}=s.requests[4].p;
    assert.equal(sessionId,s.sid);assert.equal(prompt.length,2);
    assert.equal(prompt[0].type,'text');assert.ok(!prompt[0].text.includes(canary));
    assert.deepEqual(prompt[1],{type:'resource',resource:{
      uri:'memory:///clip.mp4',mimeType:'video/mp4',blob:clip.toString('base64')}});
    assert.equal(new Set(s.requests.slice(0,-1).map(r=>r.signal)).size,1);
    assert.ok(s.requests[4].signal instanceof AbortSignal);
    assert.deepEqual(s.events,[]);
  }
});

test('no re-encoding as image, no implicit model, no downshift and no retry',async()=>{
  for(const opts of [{init:{...initOK,protocolVersion:0}},{init:{protocolVersion:1}},
    {init:{protocolVersion:1,agentCapabilities:{promptCapabilities:{image:true,audio:true}}}},
    {missingModel:true},{missingEffort:true},{selected:'other',stuckModel:true},{level:'high',stuckLevel:true}]){
    const f=fixture(opts);
    await fails(f.run(),'unsupported');
    f.cleaned(0);
    assert.equal(f.sessions.length,1);
  }
});

test('recheck access before spawn and prompt, only zero-input service notices pause the channel',async()=>{
  const pre=fixture();pre.pause();await fails(pre.run(),'paused');assert.equal(pre.sessions.length,0);
  const mid=fixture({pauseAfterNew:true});await fails(mid.run(),'paused');mid.cleaned(0);
  for(const notice of ['⚠ Verification Required','⚠ HTTP 429','⚠ permission denied']){
    const f=fixture({reply({message}){message(notice+' '+canary);return {stopReason:'end_turn'};}});
    await fails(f.run(),'paused');await fails(f.run(),'paused');f.cleaned(1);
    assert.equal(f.captured.length,1);assert.equal(f.sessions.length,1);assert.deepEqual(f.rows,[null]);
    const caption=fixture({reply({message}){message(notice);return ok;}});
    assert.equal(await caption.run(),notice);assert.deepEqual(caption.captured,[]);caption.cleaned(1);
  }
});

test('no tools, FS, permission approval or late result even if the provider returns success',async()=>{
  for(const method of ['session/request_permission','fs/read_text_file','terminal/create','tool_call','tool_call_update']){
    let outcome, denied;
    const f=fixture({async reply({server,update,message}){
      if(method.startsWith('tool'))update(method,{});
      else try {outcome=await server({method,params:{toolCall:{name:'read_file',args:{Path:canary}}}});}
        catch(e){denied=e.code;}
      message(canary);return ok;
    }});
    await fails(f.run(),'tool_denied');
    if(method==='session/request_permission')assert.deepEqual(outcome,{outcome:{outcome:'cancelled'}});
    else if(!method.startsWith('tool'))assert.equal(denied,'denied');
    f.cleaned(1);assert.deepEqual(f.rows,[checked]);
    const s=f.sessions[0];assert.deepEqual(s.events,[['session/cancel',{sessionId:s.sid}]]);
  }
});

test('single-flight slot retained until cleanup; revocation cancels active call and seals late chunks',async()=>{
  const ready=Promise.withResolvers(), release=Promise.withResolvers();
  const ctrl=new AbortController();
  const f=fixture({async reply({message,signal}){
    ready.resolve(signal);await release.promise;
    message(canary);return ok;
  }});
  const job=f.run(ctrl);
  const active=await ready.promise;
  await fails(f.run(),'busy');ctrl.abort(fault('secret'));assert.equal(active.aborted,true);
  await fails(f.run(),'busy');release.resolve();await fails(job,'cancelled');
  f.cleaned(1);assert.deepEqual(f.rows,[checked]);
  assert.equal(f.sessions.length,1);assert.equal(f.sessions[0].events.length,1);
  assert.equal(f.sessions[0].events[0][0],'session/cancel');
  f.sessions[0].message(canary);
  assert.equal(f.rows.length,1);
});

test('cancellation during session close never publishes the already generated response',async()=>{
  const ctrl=new AbortController();
  const f=fixture({atClose(s){s.message(canary);ctrl.abort();}});
  await fails(f.run(ctrl),'cancelled');f.cleaned(1);
  assert.deepEqual(f.rows,[checked]);
});

test('deadline propagated to the blocked RPC, no repeated dispatch and no invented token usage',async()=>{
  const f=fixture({timeoutMs:240,reply({signal}) {
    return new Promise((_, reject)=>signal.addEventListener('abort',()=>reject(fault('hidden')),{once:true}));
  }});
  await fails(f.run(),'timeout');f.cleaned(1);assert.deepEqual(f.rows,[null]);
  assert.equal(f.sessions[0].events[0][0],'session/cancel');
});

test('overlong, missing, malformed, unavailable or interrupted outputs never escape',async()=>{
  for(const parts of [[' '],['UNAVAILABLE'],['a'.repeat(2048),'x'],['\u0000'+canary],[null],['cut']]){
    const f=fixture({reply({message,update}){
      for(const p of parts)if(p===null)update('agent_message_chunk',{type:'image',data:canary});else message(p);
      return parts[0]==='cut'?{...ok,stopReason:'cancelled'}:ok;
    }});
    await fails(f.run(),'invalid_reply');f.cleaned(1);
    assert.deepEqual(f.rows,[checked]);
  }
});

test('never leak upstream errors, never retry, malformed or absent usage remains unknown',async()=>{
  for(const [code,expected] of [['ACP_RATE_LIMITED','paused'],['ECONNRESET','upstream']]){
    const f=fixture({reply(){throw fault(code);}});
    await fails(f.run(),expected);f.cleaned(1);assert.deepEqual(f.rows,[null]);
  }
  const ledger=fixture({badAccounting:true});
  await fails(ledger.run(),'accounting');ledger.cleaned(1);
  for(const row of [undefined,{inputTokens:-1},{outputTokens:1.5},{inputTokens:10_000_001}]){
    const f=fixture({reply({message}){message(line);return {...ok,usage:row};}});
    assert.equal(await f.run(),line);f.cleaned(1);assert.deepEqual(f.rows,[null]);
  }
});

test('pending usage acknowledgment retains the flight slot and prevents a second dispatch',async()=>{
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  const f=fixture({account(){entered.resolve();return release.promise;}});
  const first=f.run();
  await entered.promise;
  const second=f.run();
  release.resolve();
  await fails(second,'busy');
  assert.equal(await first,line);f.cleaned(1);
});
test('late permission attempt while closing invalidates an otherwise publishable answer',async()=>{
  const f=fixture({async atClose(s){await s.server({method:'session/request_permission'});}});
  await fails(f.run(),'tool_denied');f.cleaned(1);
});


// Exercise the actual stdio write with more data than the OS pipe can hold.
// A child closes after the first chunk. Without a stream error listener Node
// treats the delayed EPIPE as an uncaught exception, taking down the worker.
test('a broken pipe during the upload cancels only the current video', {skip: process.platform !== 'linux'}, async () => {
  const {AcpStdioConnection} = await import('../src/maibot/acp-client.js');
  const rows=[];
  const bytes=Buffer.alloc(5*1024*1024,42);
  bytes.write('ftyp',4);
  let pipe, proc, cwd;
  class BrokenPipe extends AcpStdioConnection {
    start(_command,_args,dir) {
      cwd=dir;
      super.start(process.execPath,['-e',"process.stdin.once('data',()=>process.exit(0))"],dir);
      proc=this.proc;
      pipe=proc.stdin;
    }
    request(method,...args) {
      if (method==='initialize') return Promise.resolve(initOK);
      if (method==='session/new') return Promise.resolve({sessionId:'fake',configOptions:[
        {id:'model',currentValue:model},{id:'thought_level',currentValue:'low'}
      ]});
      return super.request(method,...args);
    }
  }
  const read=createAcpVideo({command,connection:()=>new BrokenPipe(),timeoutMs:8000,
    recordUsage:u=>rows.push(u)});
  await fails(read({buffer:bytes,signal:new AbortController().signal}),'upstream');
  assert.ok(['EPIPE','ECONNRESET'].includes(pipe.errored?.code));
  assert.ok(proc.exitCode!==null || proc.signalCode!==null);
  assert.equal(existsSync(cwd),false);
  assert.deepEqual(rows,[null]);
  const again=fixture();
  assert.equal(await again.run(),line);
  again.cleaned(1);
});
