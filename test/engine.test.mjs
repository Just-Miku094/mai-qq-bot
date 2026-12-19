import test from 'node:test';
import assert from 'node:assert/strict';
import { open, setProperty, size } from '../src/storage.mjs';
import { createEngine, recover } from '../src/engine.mjs';
import { policy, decide } from '../src/policy.mjs';
import { availableVoice, reserveVoice, settleVoice, suspended, acknowledge, stopService, chooseVoice } from '../src/limits.mjs';
import { findNotes, checkSearch } from '../src/search.mjs';
import { HOUR,digest } from '../src/foundation.mjs';
import { normalizeEvent } from '../src/ports/onebot.mjs';

const start=Date.UTC(2026,5,15,3);
const config={owner:'101',groupAllow:['11','12','13'],privateAllow:['103'],blocked:['105'],speech:true,collect:true};
const draft={text:'海风吹到你那边了吗？',japanese:'海の風が届いたかな？',sticker:''};
const later=()=>new Promise(r=>setImmediate(r));
function deferred(){
  let resolve;
  const promise=new Promise(r=>{resolve=r;});
  return {promise,resolve};
}
function demo(t,extra={},options={}) {
  const db=open(':memory:',{create:true});
  t.after(()=>db.close());
  let now=start;
  const clock=()=>now;
  setProperty(db,'policy',policy(config));
  setProperty(db,'persona',{role:'示例角色',rules:'简短'});
  const generated=[],received=[],spoken=[];
  const ports={
    generate:async q=>{generated.push(q);return {...draft};},
    send:async q=>{received.push(q);return {id:String(500+received.length)};},
    speak:async q=>{spoken.push(q);return Buffer.from('ID3_______');},
    ...extra
  };
  const engine=createEngine({db,ports,clock,selfId:'102',random:()=>0.99,...options});
  const event=(n,extra={})=>({room:'group:11',sender:'101',key:'e'+n,at:now,upstream:String(n),kind:'message',mine:false,
    body:'今天天气怎么样？',media:[],mention:true,replyTo:null,...extra});
  const accept=(n,extra)=>engine.accept(event(n,extra));
  const recall=(n,room='group:11')=>accept(n,{room,key:'revoke'+n,kind:'recall',hidden:true});
  return {db,engine,ports,accept,event,recall,generated,received,spoken,clock,tick:(dt=1000)=>{now+=dt;}};
}

test('diagnostics separate an empty draft from a blocked one without recording any draft or changing delivery',async t=>{
  const cases=[
    [{text:'',sticker:'',japanese:''},'empty-draft'],
    [{text:'   '},'empty-draft'],
    [{text:'',japanese:'いっしょに遊ぼう'},'missing-translation'],
    [{text:'',sticker:'unlisted'},'sticker-unavailable'],
    [{text:'きょうは何をする？'},'text-filtered'],
    [null,'invalid-draft']
  ];
  let n=0;
  const w=demo(t,{generate:async()=>cases[n][0]});
  for(;n<cases.length;n++){
    w.tick();
    assert.deepEqual(await w.accept(n+1),{state:'ignored',reason:'silence',kind:null});
    const row=w.db.prepare('SELECT reason,chosen,output FROM ledger WHERE event=?').get('e'+(n+1));
    assert.deepEqual({...row},{reason:cases[n][1],chosen:null,output:null});
  }
  assert.equal(w.received.length+w.spoken.length,0);
  assert.equal(size(w.db,'SELECT count(*) FROM entries WHERE mine=1'),0);
  assert.equal(size(w.db,'SELECT count(*) FROM voice_calls'),0);
  assert.equal(size(w.db,"SELECT count(*) FROM service_notes WHERE value LIKE '%いっしょ%'"),0);
});

