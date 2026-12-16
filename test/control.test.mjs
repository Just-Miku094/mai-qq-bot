import test from 'node:test';
import assert from 'node:assert/strict';
import { open,property,setProperty,size } from '../src/storage.mjs';
import { policy } from '../src/policy.mjs';
import { atomic } from '../src/foundation.mjs';
import { bindAccount,createRuntime } from '../src/runtime.mjs';
import { createEngine } from '../src/engine.mjs';
import { checkSearch,findNotes,refreshSearch } from '../src/search.mjs';
import { touchControls,reviewAllowed,reviewFingerprint,eligibleVersions,editCopy,verifyAudit,
  revisionOf,checkedBody,settings,validateSettings } from '../src/control/settings.mjs';

const when=Date.UTC(2026,3,7,0);
function workspace(t,{offline=true,account=false,marked=true,policyPatch={}}={}){
  const db=open(':memory:',{create:true});
  t.after(()=>db.close());
  setProperty(db,'persona',{role:'测试角色'});
  setProperty(db,'policy',policy({owner:'101',speech:true,collect:true,groupAllow:['11'],...policyPatch}));
  const mark=db.prepare('INSERT INTO service_notes VALUES(?,?)');
  if(marked)mark.run('runtime:workspace',JSON.stringify({offline}));
  if(account)mark.run('runtime:account',JSON.stringify({account:'102'}));
  db.exec("INSERT INTO rooms VALUES('group:11','group');INSERT INTO memberships VALUES('group:11','103',9,0)");
  const add=db.prepare("INSERT INTO notes VALUES(?,'group:11','103','fact','花园',?,'[]',?,?,NULL,?,0.7,'memory')");
  add.run('A','花园门前有一棵红枫树。',when-5000,when-5000,'active');
  add.run('B','每周四下午休息。',when-4000,when-4000,'review');
  refreshSearch(db);
  return db;
}
const note=(db,key='A')=>db.prepare('SELECT * FROM notes WHERE note=?').get(key);
const search=(db,query,person='103')=>findNotes(db,{room:'group:11',person,at:when+2000,query});
const apply=(db,op,value,opts={})=>editCopy(db,{key:'A',op,value,at:when+revisionOf(db),revision:revisionOf(db),...opts});

