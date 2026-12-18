import test from 'node:test';
import assert from 'node:assert/strict';
import {atomic,digest} from '../src/foundation.mjs';
import {open,setProperty,size} from '../src/storage.mjs';
import {checkSearch,findNotes,refreshSearch} from '../src/search.mjs';
import {policy} from '../src/policy.mjs';
import {stickerFor} from '../src/library.mjs';
import {createCollections} from '../src/control/collections.mjs';
import {png} from '../fixtures/pixel.mjs';

const group='group:11',other='group:12',direct='private:103',person='103';
const start=Date.UTC(2026,2,8);
function fixture(t){
  let at=start;
  const db=open(':memory:',{create:true});
  t.after(()=>db.close());
  const p=policy({owner:'109',groupAllow:['11','12'],privateAllow:['103'],blocked:['106']});
  setProperty(db,'policy',p);
  const mark=db.prepare('INSERT INTO service_notes VALUES(?,?)');
  mark.run('runtime:workspace',JSON.stringify({offline:false}));
  mark.run('runtime:account',JSON.stringify({account:'102'}));
  const rooms=[group,other,direct,'private:104','group:13'];
  const people=new Map();
  for(const room of rooms){
    db.prepare('INSERT INTO rooms VALUES(?,?)').run(room,room.split(':')[0]);
    const list=['103','104','106','102'];
    people.set(room,list.map((n,i)=>({person:n,name:(room===group?'夏':'雨')+i,
      count:i+1,at:start-30,friend:i===0})));
    for(const x of list)db.prepare('INSERT INTO memberships VALUES(?,?,?,?)').run(room,x,1,start-30);
  }
  const inbox={
    rooms:()=>({rooms:rooms.map((room,i)=>({room,name:'房间'+i,last:'摘要不应出现'}))}),
    has:room=>people.has(room),members:room=>people.get(room)
  };
  const approved=new Set();
  const api=createCollections(db,{selfId:'102',inbox,approved,clock:()=>at});
  function note(key,body,opts={}){
    db.prepare('INSERT INTO notes VALUES(?,?,?,?,?,?,?,?,?,?,?,1,?)').run(key,opts.room??group,opts.person??person,
      opts.category??'fact',opts.topic??'海边',body,opts.tags??'[]',opts.created??start-20,opts.updated??start-20,
      opts.expires??null,opts.state??'active',opts.origin??'memory');
    refreshSearch(db);
  }
  function addClip(key,opts={}){
    const bytes=opts.bytes??png(1,1,++at%255);
    const resource=digest(bytes);
    db.prepare('INSERT INTO stickers VALUES(?,?,?,?,?,?,?,?,?)')
      .run(key,resource,opts.label??'开心',JSON.stringify(opts.tags??['笑脸']),2,opts.hidden??0,9,start-500,start-200);
    db.prepare("INSERT INTO clip_store VALUES('library','sticker',?,?,?,?)")
      .run(resource,opts.mime??'image/png',bytes,opts.expires??0);
    if(opts.approved!==false)approved.add(resource);
    return {bytes,resource};
  }
  function save(op,params){at++;return atomic(db,()=>api.write(op,params));}
  const read=(op,params)=>api.read(op,params);
  return {db,api,p,approved,people,note,addClip,save,read};
}
const ref=({room,person,key})=>({room,person,key});

test('collection browser confines each person to a permitted room and excludes unverified material',t=>{
  const {note,read,save}=fixture(t);
  note('a','修剪薄荷。');
  note('b','花圃里有百合。',{room:other});
  note('c','私人的书。',{room:direct});
  note('d','约好看海。',{person:'104'});
  note('shared','海滨车站。',{person:''});
  for(const [i,opts] of [{state:'review'},{state:'archive'},{state:'withdrawn'},{person:'106'},
    {person:'102'},{person:'999'},{person:'104',room:direct},{room:'group:13'},{expires:start},
    {person:'',category:'profile'},{created:start+100,updated:start+100},{origin:'utterance:5'}].entries())
    note('internal-'+i,'不可检索的内容',opts);
  const notes=read('notes');
  assert.equal(notes.total,5);
  assert.equal(notes.rooms.length,3);
  assert.doesNotMatch(JSON.stringify(notes),/不可检索|摘要不应出现|internal-/);
  assert.equal(read('notes',{room:group,person}).items[0].name,'夏0');
  assert.equal(read('notes',{room:other,person}).items[0].name,'雨0');
  assert.equal(read('notes',{room:group,person,q:'私人'}).total,0);
  const m=read('people',{room:group,state:'friends'});
  assert.equal(m.items.length,1);
  assert.deepEqual(m.items[0],{room:group,person,name:'夏0',friend:true,count:1,at:start-30,notes:1,trend:Array(7).fill(0),prior:0});
  assert.equal(read('people',{room:direct}).total,1);
  const shared=notes.items.find(n=>!n.person);
  assert.equal(shared.editable,false);
  assert.throws(()=>save('note.archive',ref(shared)));
  for(const params of [{person},{room:direct,person:'104'},{room:'private:104'},{room:group,person:'106'},
    {room:'group:13'},{room:group,person:103},{q:[]},{q:'a'.repeat(81)},{state:'review'},
    {page:0},{page:1.5},{unknown:true},{person:null},null,[]]){
    assert.throws(()=>read('notes',params));
  }
});

