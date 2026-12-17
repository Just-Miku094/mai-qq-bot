import test from 'node:test';
import assert from 'node:assert/strict';
import { open,setProperty,size } from '../src/storage.mjs';
import { bindAccount } from '../src/runtime.mjs';
import { createEngine } from '../src/engine.mjs';
import { policy } from '../src/policy.mjs';
import { normalizeEvent } from '../src/ports/onebot.mjs';
import { historyMonitor,inspectHistory } from '../src/history.mjs';
import { viewOf } from '../src/dialogue/guard.mjs';
import { recentFor } from '../src/dialogue/recall.mjs';
import { auditHistory } from '../tools/history-audit.mjs';

const start=Date.UTC(2026,0,15,0),selfId='102',room='group:11';
const config=policy({owner:'101',groupAllow:['11','12'],blocked:['105'],merge:true,collect:true,speech:true});
const line=text=>({type:'text',data:{text}});
const item=(n,changes={},text='正在做一个纸模型')=>({visible:true,event:{
  time:start/1000+2,self_id:102,message_type:'group',post_type:'message',sub_type:'normal',user_id:103,
  group_id:11,message_id:n,message:[line(text)],...changes
}});
const approve=({proof})=>({proof,confirmed:true});
const count=(db,table)=>size(db,'SELECT count(*) FROM '+table);
function setup(t,delay=10_000){
  const db=open(':memory:',{create:true});
  t.after(()=>db.close());
  let time=start;
  const clock=()=>time;
  const advance=ms=>{time+=ms;};
  setProperty(db,'policy',config);
  setProperty(db,'persona',{role:'示例角色'});
  bindAccount(db,{selfId,now:time});
  const history=historyMonitor(db,{selfId,clock});
  history.observe(true);
  advance(delay);
  history.observe(true);
  const batch=(...items)=>({room,from:start,until:start+delay,checkedAt:time,items});
  const review=history.review;
  const calls=[];
  const engine=createEngine({db,selfId,clock,mergeMs:0,ports:{
    generate:async()=>{calls.push('model');return {};},speak:async()=>calls.push('speech'),
    images:async()=>calls.push('media'),send:async()=>calls.push('send')
  }});
  return {db,history,clock,advance,review,batch,calls,engine};
}

test('checkpoints survive recreation, never include chat data and keep bounded independent gaps',t=>{
  const {db,clock,history,advance}=setup(t);
  const recovered=historyMonitor(db,{selfId,clock});
  const status=history.status();
  assert.deepEqual(status.gaps,[{from:start,until:start+10000,partial:false}]);
  status.gaps[0].from=0;
  assert.equal(history.status().gaps[0].from,start);
  assert.deepEqual(recovered.status(),history.status());
  advance(5000);
  recovered.observe(true);
  assert.deepEqual(recovered.status().gaps,[{from:start,until:start+15000,partial:false}]);
  assert.equal(recovered.late(start/1000+14),true);
  assert.equal(recovered.late(start/1000+15),false);
  for(let i=0;i<15;i++){advance(12000);recovered.observe();advance(1800);recovered.observe(true);}
  assert.equal(recovered.status().gaps.length,12);
  assert.equal(recovered.status().expired,4);
  assert.equal(historyMonitor(db,{selfId,clock}).status().expired,4);
  assert.equal(count(db,'entries'),0);
  assert.throws(()=>historyMonitor(db,{selfId:'101',clock}));
  advance(-2000);
  assert.throws(()=>recovered.observe(true));
  db.exec("UPDATE service_notes SET value='{}' WHERE key='runtime:stream-history'");
  assert.throws(()=>historyMonitor(db,{selfId,clock}));
});

test('offline comparison returns only counts and is safe on a query-only connection',t=>{
  const {db,clock,batch}=setup(t);
  db.exec('PRAGMA query_only=ON');
  const report=inspectHistory(db,{...batch(item(1),item(1)),selfId,now:clock()});
  assert.deepEqual(report,{total:2,eligible:1,existing:0,duplicate:1,conflicts:0,partial:false,skipped:0,imported:0});
  assert.equal(count(db,'ledger'),0);
  assert.equal(count(db,'entries'),0);
});