test('an ordinary repost without pixels recalls a prior explanation, with no fabricated observation or voice charge',async t=>{
  const calls=[];
  const w=demo(t,{generate:async request=>{
    calls.push(request);
    const text=['这上面的RV是哪家的标识？','我看到这张图里有两盏灯。','你想先改车灯还是车轮？'][calls.length-1];
    return {text,japanese:calls.length===3?'':'このマークは何かな？',observation:{topic:'模型',labels:['RV'],detail:'车身'}};
  }});
  const file='CA'.repeat(16)+'.png';
  const picture=mention=>normalizeEvent({post_type:'message',self_id:102,message_type:'group',group_id:11,
    time:Math.floor(w.clock()/1000),user_id:101,message_id:mention||1,
    message:[...(mention?[{type:'at',data:{qq:'102'}}]:[]),
      {type:'text',data:{text:mention?'这张呢？语音说说':'车身'}},
      {type:'image',data:{file,sub_type:0,summary:'[图片]',url:'https://example.invalid/do-not-follow'}}]},
    {selfId:'102',now:w.clock()});
  assert.equal((await w.engine.accept(picture())).reason,'listen');
  w.tick();
  assert.equal((await w.accept(2,{body:'RV是我自己的工作室标识',replyTo:'1',mention:false})).reason,'listen');
  w.tick(25*HOUR);
  for(let i=0;i<202;i++){
    w.tick();await w.accept(10+i,{body:'另外聊聊',mention:false});
  }
  for(const i of [301,302,303]){
    w.tick(26*HOUR);
    const result=await w.engine.accept(picture(i));
    if(i<303)assert.equal(result.reason,'silence');
    else assert.equal(result.state,'sent');
  }
  assert.equal(calls.length,3);
  assert.equal(size(w.db,"SELECT count(*) FROM ledger WHERE reason='repeated-detail'"),1);
  assert.equal(size(w.db,"SELECT count(*) FROM ledger WHERE reason='unseen-photo'"),1);
  for(const request of calls){
    const input=JSON.parse(request.input);
    assert.equal(input.images.earlier[0].authorExplained.label,'RV');
    assert.equal(input.images.attached,false);
    assert.deepEqual(request.images,[]);
    assert.ok(!request.input.includes(file)&&!request.input.includes(digest(file)));
    assert.doesNotMatch(request.input,/do-not-follow|example\.invalid/);
  }
  assert.deepEqual(w.received,[{room:'group:11',text:'你想先改车灯还是车轮？'}]);
  assert.equal(w.spoken.length,0);
  for(const table of ['visuals','voice_calls','clip_store','sightings'])assert.equal(size(w.db,'SELECT count(*) FROM '+table),0);
});

test('an author correction after resending invalidates an in-flight answer before speech or dispatch',async t=>{
  const pending=deferred();
  const w=demo(t,{generate:async()=>pending.promise});
  const media=[{kind:'image',key:digest('frame'),still:true}];
  await w.accept(1,{body:'模型',media,mention:false});
  w.tick();
  await w.accept(2,{body:'UV是我自己画的厂牌标识',replyTo:'1',mention:false});
  w.tick(20*HOUR);
  const run=w.accept(3,{body:'语音说说这个呢',media});
  await later();
  assert.equal(size(w.db,"SELECT count(*) FROM ledger WHERE state='planning'"),1);
  w.tick();
  const update=w.accept(4,{body:'之前看错了，不是UV，是VK',replyTo:'1',mention:false});
  pending.resolve(draft);
  assert.equal((await run).reason,'withdrawn');
  await update;
  assert.equal(w.received.length+w.spoken.length,0);
  assert.equal(size(w.db,'SELECT count(*) FROM voice_calls'),0);
});

test('quoted photo without media access remembers the author and suppresses a repeated question before voice',async t=>{
  const captured=[];
  const w=demo(t,{generate:async request=>{
    captured.push(request);
    return captured.length===1?{text:'R·V 是哪家的标志？',japanese:'どこのマーク？'}:
      {text:'你这回想给车灯换什么颜色？'};
  }});
  const photo={kind:'image',key:'opaque-key-local'};
  assert.equal((await w.accept(1,{body:'这是侧面',mention:false,media:[photo]})).reason,'listen');
  w.tick();
  assert.equal((await w.accept(2,{body:'RV是我工作室的标识',replyTo:'1',mention:false})).reason,'listen');
  w.tick(25*HOUR);
  const first=await w.accept(3,{body:'这个呢？发语音说吧',replyTo:'1'});
  assert.equal(first.reason,'silence');
  assert.equal(captured.length,1);
  const data=JSON.parse(captured[0].input);
  assert.equal(data.images.earlier[0].authorExplained.label,'RV');
  assert.equal(data.images.attached,false);
  assert.deepEqual(captured[0].images,[]);
  assert.doesNotMatch(captured[0].input,/opaque-key-local/);
  assert.equal(w.received.length+w.spoken.length,0);
  assert.equal(size(w.db,'SELECT count(*) FROM voice_calls'),0);
  w.tick();
  assert.equal((await w.accept(4,{body:'这里怎么配色呢？',replyTo:'1'})).state,'sent');
  assert.deepEqual(w.received,[{room:'group:11',text:'你这回想给车灯换什么颜色？'}]);
  assert.equal(size(w.db,'SELECT count(*) FROM visuals'),0);
});

