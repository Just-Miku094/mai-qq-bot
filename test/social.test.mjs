import test from 'node:test';
import assert from 'node:assert/strict';
import {open,setProperty} from '../src/storage.mjs';
import {atomic,DAY,HOUR} from '../src/foundation.mjs';
import {
  installSocial,receiveFriend,createDraft,reviewSocial,socialOverview,relationshipFor,relationshipOverview,
  reserveSocial,settleSocial,recoverSocial,resolveSocial,socialHistory
} from '../src/social/index.mjs';

// Structural tests use synthetic identities and local receipts only.
const now=Date.UTC(2026,3,12,9);
const actor={role:'owner',person:'90000001'};
const sender='90000002';
const other='90000003';
const group='group:10000001';
const direct='private:'+sender;
const settings={owner:actor.person,groupAllow:['10000001','10000002'],privateAllow:[sender]};
const draft={title:'午后',text:'今天换了浅蓝的窗帘。',now};
const request={sender,key:'fixture-once',at:now-500,now};

function fixture(t,{install=true}={}){
  const db=open(':memory:',{create:true});
  t.after(()=>db.close());
  setProperty(db,'policy',settings);
  if(install)installSocial(db);
  return db;
}
const action=(row,extra={})=>({id:row.id,revision:row.revision,actor,now,...extra});
const review=(db,row,op,extra)=>reviewSocial(db,action(row,{op,...extra}));
const totals=db=>socialOverview(db,{now}).totals;
const count=(db,table)=>db.prepare('SELECT count(*) AS n FROM '+table).get().n;
const clock=(t,extra={})=>({...request,at:t,now:t,...extra});

test('explicit opt-in, strict tables and nested rollback leave the core unchanged',t=>{
  const db=fixture(t,{install:false});
  const installed=()=>db.prepare("SELECT name,strict FROM pragma_table_list WHERE name LIKE 'social_%'").all();
  const schema=db.prepare('PRAGMA user_version').get().user_version;
  assert.deepEqual(installed(),[]);
  assert.throws(()=>socialOverview(db,{now}));
  assert.deepEqual(installed(),[]);
  assert.throws(()=>atomic(db,()=>{
    installSocial(db);
    receiveFriend(db,request);
    throw new Error('discard');
  }),/discard/);
  assert.deepEqual(installed(),[]);
  assert.deepEqual(installSocial(db),{version:1});
  assert.equal(installed().length,4);
  assert.ok(installed().every(row=>row.strict===1));
  const f=receiveFriend(db,request);
  installSocial(db);
  assert.deepEqual(receiveFriend(db,request),f);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version,schema);
  assert.throws(()=>db.exec("UPDATE social_items SET revision='invalid'"));
  assert.throws(()=>db.exec("UPDATE social_items SET delivery='held'"));
  for(const table of ['people','ledger','schedule','entries','archive','notes'])assert.equal(count(db,table),0);
});

test('friend admission is pseudonymous and collapses event replay and repeated callbacks',t=>{
  const db=fixture(t);
  const event={...request,key:'example-event-material',comment:'未授权来源文本',label:'私有姓名',flag:'secret-example'};
  const f=receiveFriend(db,event);
  assert.match(f.id,/^f[a-z]{24}$/);
  assert.match(f.label,/^访客 · [A-Z]{6}$/);
  assert.equal(f.state,'pending');
  assert.equal(f.revision,1);
  assert.deepEqual(receiveFriend(db,event),f);
  assert.deepEqual(receiveFriend(db,{...event,key:'another-fixture'}),f);
  assert.throws(()=>receiveFriend(db,{...event,sender:other}),/unavailable/);
  assert.equal(count(db,'social_items'),1);
  assert.equal(count(db,'social_events'),1);
  for(const table of ['social_items','social_seen','social_events']){
    const value=JSON.stringify(db.prepare('SELECT * FROM '+table).all());
    assert.doesNotMatch(value,/90000002|未授权来源文本|私有姓名|example-event-material|secret-example/);
  }
  const overview=socialOverview(db,{now});
  assert.deepEqual(overview.friends,[f]);
  assert.doesNotMatch(JSON.stringify(overview),/9000000|fixture|未授权来源文本|私有姓名|example-event-material|secret-example/);
  assert.equal(overview.totals.pending,1);
  const secondDb=fixture(t);
  const second=receiveFriend(secondDb,event);
  const firstDigest=db.prepare('SELECT subject FROM social_items').get().subject;
  assert.notEqual(firstDigest,secondDb.prepare('SELECT subject FROM social_items').get().subject);
  assert.notEqual(f.id,second.id);
});

