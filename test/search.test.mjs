import test from 'node:test';
import assert from 'node:assert/strict';
import { open, setProperty } from '../src/storage.mjs';
import { findNotes, refreshSearch, checkSearch, revise, restoreNote } from '../src/search.mjs';
function dbOf(t){
  const db=open(':memory:',{create:true});t.after(()=>db.close());
  db.exec("INSERT INTO rooms VALUES('group:9','group'),('private:7','private')");
  const add=db.prepare("INSERT INTO notes VALUES(?,?,?,'fact','',?,'[]',1,2,?,'active',1,'memory')");
  add.run('a','group:9','7','白色花瓣和海风',0);
  add.run('b','group:9','6','白色花瓣和花店',0);
  add.run('c','private:7','7','看白色花瓣',0);
  add.run('d','group:9','','白色花瓣',10);
  add.run('e','group:9','','ABC"XYZ',null);
  refreshSearch(db);return db;
}
test('Chinese snippets, punctuation and multibyte search keep private and room contexts separate',t=>{
  const db=dbOf(t);
  const find=(query,room='group:9',person='7')=>findNotes(db,{room,person,query,at:100}).map(m=>m.note);
  assert.equal(checkSearch(db),5);
  assert.deepEqual(find('白色花瓣'),['a']);
  assert.deepEqual(find('花瓣'),['a']);
  assert.deepEqual(find('BC"X'),['e']);
  assert.deepEqual(find('白色','private:7','6'),[]);
  assert.deepEqual(find('白色','private:7','7'),['c']);
  assert.deepEqual(find('" OR *'),[]);
  db.exec("UPDATE notes SET body='新内容' WHERE note='a'");
  assert.deepEqual(find('白色'),[]);
  assert.throws(()=>checkSearch(db));
  assert.equal(refreshSearch(db),1);
  assert.deepEqual(find('新内容'),['a']);
  db.exec('INSERT INTO exclusions VALUES(0,1)');
  assert.deepEqual(find('新内容'),[]);
});
test('corrections, stale edits, archive and undo are scoped with a monotonically increasing version',t=>{
  const db=dbOf(t),base={room:'group:9',key:'a',expected:2,body:'贝壳',now:3};
  assert.throws(()=>revise(db,{...base,room:'private:7'}));
  assert.equal(revise(db,base),1);
  assert.throws(()=>revise(db,base));
  assert.equal(revise(db,{...base,archive:true,expected:3,now:4}),2);
  assert.equal(checkSearch(db),4);
  assert.equal(restoreNote(db,{...base,expected:4,now:5,version:1}),3);
  assert.equal(findNotes(db,{room:'group:9',person:'7',query:'海风'}).length,1);
  assert.equal(checkSearch(db),5);
});

test('actor, category, sensitive spans, policy and as-of time bound full-text search',t=>{
  const db=dbOf(t);
  const write=db.prepare("INSERT INTO notes VALUES(?, 'group:9',?,?,?,?,'[]',10,20,0,'active',1,'memory')");
  write.run('shared','','project','','风车项目');
  write.run('blank-person','','profile','','风车档案');
  write.run('sensitive','','fact','在私聊提过','风车档案');
  write.run('named','7','profile','','风车档案');
  write.run('other','6','fact','','风车档案');
  write.run('claim','','episode','','我的风车档案');
  refreshSearch(db);
  const search=(at,person='7')=>findNotes(db,{room:'group:9',person,query:'风车',at}).map(r=>r.note);
  assert.deepEqual(search(19),[]);
  assert.deepEqual(search(20),['named','shared']);
  assert.deepEqual(search(25,''),['shared']);
  assert.deepEqual(search(25,'6'),['other','shared']);
  setProperty(db,'policy',{groupAllow:['9'],blocked:['6']});
  assert.deepEqual(search(25,'6'),[]);
  assert.deepEqual(search(25),['named','shared']);
  setProperty(db,'policy',{groupAllow:['10']});
  assert.deepEqual(search(25),[]);
});

test('source insertion, withdrawal, recall, edits and exclusions requeue the correct projection',t=>{
  const db=dbOf(t);
  db.exec("INSERT INTO notes VALUES('src','group:9','7','fact','','新枝测试','[]',15,17,0,'active',1,'utterance:1')");
  refreshSearch(db);
  const count=()=>findNotes(db,{room:'group:9',person:'7',query:'新枝',at:100}).length;
  const sync=(tasks,visible)=>{
    if(tasks)assert.equal(count(),0);
    assert.equal(refreshSearch(db),tasks);
    assert.equal(checkSearch(db),5+visible);
    assert.equal(count(),visible);
  };
  sync(0,0);
  db.exec("INSERT INTO entries VALUES('group:9',1,'77',15,'7',0,'message','原话','[]',NULL,0,0)");
  sync(1,1);
  db.exec("INSERT INTO retractions VALUES('group:8','77',20)");
  sync(0,1);
  db.exec("INSERT INTO retractions VALUES('group:9','77',20)");
  sync(1,0);
  assert.throws(()=>revise(db,{key:'src',room:'group:9',body:'新内容',now:25,expected:17}));
  db.exec("UPDATE retractions SET upstream='88' WHERE room='group:9'");
  sync(1,1);
  db.exec("UPDATE entries SET kind='recalled'");
  sync(1,0);
  db.exec("UPDATE entries SET kind='message',hidden=1,body=''");
  sync(1,0);
  db.exec("UPDATE entries SET hidden=0,body='原话'");
  sync(1,1);
  db.exec("INSERT INTO exclusions VALUES(14,15)");
  sync(1,0);
  db.exec("UPDATE exclusions SET after_ms=15, through_ms=16");
  sync(1,1);
  db.exec("UPDATE exclusions SET through_ms=17");
  sync(1,0);
  db.exec("DELETE FROM exclusions");
  sync(1,1);
  db.exec("DELETE FROM entries");
  sync(1,0);
});

test('restore requires a bound version and refuses excluded revision history',t=>{
  const db=dbOf(t);
  const base={room:'group:9',key:'a'};
  revise(db,{...base,body:'修订甲',expected:2,now:3});
  revise(db,{...base,body:'修订乙',expected:3,now:4});
  db.exec('INSERT INTO exclusions VALUES(2,3)');
  assert.throws(()=>restoreNote(db,{...base,version:2,expected:4,now:5}),/unavailable/);
  db.exec('DELETE FROM exclusions');
  db.prepare('UPDATE revisions SET snapshot=? WHERE note=? AND version=1').run(
    JSON.stringify({source:'stardust',body:'无出处',topic:'',tags:'[]'}),'a');
  assert.throws(()=>restoreNote(db,{...base,version:1,expected:4,now:5}),/unavailable/);
  assert.equal(restoreNote(db,{...base,version:2,expected:4,now:5}),3);
});