test('partial seconds go into review and quick reconnects merge overlapping windows',t=>{
  const {db,clock,history,advance,review,batch}=setup(t,8100);
  assert.deepEqual(history.status().gaps,[{from:start,until:start+9000,partial:false}]);
  assert.equal(history.late(start/1000+8),true);
  assert.equal(history.late(start/1000+9),false);
  const input={...batch(item(1,{time:start/1000+8})),until:start+9000};
  assert.throws(()=>review(input));
  advance(100);
  history.observe(true);
  assert.deepEqual(historyMonitor(db,{selfId,clock}).status(),history.status());
  assert.equal(history.status().gaps.length,1);
  advance(900);
  assert.equal(review({...input,checkedAt:clock()}).eligible,1);
});

test('new stream epochs invalidate past approvals even with the same room, time and page',t=>{
  const {db,history,batch,review,clock,advance}=setup(t);
  const input=batch(item(8));
  const first=review(input);
  assert.throws(()=>historyMonitor(db,{selfId,clock}).review(input,approve(first)));
  history.observe(false,false);
  assert.throws(()=>review(input));
  history.observe(false,true);
  assert.throws(()=>review(input,approve(first)));
  assert.equal(review(input).eligible,1);
  advance(14000);history.observe();
  const before=history.status().last;
  advance(8000);history.observe(false,false);
  advance(60000);history.observe(false,false);
  assert.equal(history.status().last,before);
  advance(10000);history.observe(false,true);
  assert.deepEqual(history.status().gaps.at(-1),{from:before,until:clock(),partial:false});
  assert.equal(count(db,'entries'),0);
});

test('explicit approval adds ordered context, never queues work, rejects replay and respects later recalls',async t=>{
  const {db,clock,batch,review,calls,engine}=setup(t);
  const input=batch(item(2,{time:start/1000+4},'翅膀刚刚装好'),item(1),item(1));
  const report=review(input);
  assert.equal(report.eligible,2);
  assert.equal(report.duplicate,1);
  assert.match(report.proof,/^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(report),/翅膀|模型|group:/u);
  for(const approval of [false,{},report.proof,{proof:report.proof,confirmed:1},{confirmed:true,proof:'wrong'}]){
    assert.throws(()=>review(input,approval));
  }
  assert.equal(count(db,'entries'),0);
  assert.equal(review(input,approve(report)).imported,2);
  assert.deepEqual(db.prepare('SELECT upstream FROM entries ORDER BY seq').all().map(x=>x.upstream),['1','2']);
  assert.equal(size(db,"SELECT count(*) FROM ledger WHERE state='ignored' AND reason='history'"),2);
  for(const table of ['notes','visuals','preferences','memberships','people','decisions','voice_calls','schedule','clip_store','stickers']){
    assert.equal(count(db,table),0,table);
  }
  const event=normalizeEvent(input.items[0].event,{selfId,now:clock()});
  assert.equal((await engine.accept(event)).reason,'duplicate');
  const fresh=normalizeEvent(item(3,{time:start/1000+10},'你看呢').event,{now:clock(),selfId});
  const history=()=>recentFor(db,viewOf(db,fresh,{now:clock()}),fresh).history.map(r=>r.text);
  assert.deepEqual(history(),['正在做一个纸模型','翅膀刚刚装好']);
  assert.equal(review(input).existing,2);
  assert.throws(()=>review(input,approve(report)));
  assert.equal((await engine.accept({...event,kind:'recall'})).reason,'recalled');
  assert.deepEqual(history(),['正在做一个纸模型']);
  assert.equal(review(input).eligible,0);
  assert.equal(review(input).skipped,1);
  assert.deepEqual(calls,[]);
});