test('expiration is read-only, closes approvals, and cannot be extended by replay',t=>{
  const db=fixture(t);
  const f=receiveFriend(db,request);
  const expiry=f.at+7*DAY;
  db.exec('PRAGMA query_only=ON');
  assert.equal(socialOverview(db,{now:expiry-1}).friends[0].state,'pending');
  assert.equal(socialOverview(db,{now:expiry}).friends[0].state,'expired');
  db.exec('PRAGMA query_only=OFF');
  assert.throws(()=>review(db,f,'approve',{now:expiry}),/unavailable/);
  assert.equal(receiveFriend(db,{...request,now:expiry}).state,'expired');
  const late=receiveFriend(db,{...request,key:'late',now:expiry+1});
  assert.equal(late.id,f.id);
  assert.equal(late.state,'expired');
  const fresh=receiveFriend(db,clock(expiry+2,{key:'fresh'}));
  assert.notEqual(fresh.id,f.id);
  assert.equal(fresh.label,f.label);
  assert.equal(fresh.state,'pending');
  const approved=review(db,fresh,'approve',{now:expiry+3});
  assert.throws(()=>reserveSocial(db,action(approved,{confirmed:true,now:fresh.at+7*DAY})),/unavailable/);
  assert.equal(socialOverview(db,{now:fresh.at+7*DAY}).totals.expired,2);
});

test('only the bound owner can approve, ignore or undo a current decision',t=>{
  const db=fixture(t);
  const f=receiveFriend(db,request);
  for(const who of [null,{}, {role:'owner',person:sender}, {role:'assistant',person:actor.person},
    {...actor,room:group},{...actor,person:Number(actor.person)}]){
    assert.throws(()=>review(db,f,'approve',{actor:who}),/authorization/);
  }
  for(const op of ['undo','send','publish','auto','add','approve-all'])assert.throws(()=>review(db,f,op));
  const ignored=review(db,f,'ignore');
  assert.equal(ignored.state,'ignored');
  assert.throws(()=>review(db,f,'approve'),/Stale/);
  assert.throws(()=>review(db,ignored,'approve'),/unavailable/);
  const restored=review(db,ignored,'undo');
  assert.equal(restored.state,'pending');
  const approved=review(db,restored,'approve',{actor:{...actor,room:'private:'+actor.person}});
  assert.equal(approved.revision,4);
  assert.equal(approved.state,'approved');
  assert.equal(review(db,approved,'undo').state,'pending');
  const x=socialOverview(db,{now}).friends[0];
  assert.deepEqual(socialHistory(db,action(x)).map(e=>e.op),['received','ignore','undo','approve','undo']);
  assert.throws(()=>socialHistory(db,action(x,{actor:{}})),/authorization/);
  assert.equal(count(db,'people'),0);
  assert.equal(count(db,'ledger'),0);
});

test('permission changes, block lists and time exclusions apply again on review and reservation',t=>{
  const db=fixture(t);
  const f=receiveFriend(db,request);
  for(const block of [{blocked:[sender]},{privateDeny:[sender]}]){
    setProperty(db,'policy',{...settings,...block});
    assert.throws(()=>receiveFriend(db,request),/unavailable/);
    assert.throws(()=>review(db,f,'approve'),/unavailable/);
    assert.deepEqual(socialOverview(db,{now}).friends,[]);
  }
  setProperty(db,'policy',{...settings,owner:other});
  assert.throws(()=>review(db,f,'approve'),/authorization/);
  setProperty(db,'policy',settings);
  const accepted=review(db,f,'approve');
  db.prepare('INSERT INTO exclusions VALUES(?,?)').run(request.at-1,request.at);
  assert.throws(()=>reserveSocial(db,action(accepted,{confirmed:true})),/unavailable/);
  assert.throws(()=>receiveFriend(db,request),/unavailable/);
  db.exec('DELETE FROM exclusions');
  setProperty(db,'policy',{...settings,blocked:[sender]});
  assert.throws(()=>reserveSocial(db,action(accepted,{confirmed:true})),/unavailable/);
  assert.equal(review(db,accepted,'undo').state,'pending');
  setProperty(db,'policy',{...settings,blocked:[actor.person]});
  assert.throws(()=>review(db,socialOverview(db,{now}).friends[0],'approve'),/authorization/);
});