test('withdrawing a quoted explanation during generation cancels the answer and makes no voice reservation',async t=>{
  const hold=deferred();
  const w=demo(t,{generate:async()=>hold.promise});
  await w.accept(1,{body:'来看这个',media:[{kind:'image',key:'local'}],mention:false});
  w.tick();
  await w.accept(2,{body:'RV代表海风工作室',mention:false});
  w.tick(26*HOUR);
  const pending=w.accept(3,{body:'发语音说说这个呢',replyTo:'1'});
  await later();
  assert.equal(size(w.db,"SELECT count(*) FROM ledger WHERE state='planning'"),1);
  await w.recall(2);
  hold.resolve(draft);
  assert.equal((await pending).reason,'withdrawn');
  assert.equal(w.received.length+w.spoken.length,0);
  assert.equal(size(w.db,'SELECT count(*) FROM voice_calls'),0);
});

test('a new alias learned during planning invalidates a draft before speaking or sending',async t=>{
  const hold=deferred();
  const w=demo(t,{generate:()=>hold.promise});
  const pending=w.accept(1,{body:'发语音说早安'});
  await later();
  w.db.prepare('INSERT INTO names VALUES(?,?,?,?)').run('group:11','101','风铃草',start);
  hold.resolve({text:'风铃草，早上好。',japanese:'風鈴、おはよう。'});
  assert.equal((await pending).reason,'withdrawn');
  assert.equal(w.received.length,0);
  assert.equal(w.spoken.length,0);
});

test('an extra local address is masked in model text and derived memory without modifying the original',async t=>{
  const ownerAliases=['风铃草'];
  const w=demo(t,{}, {ownerAliases});
  ownerAliases.splice(0);
  const body='记住我的代号是风铃草';
  assert.equal((await w.accept(1,{body})).state,'sent');
  assert.doesNotMatch(JSON.stringify(w.generated),/风铃草/);
  assert.match(w.generated[0].input,/某人/);
  assert.equal(w.db.prepare('SELECT body FROM notes').get().body,'某人');
  assert.equal(w.db.prepare('SELECT body FROM entries WHERE mine=0').get().body,body);
  assert.doesNotMatch(JSON.stringify(w.engine.status()),/风铃草|ownerAliases/);
});