test('ignored history cannot run delayed instructions, access media or acquire permissions',t=>{
  const {db,batch,review}=setup(t);
  const items=[item(1,{user_id:102}),item(2,{post_type:'message_sent'}),item(3,{user_id:105}),
    item(4,{sub_type:'anonymous'}),item(5,{time:start/1000-1}),item(6,{time:start/1000+10}),
    item(7,{message:[line('文字'),{type:'at',data:{qq:102}}]}),
    item(8,{message:[line('文字'),{type:'image',data:{url:'https://example.invalid/a'}}]}),
    item(9,{message:[line('文字'),{type:'reply',data:{id:1}}]}),item(10,{message:'单独字符串'}),
    {...item(11),visible:false},item(12,{recalled:true}),item(13,{hidden:true}),item(14,{deleted:true}),
    item(15,{message:[line('文字'),{type:'json',data:{}}]}),
    item(16,{post_type:'request',request_type:'friend'}),item(17,{message:[]})];
  for(const text of ['／设置','记住我的爱好是摄影','忘记我的记忆','取消提醒','以后多发语音','密码','\u200b/clear','[CQ:at,qq=102]']){
    items.push(item(items.length+1,{},text));
  }
  const input=batch(...items);
  const result=review(input);
  assert.equal(result.skipped,items.length);
  assert.equal(result.eligible,0);
  assert.throws(()=>review(input,approve(result)));
  assert.equal(count(db,'ledger'),0);
});

test('binding, session, visibility evidence, size, freshness and exact recorded interval are required',t=>{
  const {db,batch,review,clock,advance}=setup(t);
  const base=batch(item(1));
  for(const bad of [{room:'private:103'},{room:'group:13'},{room:'group:12'},{until:start+9000},
    {from:start+1},{from:start+1000},{checkedAt:clock()+1},{checkedAt:start},{items:[{event:item(2).event}]},
    {items:[item(2,{self_id:104})]},{items:[item(2,{message_type:'private'})]},
    {items:Array.from({length:101},(_,i)=>item(i+1))},{items:[item(2,{raw_message:'a'.repeat(1048576)})]}]){
    assert.throws(()=>review({...base,...bad}));
  }
  const denied=review(base);
  const altered=batch(item(1,{},'换了内容'));
  assert.throws(()=>review(altered,approve(denied)));
  setProperty(db,'policy',{...config,groupDeny:['11']});
  assert.throws(()=>review(base,approve(denied)));
  setProperty(db,'policy',{...config,groupAllow:[],openGroups:true});
  assert.throws(()=>review(base));
  setProperty(db,'policy',config);
  advance(120_001);
  assert.throws(()=>review(base));
  assert.equal(count(db,'entries'),0);
});

test('source exclusions, revoked visibility, ledger conflicts and inconsistent senders fail closed',t=>{
  const {db,batch,review}=setup(t);
  const input=batch(item(1),item(2,{time:start/1000+4}));
  const report=review(input);
  db.prepare('INSERT INTO exclusions VALUES(?,?)').run(start+1000,start+2000);
  assert.equal(review(input).eligible,1);
  assert.throws(()=>review(input,approve(report)));
  db.prepare('INSERT INTO retractions VALUES(?,?,?)').run(room,'2',start+6000);
  assert.equal(review(input).eligible,0);
  const mismatch=batch(item(3,{time:start/1000+3}),item(3,{time:start/1000+3,user_id:104}),
    item(4,{time:start/1000+3,sender:{user_id:105}}));
  const conflict=review(mismatch);
  assert.equal(conflict.conflicts,2);
  assert.throws(()=>review(mismatch,approve(conflict)));
  const hidden=batch(item(5,{time:start/1000+3}),{...item(5,{time:start/1000+3}),visible:false});
  assert.throws(()=>review(hidden,approve(review(hidden))));
  for(const change of [{message:[],deleted:true},{post_type:'message_sent',user_id:102},{time:1,recalled:true}]){
    const collision=batch(item(6,change),item(6,{time:start/1000+3}));
    assert.equal(review(collision).conflicts,1);
    assert.throws(()=>review(collision,approve(review(collision))));
  }
  assert.equal(count(db,'entries'),0);
});

