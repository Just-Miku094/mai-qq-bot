import test from 'node:test';
import assert from 'node:assert/strict';
import { createWatcher } from '../src/video/watch.js';
import { fetchClip } from '../src/video/capture.js';
import { createAcpVideo } from '../src/video/acp-video.js';
import { videoStats } from '../src/video/metrics.js';
import { withMediaSources, cancelMessageReads } from '../src/core/media-reads.js';
import { closeMediaIntake, openMediaIntake } from '../src/core/media-lifecycle.js';

const sentinel = 'BV1Ab1234cDe';
const group = 'group:1987';
const entry = {id:4321,mid:'8888'};
const total = values => Object.values(values).reduce((s,n) => s+n,0);
function snap() {
  const data = videoStats();
  assert.equal(data.entered, data.active + data.ended);
  assert.equal(data.ended, total(data.outcomes));
  const { recalled, sourceInvalid, cancelled, draining, deadline } = data.outcomes;
  assert.equal(total(data.interruptions), recalled + sourceInvalid + cancelled + draining + deadline);
  for (const [phase, histogram] of Object.entries(data.latency)) {
    const expected = phase === 'total' ? data.ended : total(data[phase === 'ticket' ? 'tickets' : phase]);
    assert.equal(histogram.count, expected);
    assert.equal(total(histogram.buckets), expected);
  }
  assert.doesNotMatch(JSON.stringify(data),/BV1Ab|group:|8888|1987|SECRET|\/agy/);
  return data;
}
const failure = code => Object.assign(new Error('SECRET '+sentinel),{code});
const args = (extras={}) => ({agent:{},entry,input:sentinel,chatKey:group,command:'/fixture/agy',
  signal:new AbortController().signal,check(){},...extras});
const bytes = () => {
  const buffer = Buffer.alloc(48,32);
  buffer.write('ftyp',4);
  return buffer;
};
const watcher = (extras={}) => createWatcher({
  allowed:()=>true,book:()=>'ok',download:async()=>({buffer:bytes()}),
  observer:()=>async()=>sentinel,...extras
});
async function single(expected,job) {
  const before=snap();
  const result=await job();
  const after=snap();
  assert.equal(after.ended,before.ended+1);
  assert.equal(after.outcomes[expected],before.outcomes[expected]+1,expected);
  return result;
}

test('one observer, concurrent busy, no charge for busy, no aliasing, no double settlement', async()=>{
  const barrier=Promise.withResolvers();
  const buffer=bytes();
  let books=0;
  const watch=watcher({book(){books++;return 'ok';}, download:async()=>{await barrier.promise;return {buffer};},
    observer:({recordUsage})=>async()=>{recordUsage(null);return sentinel;}});
  const before=snap();
  const pending=watch(args());
  assert.equal(snap().active,before.active+1);
  assert.equal(snap().tickets.ok,before.tickets.ok+1);
  assert.equal(snap().latency.download.count,before.latency.download.count);
  assert.deepEqual(await single('busy',()=>watch(args())),{reason:'busy'});
  barrier.resolve();
  const result=await single('ok',()=>pending);
  assert.deepEqual(result,{observation:sentinel,audio:false,unknown:true});
  assert.equal(books,1);
  assert.equal(snap().usageUnknown,before.usageUnknown+1);
  assert.ok(buffer.every(n=>n===0));
  const copy=snap();
  copy.outcomes.ok=200000;
  copy.latency.total.buckets.fill(200000);
  assert.equal(snap().outcomes.ok,before.outcomes.ok+1);
});

test('terminal outcomes preserve distinctions even when outward responses coincide',async()=>{
  for (const reason of ['duplicate','cooldown','budget','unavailable']) {
    const result=await single(reason==='unavailable'?'ticketUnavailable':reason,
      ()=>watcher({book:()=>reason})(args()));
    assert.deepEqual(result,{reason});
  }
  for (const [reason,kind] of [['too_large','tooLarge'],['too_long','tooLong'],['unavailable','downloadFailed'],
    ['timeout','downloadFailed'],['SECRET','downloadFailed']]) {
    const result=await single(kind,()=>watcher({download:async()=>({reason})})(args()));
    assert.deepEqual(result,{reason});
  }
  const codes={
    unsupported:'unsupported',paused:'upstream',upstream:'upstream',workspace:'recognitionFailed',
    timeout:'recognitionTimeout',accounting:'accounting',SECRET:'recognitionFailed'
  };
  for (const [code,kind] of Object.entries(codes)) {
    const result=await single(kind,()=>watcher({observer:()=>async()=>{throw failure(code);}})(args()));
    assert.deepEqual(result,{reason:'unavailable',unknown:false});
  }
  await single('denied',()=>watcher({allowed:()=>false})(args()));
  let allowed=true;
  const before=snap();
  await single('policyChanged',()=>watcher({allowed:()=>allowed,
    download:async()=>{allowed=false;return {buffer:bytes()};}})(args()));
  assert.equal(snap().download.ok,before.download.ok+1);
  assert.equal(snap().latency.recognition.count,before.latency.recognition.count);
  await single('ticketUnavailable',()=>watcher({book:()=>{throw failure('ok');}})(args()));
  let coerced=false;
  const malformed={ [Symbol.toPrimitive](){coerced=true;throw failure('SECRET');} };
  const raw=await single('ticketUnavailable',()=>watcher({book:()=>malformed})(args()));
  assert.equal(raw.reason,malformed);
  assert.equal(coerced,false);
});