test('addressed chat is admitted before generating, saved once and linked to one output',async t=>{
  const w=demo(t);
  const first=w.accept(1);
  assert.equal(size(w.db,'SELECT count(*) FROM entries'),1);
  assert.equal(size(w.db,"SELECT count(*) FROM ledger WHERE state='planning'"),1);
  assert.equal((await w.accept(1)).reason,'duplicate');
  assert.equal((await w.accept(1,{key:'different'})).reason,'duplicate');
  assert.deepEqual(await first,{state:'sent',reason:'addressed',kind:'text'});
  assert.deepEqual(w.received,[{room:'group:11',text:draft.text}]);
  assert.equal(w.generated.length,1);
  const row=w.db.prepare('SELECT * FROM entries WHERE mine=1').get();
  assert.equal(row.reply_to,'1');
  assert.equal(row.upstream,'501');
  assert.equal((await w.accept(501,{sender:'102'})).reason,'self');
  assert.equal(size(w.db,'SELECT count(*) FROM entries'),2);
  w.tick();
  const repeat=await w.accept(2,{mention:false});
  assert.equal(repeat.reason,'silence');
  assert.equal(size(w.db,"SELECT count(*) FROM ledger WHERE reason='repeated-reply'"),1);
  assert.equal(w.generated.length,2);
  assert.equal(w.received.length,1);
  assert.equal(size(w.db,"SELECT count(*) FROM decisions WHERE reason='follow-up'"),1);
});
test('reject events outside consent or known time ranges, including a late original after recall',async t=>{
  const w=demo(t);
  for(const [room,sender] of [['private:101','104'],['group:12','105'],['group:99','101'],['private:99','99']])
    assert.equal((await w.accept(9,{room,sender})).reason,'access');
  assert.equal((await w.accept(10,{kind:'unknown'})).reason,'invalid');
  await w.recall(11);
  assert.equal((await w.accept(11)).reason,'excluded');
  w.db.prepare('INSERT INTO exclusions VALUES(?,?)').run(start-10,start);
  assert.equal((await w.accept(12)).reason,'excluded');
  assert.equal(size(w.db,'SELECT count(*) FROM rooms'),0);
  assert.equal(size(w.db,'SELECT count(*) FROM ledger'),0);
  w.tick();
  assert.equal((await w.accept(14,{room:'private:101',mention:false})).reason,'private');
  assert.equal(w.generated.length,1);
  assert.equal(w.received.length,1);
});
test('only a present, eligible listener can use the ordinary 32 percent path',()=>{
  const p=policy(config),e={key:'a',room:'group:11',kind:'message',sender:'101',at:start};
  assert.equal(decide(p,e,{random:0.31999}).reason,'sample');
  assert.equal(decide(p,e,{random:0.32}).reason,'listen');
  assert.equal(decide(p,e,{random:0,quiet:true}).reason,'quiet');
  assert.equal(decide(p,e,{random:1,previous:{at:start-120001,room:e.room,person:e.sender}}).reply,false);
  assert.equal(decide(p,e,{random:1,previous:{at:start-300,room:'group:12',person:e.sender}}).reply,false);
  assert.equal(decide(p,{...e,repliesToMe:true},{random:1}).reply,true);
  assert.equal(decide(p,{...e,mention:true,sender:'105'}).reply,false);
});
test('one room stays in order, backpressure is bounded and another room can progress',async t=>{
  const gate=deferred(),reached=deferred();
  let runs=0;
  const w=demo(t,{generate:async ()=>{
    const n=++runs;
    if(n===1){reached.resolve();await gate.promise;}
    return {text:['','海浪刚到岸。','今天去远足。','小灯还亮着。'][n]};
  }},{capacity:2,maxQueue:1});
  const a=w.accept(1);
  await reached.promise;
  const b=w.accept(2,{room:'group:12'});
  const c=w.accept(3);
  assert.equal((await w.accept(4)).reason,'backlog');
  assert.equal((await b).state,'sent');
  assert.equal(runs,2);
  assert.equal(w.engine.status().waiting,1);
  gate.resolve();await Promise.all([a,c]);await later();
  assert.deepEqual(w.received.map(x=>x.room),['group:12','group:11','group:11']);
  assert.deepEqual(w.engine.status(),{active:0,waiting:0,closing:false});
  assert.equal(size(w.db,'SELECT count(*) FROM ledger'),4);
});
test('adjacent short messages from the same author yield one decision and one model input',async t=>{
  const w=demo(t,{}, {mergeMs:50});
  const a=w.accept(1,{body:'你看'});
  const b=w.accept(2,{body:'这边的海',mention:false});
  const c=w.accept(3,{body:'怎么样？',mention:false});
  assert.deepEqual((await Promise.all([a,b,c])).map(r=>r.state),['joined','joined','sent']);
  assert.equal(w.generated.length,1);
  assert.equal(w.received.length,1);
  const input=JSON.parse(w.generated[0].input);
  assert.equal(input.current.text,'你看\n这边的海\n怎么样?');
  assert.deepEqual(input.previous,[]);
  assert.equal(input.current.toMe,true);
  assert.equal(size(w.db,'SELECT count(*) FROM decisions'),1);
  assert.equal(size(w.db,"SELECT count(*) FROM entries WHERE mine=0"),3);
  assert.equal((await w.accept(1)).reason,'duplicate');
});
test('a new author or an explicit request stays separate from the previous burst',async t=>{
  const w=demo(t,{}, {mergeMs:25});
  await Promise.all([w.accept(1,{body:'海边'}),w.accept(2,{sender:'104',body:'很好看'}),
    w.accept(3,{sender:'104',body:'我更喜欢听语音',mention:false})]);
  const texts=w.generated.map(q=>JSON.parse(q.input).current.text);
  assert.deepEqual(texts,['海边','很好看','我更喜欢听语音']);
  assert.equal(size(w.db,"SELECT count(*) FROM ledger WHERE state='joined'"),0);
});
test('recalling any part of a merged message invalidates an outstanding response',async t=>{
  const started=deferred(),gate=deferred();
  const w=demo(t,{generate:()=>{started.resolve();return gate.promise;}},{mergeMs:30});
  const a=w.accept(1,{body:'听说'});
  const b=w.accept(2,{body:'马上下雨了',mention:false});
  await started.promise;await w.recall(1);gate.resolve(draft);
  assert.deepEqual((await Promise.all([a,b])).map(r=>r.state),['joined','stopped']);
  assert.equal(w.received.length,0);
});
test('closing the engine resolves any item still waiting for an adjacent message',async t=>{
  const w=demo(t,{}, {mergeMs:2000});
  const a=w.accept(1);
  w.engine.close();
  assert.equal((await a).state,'stopped');
  assert.equal(w.generated.length,0);
  assert.equal(w.engine.status().waiting,0);
});
test('recall or operator shutdown during generation cancels any send and clears the body',async t=>{
  for(const action of ['recall','close']){
    const gate=deferred();
    const w=demo(t,{generate:()=>gate.promise});
    const work=w.accept(1,{body:'记住我的颜色是蓝色'});
    if(action==='recall')await w.recall(1);
    else w.engine.close();
    gate.resolve(draft);
    assert.equal((await work).state,'stopped');
    assert.equal(w.received.length,0);
    assert.equal(size(w.db,'SELECT count(*) FROM notes'),0);
    if(action==='recall')assert.equal(size(w.db,"SELECT count(*) FROM entries WHERE hidden=1 AND body='' AND media='[]'"),1);
    else assert.equal((await w.accept(2)).reason,'closed');
  }
});
test('late recall purges a saved correction and limits lookup to its origin',async t=>{
  const w=demo(t);
  assert.equal((await w.accept(1,{body:'记住我的饮料是蜜桃茶'})).state,'sent');
  const find=()=>findNotes(w.db,{room:'group:11',person:'101',query:'蜜桃'});
  assert.equal(find().length,1);
  await w.recall(1,'group:12');
  assert.equal(find().length,1);
  await w.recall(1);
  assert.equal(find().length,0);
  assert.equal(checkSearch(w.db),0);
  assert.equal(size(w.db,"SELECT count(*) FROM notes WHERE body<>''"),0);
  assert.equal((await w.accept(1)).reason,'excluded');
});
test('forgetting is local during a long model hold and a discarded version stays out of direct quotes',async t=>{
  const w=demo(t);
  await w.accept(1,{body:'记住我的饮料是山茶花茶'});
  assert.equal(size(w.db,'SELECT count(*) FROM note_search'),1);
  stopService(w.db,'gemini',{code:'verification'},start);
  w.tick();
  assert.equal((await w.accept(2,{body:'忘掉我的饮料',mention:false})).reason,'paused');
  assert.equal(size(w.db,'SELECT count(*) FROM note_search'),0);
  assert.equal(size(w.db,"SELECT count(*) FROM notes WHERE state='active' OR body<>''"),0);
  assert.equal(w.generated.length,1);
  acknowledge(w.db,{service:'gemini',started:start,confirmed:true});
  w.tick();
  await w.accept(3,{replyTo:'1',body:'之前说的是什么？'});
  assert.doesNotMatch(w.generated.at(-1).input,/山茶花茶/);
});
test('revoking consent during generation prevents sending and new admission',async t=>{
  const gate=deferred();
  const w=demo(t,{generate:()=>gate.promise});
  const task=w.accept(1);
  setProperty(w.db,'policy',policy({...config,groupDeny:['11']}));
  gate.resolve(draft);
  assert.equal((await task).state,'stopped');
  assert.equal((await w.accept(2)).reason,'access');
  assert.equal(w.received.length,0);
  assert.equal(size(w.db,'SELECT count(*) FROM entries'),1);
});
test('a verified archived gloss answers with just text, without generation, speech synthesis or quota use',async t=>{
  const w=demo(t);
  w.db.exec("INSERT INTO rooms VALUES ('group:11','group')");
  const media=JSON.stringify([{kind:'audio',japanese:'もうすぐ着くよ。',chinese:'马上就到了。'}]);
  w.db.prepare("INSERT INTO entries VALUES('group:11',1,'40',?,'self',1,'message','不可信旁白',?,NULL,0,1)").run(start-30000,media);
  assert.equal((await w.accept(41,{body:'什么意思呀',mention:false,replyTo:'40'})).kind,'text');
  assert.deepEqual(w.received,[{room:'group:11',text:'马上就到了。'}]);
  assert.equal(w.generated.length,0);
  assert.equal(w.spoken.length,0);
  assert.equal(size(w.db,'SELECT count(*) FROM voice_calls'),0);
});