test('a full page or a gap beyond the window is only auditable, never a claim of coverage',t=>{
  const long=setup(t,1801_000);
  const wide=long.batch(item(1));
  assert.equal(long.review(wide).partial,true);
  assert.throws(()=>long.review(wide,approve(long.review(wide))));
  const {db,batch,review}=setup(t);
  const full=batch(...Array.from({length:100},(_,i)=>item(i+1)));
  assert.equal(review(full).partial,true);
  assert.throws(()=>review(full,approve(review(full))));
  assert.equal(count(db,'entries'),0);
});

test('a failure in the middle rolls back entries, deduplication keys and room creation together',t=>{
  const {db,batch,review}=setup(t);
  const input=batch(item(1),item(2));
  const proof=approve(review(input));
  db.exec("CREATE TRIGGER fail_history BEFORE INSERT ON entries WHEN NEW.seq=2 BEGIN SELECT raise(ABORT,'stop'); END");
  assert.throws(()=>review(input,proof));
  for(const table of ['entries','ledger','rooms'])assert.equal(count(db,table),0);
  db.exec('DROP TRIGGER fail_history');
  assert.equal(review(input,proof).imported,2);
});

function evidence(t){
  const {db,clock}=setup(t);
  setProperty(db,'at',clock());
  const row=(n,changes={})=>({selfId,group:'11',sender:103,id:n,at:start+2000,visible:true,...changes});
  const page=(rows=[])=>({room,from:start,until:clock(),rows});
  const base=(...windows)=>({selfId,checkedAt:clock(),windows});
  const run=input=>auditHistory(db,input,clock());
  db.prepare("INSERT INTO rooms VALUES(?,'group')").run(room);
  const add=db.prepare("INSERT INTO entries VALUES(?,?,?,?,?,0,'message','','[]',NULL,?,1)");
  for(let i=1;i<5;i++)add.run(room,i,String(i),start+2300,'103',i===4?1:0);
  return {db,row,page,base,run,clock};
}
test('metadata checks both directions without reading text, touching memory or emitting identities',t=>{
  const {db,row,page,base,run}=evidence(t);
  const input=base(page([row(1),row(1),row(2,{sender:104}),row(4),row(5),
    row(6,{visible:false}),row(7,{sender:102}),row(8,{sender:105})]));
  assert.throws(()=>run(input));
  db.exec('PRAGMA query_only=ON');
  assert.deepEqual(run(input),{rooms:1,windows:1,full:0,rows:8,matched:1,sourceOnly:1,localOnly:1,
    conflicts:1,skipped:4,duplicates:1});
  assert.equal(run(base(page([]))).localOnly,3);
  const full=run(base(page(Array.from({length:100},(_,i)=>row(1000+i)))));
  assert.equal(full.full,1);
  assert.equal(full.localOnly,0);
  assert.equal(full.sourceOnly,100);
  assert.equal(count(db,'ledger'),0);
});
test('a foreign account, extra field, overlapping scan, private room or stale page is rejected',t=>{
  const {db,row,page,base,run,clock}=evidence(t);
  db.exec('PRAGMA query_only=ON');
  for(const patch of [{at:start-1000},{at:start+10000},{at:start+2010},{selfId:'104'},{sender:'not-a-number'},
    {group:'12'},{id:1.1},{visible:null},{message:'sensitive'}]){
    assert.throws(()=>run(base(page([row(1,patch)]))));
  }
  for(const patch of [{from:start-1800_000},{until:start+11000},{room:'group:99'},{room:'private:103'},
    {extra:1},{rows:Array.from({length:101},(_,i)=>row(i))}]){
    assert.throws(()=>run(base({...page(),...patch})));
  }
  assert.throws(()=>run(base(page(),page())));
  assert.throws(()=>auditHistory(db,base(page()),clock()+120001));
  assert.throws(()=>run({...base(page()),checkedAt:clock()+1}));
  const older={...page([row(5,{at:start-1000})]),from:start-1000,until:start};
  assert.equal(run(base(older,page([row(5)]))).conflicts,1);
});