test('only authenticated media recall errors count as recalls, never a generic delivery cancellation',async()=>{
  const changed=failure('DELIVERY_CANCELLED');
  for (const [stage,where] of [['entry',{check:()=>{throw changed;}}],
    ['entry',{signal:AbortSignal.abort(changed)}]]) {
    const before=snap();
    await single('sourceInvalid',()=>assert.rejects(watcher()(args(where)),e=>e===changed));
    assert.equal(snap().interruptions[stage],before.interruptions[stage]+1);
  }
  await single('cancelled',()=>assert.rejects(watcher()(args({signal:AbortSignal.abort()})),{name:'AbortError'}));
  for (const phase of ['ticket','download','recognition']) {
    const before=snap();
    const store={};
    const buffer=bytes();
    const stop=stage=>{ if(stage===phase) cancelMessageReads(store,group,entry.mid); };
    const watch=watcher({book(){stop('ticket');return 'ok';},
      download:async({signal})=>{signal.throwIfAborted();stop('download');return {buffer};},
      observer:()=>async()=>{stop('recognition');return sentinel;}});
    await single('recalled',()=>assert.rejects(withMediaSources({store,chatKey:group},[entry],
      signal=>watch(args({signal}))),{code:'DELIVERY_CANCELLED'}));
    const after=snap();
    assert.equal(after.tickets.ok,before.tickets.ok+1);
    assert.equal(after.interruptions[phase],before.interruptions[phase]+1);
    if (phase!=='ticket') assert.ok(buffer.every(n=>n===0));
  }
});

test('shutdown at admission or during active observation keeps original fallback and wipe',async()=>{
  try {
    const buffer=bytes();
    await single('draining',()=>watcher({download:async()=>({buffer}),
      observer:()=>async()=>{closeMediaIntake().cancel();return sentinel;}})(args()));
    assert.ok(buffer.every(n=>n===0));
    await single('draining',()=>watcher()(args()));
  } finally { openMediaIntake(); }
});

test('a local timeout wins over a later abort, an ordinary thrown timeout never manufactures one', async t=>{
  const timers=new Map();
  t.mock.method(AbortSignal,'timeout',ms=>{
    const controller=new AbortController();
    timers.set(ms,controller);
    return controller.signal;
  });
  for (const [first,expected] of [[3500,'downloadTimeout'],[22000,'downloadTimeout'],[60000,'deadline'],
    [0,'downloadFailed']]) {
    const watch=watcher({download:options=>fetchClip({...options,fetchBinary:async()=>{
      if (first) {
        timers.get(first).abort();
        for (const timer of timers.values()) timer.abort();
      }
      throw failure('timeout');
    }})});
    const result=await single(expected,()=>watch(args()));
    assert.equal(result.reason,'unavailable');
  }
});

test('a real ACP adapter with no process, failed charge, and an unknown usage return',async()=>{
  for (const withUsage of [true,false]) {
    const buffer=bytes();
    let notify,charged=0;
    const connection=()=>({
      setHandlers(handler){notify=handler;},start(){},close:async()=>{},
      async request(method) {
        if (method==='initialize') return {protocolVersion:1,agentCapabilities:{promptCapabilities:{embeddedContext:true}}};
        if (method==='session/new') return {sessionId:'SECRET',configOptions:[
          {id:'model',currentValue:'gemini-4-neon'},{id:'effort',currentValue:'low'}]};
        if (method==='session/prompt') {
          notify({method:'session/update',params:{sessionId:'SECRET',
            update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:sentinel}}}});
          const usage=withUsage?{inputTokens:7,outputTokens:2,cachedReadTokens:1,totalTokens:9}:null;
          return {stopReason:'end_turn',usage};
        }
        assert.equal(method,'session/close');
      }
    });
    const before=snap();
    const watch=watcher({download:async()=>({buffer}),
      observer:options=>createAcpVideo({...options,connection})});
    const agent={sessions:{recordExternalUsage(){charged++;throw failure('SECRET');}}};
    await single(withUsage?'accounting':'ok',()=>watch(args({agent})));
    assert.equal(charged,Number(withUsage));
    assert.equal(snap().usageUnknown,before.usageUnknown+Number(!withUsage));
    assert.ok(buffer.every(n=>n===0));
  }
});

test('a broken timer or snapshot does not hold the gate or keep a buffer alive',async t=>{
  const watch=watcher({observer:()=>async({buffer})=>{
    t.mock.method(globalThis,'structuredClone',()=>{throw failure('SECRET');});
    assert.throws(videoStats);
    t.mock.restoreAll();
    assert.ok(buffer.some(n=>n!==0));
    return sentinel;
  }});
  for (let i=0;i<2;i++) {
    const before=snap();
    t.mock.method(performance,'now',()=>{throw failure('SECRET');});
    assert.equal((await watch(args())).observation,sentinel);
    assert.equal(snap().outcomes.ok,before.outcomes.ok+1);
  }
});