test('a marked offline workspace cannot acquire a live runtime, including with a forged binding and no migration stamp',t=>{
  const ports={generate:()=>assert.fail(),send:()=>assert.fail()};
  for(const account of [true,false]){
    const db=workspace(t,{account});
    assert.throws(()=>bindAccount(db,{selfId:'102'}),/cannot bind/);
    assert.throws(()=>createRuntime({db,selfId:'102'}),/binding|cannot bind/);
    assert.throws(()=>createEngine({db,selfId:'102',ports}),/cannot bind/);
  }
  for(const settings of [{marked:false},{offline:false},{account:true},{offline:'true'}]){
    const db=workspace(t,settings);
    assert.throws(()=>touchControls(db),/offline/);
    assert.equal(size(db,"SELECT count(*) FROM sqlite_schema WHERE name='control_log'"),0);
  }
});
test('control edits cannot enable disabled capabilities, enlarge limits, relax owner access or cross the room ceiling',t=>{
  const db=workspace(t,{policyPatch:{speech:false,speechHour:38,cooldown:95000}});
  touchControls(db);
  const initial=settings(db);
  assert.equal(initial.cooldown,95);
  for(const change of [{wake:'32'},{merge:1},{speech:true},{collectDay:7},{collectHour:4},{speechRoom:25},
    {owner:'104'},{wake:101},{collectDay:2},{speechRoom:12,speechHour:10},{cooldown:94},{cooldown:3601},
    {speechHour:39},{speechHour:1.5},{collect:0},{groupAllow:[]}]){
    assert.throws(()=>apply(db,'settings.save',{...initial,...change}));
  }
  assert.throws(()=>validateSettings([],initial));
  assert.throws(()=>apply(db,'settings.save',initial),/No change/);
  assert.equal(verifyAudit(db),0);
  assert.equal(apply(db,'settings.save',{...initial,wake:0,collect:false,cooldown:150}),1);
  assert.equal(property(db,'policy').cooldown,150000);
  touchControls(db);
  assert.equal(apply(db,'settings.save',initial),2);
  assert.deepEqual(settings(db),initial);
  assert.deepEqual(property(db,'policy').groupAllow,['11']);
  assert.equal(property(db,'policy').owner,'101');
  assert.throws(()=>apply(db,'settings.save',{...initial,wake:8},{revision:1}),/Stale/);
  assert.equal(verifyAudit(db),2);
});
test('an edit, archive and undo track local versions and update search with exact room/person isolation',t=>{
  const db=workspace(t);touchControls(db);
  const original=note(db).body;
  assert.equal(search(db,'红枫树').length,1);
  assert.equal(apply(db,'note.edit','花园门前，开了白山茶。'),1);
  assert.equal(search(db,'红枫树').length,0);
  assert.equal(search(db,'白山茶','105').length,0);
  assert.equal(search(db,'白山茶')[0].body,'花园门前，开了白山茶。');
  assert.equal(apply(db,'note.archive'),2);
  assert.equal(note(db).state,'archive');
  assert.equal(checkSearch(db),0);
  assert.deepEqual(eligibleVersions(db,note(db),when+3).map(r=>r.id),[2,1]);
  assert.throws(()=>apply(db,'note.edit','不允许修改归档。'));
  assert.throws(()=>apply(db,'note.restore',3));
  assert.equal(apply(db,'note.restore',1),3);
  assert.equal(checkSearch(db),1);
  assert.equal(search(db,'红枫树')[0].body,original);
  assert.equal(verifyAudit(db),3);
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM control_log').all()),/花园|白山茶|group:11/);
});
test('confirmed sources are bound to all displayed memory fields and still require membership and current permission',t=>{
  const db=workspace(t);touchControls(db);
  const n=note(db,'B'),confirmed=new Set([reviewFingerprint(n)]);
  const approve=()=>apply(db,'note.approve',null,{key:'B',confirmed});
  assert.equal(reviewAllowed(db,n,confirmed,when),true);
  assert.throws(()=>apply(db,'note.approve',true,{key:'B'}));
  for(const field of ['body','topic','tags','person','origin','category','updated','expires']){
    const forged={...n,[field]:field==='tags'?'["别的标签"]':field==='updated'?n.updated+1:field==='expires'?when+100:'其他'};
    assert.equal(reviewAllowed(db,forged,confirmed,when),false);
  }
  db.exec("UPDATE notes SET topic='变化' WHERE note='B'");
  assert.throws(approve);
  db.exec("UPDATE notes SET topic='花园' WHERE note='B'");
  const original=property(db,'policy');
  setProperty(db,'policy',{...original,blocked:['103']});
  assert.throws(approve);setProperty(db,'policy',original);
  db.exec('DELETE FROM memberships');
  assert.throws(approve);
  db.exec("INSERT INTO memberships VALUES('group:11','103',9,0)");
  assert.equal(approve(),1);
  assert.equal(checkSearch(db),2);
  assert.equal(search(db,'每周四').length,1);
  assert.throws(approve);
});
test('withdrawals, archived imports, forged versions and exclusions are never restorable',t=>{
  const db=workspace(t);touchControls(db);
  apply(db,'note.edit','这几天，山茶花开了。');
  const versions=()=>eligibleVersions(db,note(db),when+9);
  assert.equal(versions().length,1);
  const raw=size(db,"SELECT snapshot FROM revisions WHERE note='A'");
  const swap=db.prepare("UPDATE revisions SET snapshot=? WHERE note='A'");
  for(const extra of [{room:'group:12'},{person:'104'},{source:'external'},{body:'别告诉大家我的真名'},{updated:when+9}]){
    swap.run(JSON.stringify({...JSON.parse(raw),...extra}));
    assert.equal(versions().length,0);
    assert.throws(()=>apply(db,'note.restore',1));
  }
  swap.run(raw);
  db.prepare('INSERT INTO exclusions VALUES(?,?)').run(when-1,when);
  assert.equal(versions().length,0);
  assert.throws(()=>apply(db,'note.restore',1));
  db.exec("DELETE FROM exclusions;UPDATE notes SET state='withdrawn',body='' WHERE note='A'");
  assert.equal(versions().length,0);assert.throws(()=>apply(db,'note.restore',1));
});
test('a failed inner audit rolls back edits even if the enclosing transaction catches the error',t=>{
  const db=workspace(t);touchControls(db);
  const initial=note(db);
  atomic(db,()=>{
    assert.throws(()=>apply(db,'note.edit','新的内容。',{target:'not valid'}),/audit/);
    assert.deepEqual(note(db),initial);
    assert.equal(checkSearch(db),1);
    assert.equal(verifyAudit(db),0);
  });
  assert.equal(apply(db,'note.edit','新的内容。'),1);
  db.exec("UPDATE control_log SET op='other' WHERE revision=1");
  assert.throws(()=>verifyAudit(db),/Inconsistent/);
  assert.throws(()=>apply(db,'note.archive'),/Inconsistent/);
  assert.equal(note(db).state,'active');
});
test('forms keep Chinese punctuation and detect common sensitive or command-like input after Unicode folding',()=>{
  assert.equal(checkedBody('  晚霞，好像一条薄纱！ '),'晚霞，好像一条薄纱！');
  assert.equal(checkedBody('e\u0301'),'é');
  for(const value of ['',false,[],null,'五'.repeat(301),'［ＣＱ：at］','我的电 话','有 １２３４５','1 2 3 4 5',
    'a@b.test','h t t p s ： / /example.invalid','＜div＞','密\u200b码','秘密\u202e','Bearer value','token = abc']){
    assert.throws(()=>checkedBody(value));
  }
});