test('a Japanese-only archive supplies the exact spoken line for translation and never triggers Fish',async t=>{
  const w=demo(t);
  w.db.exec("INSERT INTO rooms VALUES ('group:11','group')");
  const media=JSON.stringify([{kind:'audio',japanese:'もうすぐ着くよ。'}]);
  w.db.prepare("INSERT INTO entries VALUES('group:11',1,'40',?,'self',1,'message','没有核实的翻译',?,NULL,0,1)").run(start-30000,media);
  assert.equal((await w.accept(41,{body:'翻译一下',replyTo:'40'})).kind,'text');
  assert.equal(w.generated.length,1);
  assert.deepEqual(JSON.parse(w.generated[0].input).voice,{japanese:'もうすぐ着くよ。',chinese:''});
  assert.doesNotMatch(w.generated[0].input,/没有核实的翻译/);
  assert.equal(w.spoken.length,0);
  assert.equal(size(w.db,'SELECT count(*) FROM voice_calls'),0);
});

test('one choice per response guides drafting without adding a request or bypassing speech limits',async t=>{
  const scenarios=[
    ['语音来一个',0.999,true],['发条语音，不用翻译',0.999,true],
    ['撒个娇嘛',0.379,true],['撒个娇嘛',0.38,false],
    ['晚上好呀',0.0849,true],['晚上好呀',0.085,false],
    ['我发不了语音',0,false],['不必发语音',0,false],['听不懂，翻译一下',0,false]
  ];
  for(const [body,chance,speak] of scenarios){
    let choices=0;
    const w=demo(t,{}, {random:(_e,key)=>{if(key==='voice'){choices++;return chance;}return 0.5;}});
    const result=await w.accept(1,{body});
    assert.equal(result.kind,speak?'audio':'text',body);
    assert.equal(choices,1);assert.equal(w.generated.length,1);
    assert.equal(JSON.parse(w.generated[0].input).expression.canSpeak,speak,body);
    assert.equal(w.spoken.length,Number(speak));assert.equal(w.received.length,1);
    assert.equal(size(w.db,'SELECT count(*) FROM voice_calls'),Number(speak));
    if(speak)assert.equal(w.spoken[0],draft.japanese);
  }
});
test('a quota consumed during drafting forces the checked Chinese fallback exactly once',async t=>{
  const pending=deferred(),w=demo(t,{generate:async()=>pending.promise});
  const run=w.accept(1,{body:'语音说说这个'});
  await later();
  assert.equal(reserveVoice(w.db,policy(config),'group:11',w.clock(),'other'),true);
  settleVoice(w.db,'other',false);
  pending.resolve(draft);
  assert.equal((await run).kind,'text');
  assert.deepEqual(w.spoken,[]);assert.equal(w.received.length,1);
  assert.equal(w.received[0].text,draft.text);assert.equal(size(w.db,'SELECT count(*) FROM voice_calls'),1);
});
test('explicit Japanese audio is one payload, a request for a translation receives its Chinese meaning',async t=>{
  const w=demo(t);
  assert.equal((await w.accept(1,{body:'发语音撒个娇'})).kind,'audio');
  assert.deepEqual(w.spoken,[draft.japanese]);
  assert.deepEqual(Object.keys(w.received[0]).sort(),['audio','room']);
  w.tick();
  assert.equal((await w.accept(2,{sender:'103',body:'听不懂，翻译一下',replyTo:'501'})).kind,'text');
  assert.equal(w.received[1].text,draft.text);
  assert.equal(w.generated.length,1);
  assert.equal(w.spoken.length,1);
  assert.equal(size(w.db,"SELECT count(*) FROM voice_calls WHERE status='synthesized'"),1);
});
test('a Fish failure consumes one attempt, sets a hold and falls back to just one text',async t=>{
  let tries=0;
  const w=demo(t,{speak:async ()=>{
    tries++;throw Object.assign(new Error('omit provider body'),{code:'limited',retryAt:start+700000});
  }});
  assert.equal((await w.accept(1,{body:'来个语音'})).kind,'text');
  assert.deepEqual(w.received,[{room:'group:11',text:draft.text}]);
  assert.equal(tries,1);
  assert.equal(size(w.db,"SELECT count(*) FROM voice_calls WHERE status='failed'"),1);
  assert.equal(suspended(w.db,'fish',start).untilMs,start+700000);
  w.tick(100000);
  assert.equal((await w.accept(2,{body:'想听你的声音',room:'group:12'})).kind,'text');
  assert.equal(tries,1);
});
test('recall during synthesis invalidates even a reply dependent on another withdrawn message',async t=>{
  const gate=deferred(),entered=deferred();
  const w=demo(t,{speak:()=>{entered.resolve();return gate.promise;}});
  assert.equal((await w.accept(1,{mention:false})).reason,'listen');
  w.tick();
  const task=w.accept(2,{replyTo:'1',body:'发语音'});
  await entered.promise;
  await w.recall(1);
  gate.resolve(Buffer.from('audio'));
  assert.equal((await task).state,'stopped');
  assert.equal(w.received.length,0);
});
test('provider verification holds are persistent, acknowledged explicitly and never replayed',async t=>{
  let tries=0;
  const w=demo(t,{generate:async()=>{tries++;throw Object.assign(new Error('private text'),{code:'verification'});}});
  assert.equal((await w.accept(1)).reason,'verification');
  w.tick(48*HOUR);
  assert.equal((await w.accept(2)).reason,'paused');
  assert.equal(suspended(w.db,'gemini',w.clock()).untilMs,0);
  assert.equal(acknowledge(w.db,{service:'gemini',started:start,confirmed:false}),false);
  assert.equal(acknowledge(w.db,{service:'gemini',started:start+1,confirmed:true}),false);
  assert.equal(acknowledge(w.db,{service:'gemini',started:start,confirmed:true}),true);
  assert.equal(tries,1);
  assert.equal((await w.accept(2)).reason,'duplicate');
  assert.equal(w.received.length,0);
  assert.doesNotMatch(JSON.stringify(w.db.prepare('SELECT * FROM ledger').all()),/private text/);
});
test('if send status is ambiguous, no second delivery or retry after recovery is possible',async t=>{
  let attempts=0;
  const w=demo(t,{send:async()=>{attempts++;throw Object.assign(new Error('lost'),{code:'ambiguous'});}});
  assert.equal((await w.accept(1)).state,'held');
  assert.equal((await w.accept(1)).reason,'duplicate');
  assert.equal((await w.accept(2)).reason,'paused');
  w.db.exec("UPDATE ledger SET state='dispatching' WHERE event='e1';UPDATE ledger SET state='planning' WHERE event='e2'");
  assert.deepEqual(recover(w.db,start+5000),{held:1,stopped:1});
  assert.deepEqual(recover(w.db,start+6000),{held:0,stopped:0});
  w.tick(2*HOUR);
  assert.equal((await w.accept(1)).reason,'duplicate');
  assert.equal(attempts,1);
});
test('voice budget respects rolling room, global, cooldown and explicit operator ceiling',t=>{
  const {db}=demo(t);
  const p=policy({...config,speechRoom:2,speechHour:3});
  const a='group:11',b='group:12',c='group:13';
  assert.equal(reserveVoice(db,p,a,start,'1'),true);
  assert.equal(reserveVoice(db,p,b,start+5001,'2'),false);
  settleVoice(db,'1',false);
  assert.equal(availableVoice(db,p,b,start+4999),'serial');
  assert.equal(availableVoice(db,p,a,start+89999),'cooldown');
  assert.equal(reserveVoice(db,p,a,start+90000,'2'),true);settleVoice(db,'2',true);
  assert.equal(availableVoice(db,p,a,start+180000),'hourly');
  assert.equal(reserveVoice(db,p,b,start+180000,'3'),true);settleVoice(db,'3',true);
  assert.equal(availableVoice(db,p,c,start+280000),'hourly');
  assert.equal(availableVoice(db,p,c,start+HOUR),null);
  assert.equal(availableVoice(db,{...p,speechHour:0},c,start+2*HOUR),'hourly');
  stopService(db,'fish',{code:'limited',retryAt:start+4*HOUR},start);
  assert.equal(availableVoice(db,p,c,start+3*HOUR),'paused');
  assert.equal(availableVoice(db,p,c,start+4*HOUR),null);
});
test('proactive voice is a minority, playful invitations differ from neutral text',t=>{
  const {db,event}=demo(t);
  const choose=(intent,chance)=>chooseVoice(db,event(1),{canSpeak:true,voiceIntent:intent},draft,{chance});
  assert.equal(choose('avoid',0),false);
  assert.equal(choose('translation',0),false);
  assert.equal(choose('request',0.999),true);
  assert.equal(choose('playful',0.30),true);
  assert.equal(choose('neutral',0.30),false);
  assert.equal(choose('neutral',0.08),true);
  db.exec("INSERT INTO rooms VALUES('group:11','group')");
  for(let i=1;i<=12;i++)db.prepare('INSERT INTO entries VALUES(?,?,?,?,?,1,?,?,?,NULL,0,0)')
    .run('group:11',i,'x'+i,start+i,'102','message','示例',i%4===1?'[{"kind":"audio"}]':'[]');
  assert.equal(choose('playful',0),false);
  assert.equal(choose('request',0.99),true);
});