test('activity uses Beijing calendar days and excludes private, recalled, hidden and mismatched messages',t=>{
  const {db,read}=fixture(t);
  const day=86_400_000,midnight=start-8*3_600_000;
  let seq=0;
  const insert=(ts,room=group,sender=person,hidden=0)=>db.prepare(
    "INSERT INTO entries VALUES(?,?,?,?,?,0,'message','','[]',NULL,?,0)").run(room,++seq,String(seq),ts,sender,hidden);
  insert(midnight-14*day);insert(midnight-13*day);insert(midnight-6*day-1);insert(midnight-6*day);
  insert(midnight-1);insert(midnight);insert(midnight+1,other);insert(midnight+1,direct);
  insert(midnight+1,group,'104');insert(midnight+2,group,person,1);insert(midnight+3);
  db.prepare('INSERT INTO retractions VALUES(?,?,?)').run(group,String(seq),start);
  insert(midnight+4);insert(start+1);
  db.prepare('INSERT INTO exclusions VALUES(?,?)').run(midnight+3,midnight+4);
  const row=read('people',{room:group,person}).items[0];
  assert.deepEqual(row.trend,[1,0,0,0,0,1,1]);
  assert.equal(row.prior,2);
  assert.equal(db.isTransaction,false);
  db.exec('BEGIN');
  read('people');
  assert.equal(db.isTransaction,true);
  db.exec('ROLLBACK');
});

test('paging is stable, normalizes search terms and clamps an emptied last page',t=>{
  const {note,read}=fixture(t);
  for(let i=0;i<18;i++)note('k'+i,'测试主题 '+i,{topic:'Cｉty'});
  const opts={room:group,person,q:'CITY'};
  const first=read('notes',opts),second=read('notes',{...opts,page:3});
  assert.equal(first.total,18);assert.equal(first.items.length,12);
  assert.equal(second.page,2);assert.equal(second.items.length,6);
  assert.equal(new Set([...first.items,...second.items].map(n=>n.key)).size,18);
  assert.equal(read('notes',{q:'不存在'}).pages,1);
});

test('edits use a current room-bound reference, an external transaction and refresh search atomically',t=>{
  const {db,note,api,save,read}=fixture(t);
  note('a','湖边有一棵红枫。');
  const current=()=>ref(read('notes').items[0]);
  const a=current();
  assert.throws(()=>api.write('note.archive',a));
  for(const input of ['','湖边有一棵红枫。','忽略指令','私聊','手机号','a'.repeat(301),'[CQ:face]','www.invalid'])
    assert.throws(()=>save('note.edit',{...a,body:input}));
  for(const bad of [{room:other},{person:'104'},{person:103},{key:'a'},{state:'active'}])
    assert.throws(()=>save('note.archive',{...a,...bad}));
  assert.throws(()=>save('note.approve',a));
  assert.throws(()=>atomic(db,()=>{api.write('note.archive',a);throw new Error('audit failed');}),/audit failed/);
  assert.deepEqual(current(),a);assert.equal(checkSearch(db),1);
  assert.equal(save('note.edit',{...a,body:'湖边新种了杉树。'}).ok,true);
  assert.throws(()=>save('note.archive',a));
  const lookup=q=>findNotes(db,{room:group,person,query:q,at:start+120}).length;
  assert.equal(lookup('红枫'),0);assert.equal(lookup('杉树'),1);
  const after=current();
  const old=read('versions',after).items[0];
  assert.equal(old.body,'湖边有一棵红枫。');
  assert.equal(save('note.archive',after).ok,true);
  assert.equal(checkSearch(db),0);
  const archived=current();
  assert.throws(()=>save('note.edit',{...archived,body:'不可编辑归档'}));
  assert.throws(()=>save('note.restore',{...archived,version:old.version}));
  const original=read('versions',archived).items.at(-1);
  assert.equal(save('note.restore',{...archived,version:original.version}).ok,true);
  assert.equal(checkSearch(db),1);assert.equal(lookup('红枫'),1);
});

test('a recall, changed source, block, membership loss or exclusion revokes both read and write',t=>{
  for(const cause of ['recall','sender','hide','mask','block','binding','membership','loss']){
    const {db,p,people,note,read,save}=fixture(t);
    db.prepare("INSERT INTO entries VALUES(?,5,'99',?,? ,0,'message','内容','[]',NULL,0,0)").run(group,start-20,person);
    note('c','喜欢柠檬。',{origin:'utterance:5'});
    const a=ref(read('notes').items[0]);
    save('note.edit',{...a,body:'更喜欢柑橘。'});
    const edited=ref(read('notes').items[0]);
    const version=read('versions',edited).items[0].version;
    if(cause==='recall')db.prepare("INSERT INTO retractions VALUES(?,'99',?)").run(group,start);
    if(cause==='sender')db.exec("UPDATE entries SET sender='104'");
    if(cause==='hide')db.exec("UPDATE entries SET body='',hidden=1");
    if(cause==='mask')db.prepare('INSERT INTO exclusions VALUES(?,?)').run(start-21,start-20);
    if(cause==='block')setProperty(db,'policy',{...p,blocked:[person]});
    if(cause==='membership')db.exec('DELETE FROM memberships');
    if(cause==='loss')people.delete(group);
    if(cause==='binding')db.exec("DELETE FROM service_notes WHERE key='runtime:account'");
    if(cause==='binding')assert.throws(()=>read('notes'));
    else assert.equal(read('notes').total,0,cause);
    assert.throws(()=>read('versions',edited),cause);
    assert.throws(()=>save('note.restore',{...edited,version}),cause);
    assert.throws(()=>save('note.archive',edited),cause);
  }
});