test('approval alone cannot add a friend or publish. Unknown outcomes are held until manual reconciliation',t=>{
  const db=fixture(t);
  const f=receiveFriend(db,request);
  assert.throws(()=>reserveSocial(db,action(f,{confirmed:true})),/unavailable/);
  const approved=review(db,f,'approve');
  assert.equal(count(db,'people'),0);
  assert.throws(()=>reserveSocial(db,action(approved)),/unavailable/);
  const reserved=reserveSocial(db,action(approved,{confirmed:true}));
  assert.equal(reserved.delivery,'reserved');
  assert.throws(()=>reserveSocial(db,action(approved,{confirmed:true})),/Stale/);
  assert.throws(()=>review(db,reserved,'undo'),/unavailable/);
  const held=settleSocial(db,action(reserved,{outcome:'timeout'}));
  assert.equal(held.delivery,'held');
  assert.equal(totals(db).held,1);
  assert.throws(()=>reserveSocial(db,action(held,{confirmed:true})),/unavailable/);
  assert.throws(()=>resolveSocial(db,action(held,{outcome:'confirmed'})),/unavailable/);
  assert.throws(()=>resolveSocial(db,action(held,{confirmed:true,outcome:'unknown'})),/unavailable/);
  assert.equal(receiveFriend(db,clock(now+9*DAY,{key:'held-duplicate'})).id,held.id);
  const confirmed=resolveSocial(db,action(held,{confirmed:true,outcome:'confirmed',now:now+10*DAY}));
  assert.equal(confirmed.delivery,'confirmed');
  assert.equal(receiveFriend(db,clock(now+11*DAY,{key:'accepted-duplicate'})).id,held.id);
  assert.throws(()=>reserveSocial(db,action(confirmed,{confirmed:true,now:now+12*DAY})),/unavailable/);
  assert.equal(count(db,'people'),0);
});

test('draft replay, rollback, recovery and terminal failure never create a second attempt',t=>{
  const db=fixture(t);
  const item=createDraft(db,{...draft,key:'once'});
  assert.equal(item.state,'draft');
  assert.deepEqual(createDraft(db,{...draft,key:'other'}),item);
  assert.throws(()=>createDraft(db,{...draft,key:'once',text:'另一份正文'}),/already used/);
  assert.throws(()=>atomic(db,()=>{
    const a=review(db,item,'approve');
    reserveSocial(db,action(a,{confirmed:true}));
    throw new Error('rollback');
  }),/rollback/);
  assert.deepEqual(socialOverview(db,{now}).drafts,[item]);
  const ready=review(db,review(db,item,'ignore'),'undo');
  const approved=review(db,ready,'approve');
  const reserved=reserveSocial(db,action(approved,{confirmed:true}));
  assert.equal(recoverSocial(db,{now}),1);
  assert.equal(recoverSocial(db,{now}),0);
  assert.throws(()=>settleSocial(db,action(reserved,{outcome:'confirmed'})),/Stale/);
  const held=socialOverview(db,{now}).drafts[0];
  assert.equal(held.delivery,'held');
  const failed=resolveSocial(db,action(held,{confirmed:true,outcome:'failed'}));
  assert.equal(failed.delivery,'failed');
  assert.deepEqual(createDraft(db,draft),failed);
  assert.throws(()=>reserveSocial(db,action(failed,{confirmed:true})),/unavailable/);
  assert.equal(totals(db).held,0);
  assert.equal(count(db,'social_items'),1);
  assert.equal(count(db,'schedule'),0);
});