test('a current caption cannot revive an attachment after edits, reconnects, pauses or time exclusion',async t=>{
  for(const why of ['edited','reconnect','pause','exclusion','retired','recall','forged','clock','age']){
    const w=demo(t,{images:()=>assert.fail('unexpected read')},{recoverPictures:true});
    let downloads=0;
    w.ports.images=async()=>{downloads++;return [];};
    const c=new AbortController();
    const event=(n,message)=>({...normalizeEvent({self_id:102,user_id:101,post_type:'message',group_id:11,message_type:'group',
      message_id:n,time:w.clock()/1000,message},{selfId:'102',now:w.clock()}),connection:c.signal});
    const pic=event(1,[{type:'image',data:{sub_type:0,summary:'[图片]',file:'a'.repeat(32)+'.jpg'}}]);
    const question=()=>event(2,[{type:'at',data:{qq:102}},{type:'reply',data:{id:1}},{type:'text',data:{text:'看看这张图？'}}]);
    assert.equal((await w.engine.accept(why==='forged'?{...JSON.parse(JSON.stringify(pic)),connection:c.signal}:pic)).reason,'listen');
    w.tick(1000);
    if(why==='edited')w.db.exec("UPDATE entries SET body='修改过的说明' WHERE seq=1");
    if(why==='pause')w.db.exec("INSERT INTO service_notes VALUES('desk:global','{\"paused\":false,\"epoch\":2}')");
    if(why==='reconnect')c.abort();
    if(why==='retired')w.db.exec('UPDATE entries SET legacy=1 WHERE seq=1');
    if(why==='exclusion')w.db.prepare('INSERT INTO exclusions VALUES(?,?)').run(start-1000,start);
    if(why==='recall')await w.recall(1);
    if(why==='age')w.tick(30000);
    if(why==='clock')w.tick(-2000);
    const q=question();
    if(c.signal.aborted)q.connection=new AbortController().signal;
    await w.engine.accept(q);
    assert.equal(downloads,0,why);
    w.engine.close();
  }
});