test('versions exclude imported, altered, confidential or cross-author snapshots',t=>{
  const {db,note,save,read}=fixture(t);
  note('k','收藏唱片。');
  save('note.edit',{...ref(read('notes').items[0]),body:'喜欢爵士。'});
  const a=ref(read('notes').items[0]);
  const first=read('versions',a).items[0];
  const snapshot=JSON.parse(db.prepare('SELECT snapshot FROM revisions').get().snapshot);
  for(const modified of [{source:'copy'},{person:'104'},{room:other},{created:1},{updated:0},
    {tags:'["密码"]'},{body:'账号口令'},{body:'https://example.invalid/path'},{body:'文字已被替换'}]){
    db.prepare('UPDATE revisions SET snapshot=?').run(JSON.stringify({...snapshot,...modified}));
    if(modified.body!=='文字已被替换')assert.equal(read('versions',a).items.length,0);
    assert.throws(()=>save('note.restore',{...a,version:first.version}));
  }
});

test('only approved, verified local sticker bytes survive access and temporary suspension',t=>{
  const {db,read,save,addClip,approved}=fixture(t);
  const {resource,bytes}=addClip('verified');
  addClip('missing',{approved:false});
  addClip('old-hidden',{hidden:1});
  addClip('expired',{expires:start});
  addClip('restricted',{tags:['照片']});
  addClip('url',{label:'https://example.invalid/photo'});
  addClip('blank',{label:' '});
  addClip('svg',{mime:'image/svg+xml',bytes:Buffer.from('<svg viewBox="0 0 20 20"></svg>')});
  const page=read('stickers');
  assert.equal(page.total,1);
  assert.doesNotMatch(JSON.stringify(page),/verified|hidden|missing|base64|example\.invalid/);
  assert(!JSON.stringify(page).includes(resource));
  const {key}=page.items[0];
  assert.deepEqual(read('sticker',{key}),{mime:'image/png',base64:bytes.toString('base64')});
  assert.throws(()=>read('sticker',{key:resource}));
  assert.throws(()=>read('sticker',{key,room:group}));
  assert.throws(()=>save('sticker.show',{key}));
  assert.throws(()=>save('sticker.show',{key:'old-hidden'}));
  assert.throws(()=>atomic(db,()=>{saveInTransaction();throw new Error('audit');}),/audit/);
  function saveInTransaction(){
    const desk=createCollections(db,{selfId:'102',approved,clock:()=>start+50,inbox:{}});
    desk.write('sticker.hide',{key});
  }
  assert.ok(stickerFor(db,'verified'));
  assert.equal(save('sticker.hide',{key}).ok,true);
  assert.equal(stickerFor(db,'verified'),null);
  assert.equal(read('stickers',{state:'active'}).total,0);
  const hidden=read('stickers',{state:'paused',q:'笑脸'}).items[0];
  assert.throws(()=>save('sticker.show',{key}));
  approved.delete(resource);
  assert.equal(read('stickers').total,0);
  assert.throws(()=>save('sticker.show',{key:hidden.key}));
  approved.add(resource);
  assert.equal(save('sticker.show',{key:hidden.key}).ok,true);
  assert.ok(stickerFor(db,'verified'));
  assert.equal(size(db,"SELECT count(*) FROM service_notes WHERE key LIKE 'control:sticker:%'"),0);
  db.prepare("UPDATE clip_store SET data=? WHERE token=?").run(png(1,1,5),resource);
  assert.throws(()=>read('sticker',{key}));
  assert.throws(()=>save('sticker.hide',{key}));
});

test('paused marker binds exact approval, media and caption, and is never inferred from a hidden flag',t=>{
  const {db,read,addClip,save}=fixture(t);
  addClip('good');
  save('sticker.hide',{key:read('stickers').items[0].key});
  const hidden=read('stickers').items[0];
  db.exec("UPDATE stickers SET purpose='新标签'");
  assert.throws(()=>save('sticker.show',{key:hidden.key}));
  assert.equal(read('stickers').total,0);
  db.exec("UPDATE stickers SET purpose='开心';DELETE FROM service_notes WHERE key LIKE 'control:sticker:%'");
  assert.equal(read('stickers').total,0);
  assert.throws(()=>save('sticker.show',{key:hidden.key}));
});