test('safe draft copy rejects private details, original messages and arbitrary markup',t=>{
  const db=fixture(t);
  db.prepare("INSERT INTO rooms VALUES(?,'private')").run(direct);
  db.prepare("INSERT INTO entries VALUES(?,1,'1',?,?,0,'message',?,'[]',NULL,0,0)")
    .run(direct,now,sender,'只在这里出现的原句');
  db.prepare('INSERT INTO names VALUES(?,?,?,?)').run(direct,sender,'虚构昵称',now);
  for(const text of ['联系电话 １２３４５６７','QQ: 88','1-2-3-4-5-6-7','https://example.invalid/path',
    'api_key=example','Bearer imaginary','[CQ:at,qq=123]','<b>文字</b>','复制只在这里出现的原句',
    '想见虚构昵称','静态示例\u202e','着'.repeat(301)]){
    assert.throws(()=>createDraft(db,{...draft,text}),/Invalid social copy/);
  }
  assert.equal(totals(db).draft,0);
});

test('private self identity requires an explicit authorization, group trends stay room-local and retractable',t=>{
  const db=fixture(t);
  const second='group:10000002';
  for(const room of [group,second,direct])db.prepare('INSERT INTO rooms VALUES(?,?)').run(room,room.split(':')[0]);
  for(const [room,display] of [[group,'群用称呼'],[direct,'海岸旅人']])db.prepare('INSERT INTO names VALUES(?,?,?,?)').run(room,sender,display,now);
  let serial=0;
  function add(room,person,at,hidden=0,mine=0){
    const key=String(++serial);
    db.prepare("INSERT INTO entries VALUES(?,?,?,?,?,?,'message','','[]',NULL,?,0)").run(room,serial,key,at,person,mine,hidden);
    return key;
  }
  const valid=add(group,sender,now-2*DAY);
  add(group,sender,now-DAY);
  add(group,sender,now);
  add(group,sender,now-8*DAY);
  add(group,sender,now,1);
  add(group,sender,now,0,1);
  add(group,other,now);
  add(group,sender,now+HOUR);
  add(second,sender,now);
  add(direct,sender,now);
  const opts={room:group,viewer:sender,person:sender,now};
  const groupRelation=relationshipFor(db,opts);
  assert.deepEqual(groupRelation,{recent:3,prior:1,activeDays:3,trend:'up'});
  assert.throws(()=>relationshipOverview(db,{now}),/authorization/);
  const activity=relationshipOverview(db,{actor,now});
  assert.equal(activity.length,4);
  assert.equal(activity[0].recent,3);
  assert.deepEqual(relationshipOverview(db,{actor,now,limit:1}),activity.slice(0,1));
  assert.doesNotMatch(JSON.stringify(activity),/海岸旅人|群用称呼|9000000|1000000|group:|private:/);
  assert.equal(relationshipFor(db,{...opts,viewer:actor.person}),null);
  assert.equal(relationshipFor(db,{...opts,room:second}).recent,1);
  assert.equal(relationshipFor(db,{...opts,room:direct}).display,'海岸旅人');
  assert.equal(relationshipFor(db,{...opts,room:direct,viewer:other}),null);
  db.prepare('INSERT INTO retractions VALUES(?,?,?)').run(group,valid,now);
  db.prepare('INSERT INTO exclusions VALUES(?,?)').run(now-DAY-1,now-DAY);
  assert.deepEqual(relationshipFor(db,opts),{recent:1,prior:1,activeDays:1,trend:'unknown'});
  setProperty(db,'policy',{...settings,privateAllow:[],openPrivate:true});
  assert.equal(relationshipFor(db,{...opts,room:direct}).display,undefined);
  setProperty(db,'policy',{...settings,blocked:[sender]});
  assert.equal(relationshipFor(db,opts),null);
  assert.equal(relationshipOverview(db,{actor,now}).length,1);
  assert.doesNotMatch(JSON.stringify(socialOverview(db,{now})),/海岸旅人|群用称呼|90000002/);
});
