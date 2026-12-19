import test from 'node:test';
import assert from 'node:assert/strict';
import {open,setProperty} from '../src/storage.mjs';
import {createInbox} from '../src/control/inbox.mjs';
import {fingerprint,DAY} from '../src/foundation.mjs';

const me='102',room='group:11',peer='103',dm='private:103',other='group:12';
const start=Date.UTC(2026,4,8,16),at=start+3*DAY;
function workspace(t){
  const db=open(':memory:',{create:true});
  t.after(()=>db.close());
  const prefs={name:'蓝鲸',owner:'101',groupAllow:['11','12','13'],privateAllow:['103','104','105']};
  setProperty(db,'policy',prefs);
  const putRoom=db.prepare('INSERT OR IGNORE INTO rooms VALUES(?,?)');
  const put=db.prepare('INSERT INTO entries VALUES(?,?,?,?,?,?,?,?,?,?,?,?)');
  function add(seq,opts={}){
    const r=opts.room??room;
    putRoom.run(r,r.split(':')[0]);
    const mine=opts.mine===true;
    put.run(r,seq,opts.ref??String(seq),opts.time??start+seq,opts.sender??(mine?me:peer),+mine,
      opts.kind??'message',opts.hidden?'':opts.body??'纸模型 '+seq,JSON.stringify(opts.media??[]),
      opts.reply??null,+(opts.hidden??false),+(opts.legacy??false));
  }
  const people=db.prepare('INSERT INTO people VALUES(?,?,0,0,0,NULL,NULL,?,?)');
  const person=(id,label,opts={})=>people.run(id,label,+(opts.friend??false),JSON.stringify(opts.profile??{}));
  const names=db.prepare('INSERT INTO names VALUES(?,?,?,?)');
  const name=(id,label,key=room,time=start)=>names.run(key,id,label,time);
  const seen=new Map(),mode=new Map(),groups=new Map(),friends=new Map();
  const box=createInbox(db,{selfId:me,clock:()=>at,seen:r=>seen.get(r)??0,mode:r=>mode.get(r)??'auto',
    groups:()=>groups,friends:()=>friends});
  return {db,prefs,box,add,name,person,seen,mode,groups,friends};
}
const seqs=result=>result.messages.map(m=>m.seq);

test('global search pages by time, canonical room and local sequence, including backfilled ties',async t=>{
  const {db,add,box}=workspace(t),expected=[];
  for(const key of [dm,room,other])for(let i=1;i<=32;i++){
    const time=start+(i%3)*100;
    add(i,{room:key,body:'Ｑｘ 纸模型',time,legacy:i%2===0});
    expected.push({room:key,seq:i,at:time});
  }
  expected.sort((a,b)=>b.at-a.at||b.room.localeCompare(a.room)||b.seq-a.seq);
  let cursor={};
  const seen=[];
  for(let i=0;i<5;i++){
    const page=await box.search({q:'  qX ',...cursor});
    assert.equal(page.items.length,i===4?16:20);
    assert.equal(page.more,i<4);assert.equal(page.at,at);
    seen.push(...page.items.map(({room,seq,at})=>({room,seq,at})));
    const last=page.items.at(-1);
    assert(seqs(box.thread({room:last.room,around:last.seq})).includes(last.seq));
    cursor={beforeRoom:last.room,beforeSeq:last.seq};
    if(!i)add(99,{body:'QX 新到的消息',time:at-1});
    assert(!db.isTransaction);
  }
  assert.deepEqual(seen,expected);
});

test('global filters only search rendered text, glosses and safe media descriptions',async t=>{
  const {db,box,add,name,groups,friends}=workspace(t);
  groups.set('11','微缩社');name(peer,'风铃');friends.set(peer,'白桦');
  add(1,{body:'风'.repeat(300)+' ＱＸ 纸船',time:start-1});
  add(2,{room:dm,body:'qx 纸船',time:start});
  add(3,{body:'',media:[{kind:'image',summary:'QX 模型',key:'never-ref',url:'never-link'}]});
  add(4,{mine:true,body:'never-annotation',legacy:true,
    media:[{kind:'audio',japanese:'おやすみ。',chinese:'晚安。',url:'never-url'}]});
  add(5,{body:'never-hidden https://invalid.local'});
  add(6,{body:'',media:[{kind:'file',summary:'never-summary'}]});
  add(7,{body:'',media:[{kind:'voice',japanese:'never-voice'}]});
  const find=async (q,filters={})=>(await box.search({q,...filters})).items;
  assert.deepEqual(await find('never'),[]);
  const hits=await find('qx');
  assert.deepEqual(hits.map(x=>x.seq),[3,2,1]);
  assert.deepEqual(hits[0],{room,at:start+3,type:'group',name:'微缩社',author:'风铃',mine:false,seq:3,snippet:'QX 模型'});
  assert.deepEqual(hits[1],{room:dm,at:start,type:'private',name:'白桦',author:'白桦',mine:false,seq:2,snippet:'qx 纸船'});
  assert(hits[2].snippet.startsWith('…')&&hits[2].snippet.includes('QX')&&hits[2].snippet.length<115);
  assert.deepEqual(await find('qx',{kind:'image'}),[hits[0]]);
  assert.deepEqual(await find('qx',{kind:'text',type:'group'}),[hits[2]]);
  assert.deepEqual(await find('qx',{day:'2026-05-08'}),[hits[2]]);
  assert.deepEqual(await find('qx',{day:'2026-05-09',type:'private'}),[hits[1]]);
  const japanese=await find('やすみ',{kind:'audio'});
  assert.equal(japanese[0].snippet,'おやすみ。');assert.equal(japanese[0].author,'蓝鲸');
  assert.equal((await find('晚安',{kind:'mine'}))[0].seq,4);
  assert.deepEqual(await find('晚安',{kind:'text'}),[]);
  assert(!db.isTransaction);
});

test('cross-room search rejects invalid selectors and obsolete or unrelated cursors',async t=>{
  const {db,add,box}=workspace(t);
  add(1);add(2,{room:dm});
  const cursor={q:'模型',beforeRoom:dm,beforeSeq:2};
  for(const value of [null,[],{},'x',{q:''},{q:'  '},{q:'猫'.repeat(101)},{q:'\0'},{q:1},{q:'x',room},
    {q:'x',type:'allrooms'},{q:'x',kind:'video'},{q:'x',day:'2026-02-29'},{q:'x',beforeRoom:dm},
    {q:'x',beforeSeq:1},{...cursor,beforeSeq:-1},{...cursor,beforeRoom:'group:011'}])
    await assert.rejects(box.search(value));
  for(const filter of [{type:'group'},{q:'别的内容'},{day:'2026-05-10'},{kind:'image'},{beforeRoom:room}])
    await assert.rejects(box.search({...cursor,...filter}),{code:'missing'});
  assert.deepEqual((await box.search(cursor)).items.map(x=>x.seq),[1]);
  db.prepare('INSERT INTO retractions VALUES(?,?,?)').run(dm,'2',at);
  await assert.rejects(box.search(cursor),{code:'missing'});
  assert.throws(()=>box.thread({room:dm,around:2}));
  assert(!db.isTransaction);
});

test('a long search yields without a transaction and rechecks a hit recalled during the scan',async t=>{
  const {db,add,box}=workspace(t);
  for(let i=1;i<=620;i++)add(i,{body:i===620?'开船':'今天'});
  const query=box.search({q:'开船'});
  assert(!db.isTransaction);
  db.prepare('INSERT INTO retractions VALUES(?,?,?)').run(room,'620',at);
  await assert.rejects(query,{code:'missing'});
  assert.deepEqual((await box.search({q:'开船'})).items,[]);
  let online=true;
  const stop=box.search({q:'没有这句话'},()=>online);
  online=false;
  await assert.rejects(stop,{code:'busy'});
  db.exec('BEGIN');
  await assert.rejects(box.search({q:'今天'}));
  assert(db.isTransaction);db.exec('ROLLBACK');
});

test('conversation names, unread and members reflect current visible rows in exactly one room',t=>{
  const {db,box,add,name,person,seen,mode,groups,friends}=workspace(t);
  person(peer,'全局名');
  person('104','飞鸟',{friend:true});
  name(peer,'甲群旧称',room,start-2);name(peer,'甲群昵称');
  name(peer,'乙群昵称',other);name(peer,'旧备注',dm);name(peer,'未来昵称',room,at+5);
  groups.set('11','纸艺小组');friends.set(peer,'小雨');
  add(1,{room:dm});add(2,{room:dm,mine:true,sender:'self',legacy:true});
  add(1,{room:other});add(2,{legacy:true});add(3,{mine:true});
  add(4,{sender:'104'});add(5);add(6,{time:start-300,legacy:true});
  mode.set(room,'mention');seen.set(room,4);
  db.exec('PRAGMA query_only=ON');
  const list=box.rooms();
  assert.equal(list.at,at);
  assert.deepEqual(list.rooms.map(r=>r.room),[room,dm,other]);
  assert.deepEqual(list.rooms[0],{room,type:'group',number:'11',name:'纸艺小组',at:start+5,count:5,
    mine:1,unread:1,last:'甲群昵称 · 纸模型 5',seq:6,mode:'mention'});
  assert.equal(box.label(dm),'小雨');
  assert.equal(box.label(other),'12');
  assert.equal(box.person(room,peer),'甲群昵称');
  assert.equal(box.person(other,peer),'乙群昵称');
  assert.equal(box.person(dm,peer),'小雨');
  assert.equal(box.person(other,'104'),'');
  assert.equal(box.person(room,me),'');
  assert.deepEqual(box.members(room),[
    {person:peer,name:'甲群昵称',at:start+5,count:3,friend:true},
    {person:'104',name:'飞鸟',at:start+4,count:1,friend:true}]);
  assert.deepEqual(box.members(dm),[{person:peer,name:'小雨',at:start+1,count:1,friend:true}]);
  friends.clear();assert.equal(box.label(dm),'旧备注');
  groups.clear();assert.equal(box.label(room),'11');
  mode.set(room,'paused');seen.set(room,6);
  const now=box.rooms().rooms[0];
  assert.equal(now.unread,0);assert.equal(now.mode,'paused');
  const latest=box.thread({room:dm}).messages[1];
  assert.equal(latest.name,'蓝鲸');assert.equal(latest.sender,me);assert(latest.legacy&&latest.mine);
  assert.equal(db.isTransaction,false);
});

test('authorization is rechecked in all projections, including deleted profiles, invalid private senders and recalls',async t=>{
  const {db,prefs,add,box,person,name}=workspace(t);
  person('104','不公开',{profile:{deleted:true}});
  person('105','黑名单');
  name('105','私聊别名','private:105');
  const secret={body:'不可见'};
  add(1);add(2,{...secret,sender:'104'});add(3,{...secret,sender:'105'});
  add(4,{...secret,kind:'recalled'});add(5,{hidden:true});add(6,secret);
  add(7,secret);add(8,{...secret,time:at+1});
  add(9,{...secret,sender:'其他'});
  add(10,{...secret,mine:true,sender:'105'});add(11,{...secret,sender:me});
  add(12,{...secret,sender:'106'});add(13,{...secret,kind:'unknown'});
  add(14,{...secret,mine:true,sender:'',time:start-10});
  add(15,{...secret,room:'private:105',mine:true});
  add(16,{...secret,room:'private:104',mine:true});
  add(17,{...secret,room:'private:106',sender:'106'});
  add(18,{...secret,room:'private:102',mine:true});
  add(19,{...secret,room:dm,sender:'101'});
  add(20,{...secret,room:'group:14'});add(21,{...secret,room:other});
  add(22,{...secret,room:'group:13',sender:'104'});
  add(23,{...secret,room:'group:011'});
  db.prepare('INSERT INTO retractions VALUES(?,?,?)').run(room,'6',at-1);
  db.prepare('INSERT INTO exclusions VALUES(?,?),(?,?)').run(start+6,start+7,start-11,start-10);
  setProperty(db,'policy',{...prefs,groupDeny:['12'],privateDeny:['105'],blocked:['106']});
  assert.deepEqual(box.rooms().rooms.map(r=>r.room),[room]);
  assert.deepEqual(seqs(box.thread({room})),[1]);
  assert.equal(box.members(room).length,1);
  assert.equal(box.rooms().rooms[0].unread,1);
  assert.equal(box.thread({room,q:'不可见'}).messages.length,0);
  assert.deepEqual((await box.search({q:'不可见'})).items,[]);
  assert.deepEqual((await box.search({q:'纸模型'})).items.map(i=>i.seq),[1]);
  for(const id of ['104','105','106'])assert.equal(box.person(room,id),'');
  for(const target of ['private:105','private:104','private:106','private:102',dm,'group:14',other,'group:13','group:011']){
    assert.equal(box.has(target),false);
    assert.equal(box.label(target),'');
    assert.equal(box.person(target,peer),'');
    assert.throws(()=>box.members(target));
    assert.throws(()=>box.thread({room:target}));
  }
  setProperty(db,'policy',{...prefs,groupAllow:[],openGroups:false});
  assert(!box.has(room));assert.throws(()=>box.thread({room}));
  assert.deepEqual((await box.search({q:'纸模型'})).items,[]);
  setProperty(db,'policy',{...prefs,groupAllow:[],openGroups:true});
  assert(box.has(room));assert(box.has('group:14'));
  db.prepare("INSERT INTO service_notes VALUES('runtime:account',?)").run(JSON.stringify({account:'999'}));
  assert.throws(()=>box.rooms());
  assert(!db.isTransaction);
});

test('same-room quotes cannot bring back recalled, excluded, blocked or ambiguous records',t=>{
  const {db,add,box,prefs}=workspace(t);
  add(1,{ref:'30',body:'看星星'});add(1,{room:other,ref:'30',body:'来自其他群'});
  add(2,{reply:'30',body:'好呀',mine:true});
  add(3,{reply:'30',body:'[引用#30·有人:原文不再展示] 可以',legacy:true});
  add(4,{reply:'31',body:'[引用#31·有人:另一段文字] 收到',legacy:true});
  add(5,{ref:'31',body:'未来消息'});
  assert.deepEqual(box.thread({room}).messages[1].reply,{seq:1,name:peer,text:'看星星'});
  assert(!box.thread({room}).messages[3].reply);
  assert.equal(box.thread({room}).messages[2].text,'可以');
  assert(!JSON.stringify(box.thread({room})).includes('来自其他群'));
  add(6,{ref:'30',body:'旧引用重复'});
  assert(!box.thread({room}).messages[1].reply);
  db.prepare('INSERT INTO retractions VALUES(?,?,?)').run(room,'30',at-1);
  assert.doesNotMatch(JSON.stringify(box.thread({room})),/原文不再展示|另一段文字|看星星|旧引用重复/);
  add(7,{sender:'105',body:'屏蔽前'});add(8,{reply:'7'});
  add(9,{sender:'104',body:'排除前'});add(10,{reply:'9'});
  setProperty(db,'policy',{...prefs,blocked:['105']});
  db.prepare('INSERT INTO exclusions VALUES(?,?)').run(start+8,start+9);
  const all=box.thread({room});
  assert(!all.messages.some(m=>m.reply));
  assert.doesNotMatch(JSON.stringify(all),/屏蔽前|排除前/);
});

test('chronological paging and around navigation handle imported sequence gaps, ties and backfills',t=>{
  const {box,add,db}=workspace(t);
  const rows=[];
  for(let i=1;i<=114;i++){
    const seq=i*2,time=start+Math.floor((i*29)%113/2);
    add(seq,{time,legacy:true});rows.push({seq,time});
  }
  const ids=rows.sort((a,b)=>a.time-b.time||a.seq-b.seq).map(r=>r.seq);
  const newest=box.thread({room});
  assert.deepEqual(seqs(newest),ids.slice(-40));
  assert.equal(newest.before,ids.at(-40));
  add(239);
  const previous=box.thread({room,before:newest.before});
  const earliest=box.thread({room,before:previous.before});
  assert.deepEqual([...seqs(earliest),...seqs(previous),...seqs(newest)],ids);
  assert(!earliest.more);assert.equal(earliest.before,null);
  assert.deepEqual(seqs(box.thread({room,around:ids[50]})),ids.slice(30,70));
  assert.deepEqual(seqs(box.thread({room,around:ids[0]})),ids.slice(0,40));
  assert.deepEqual(seqs(box.thread({room,around:239})),[...ids.slice(-39),239]);
  db.prepare('INSERT INTO retractions VALUES(?,?,?)').run(room,String(newest.before),at);
  assert.throws(()=>box.thread({room,before:newest.before}));
  assert.throws(()=>box.thread({room,around:newest.before}));
});

test('text, date, sender and attachment filters operate on projected content only',t=>{
  const {box,add}=workspace(t);
  add(1,{time:start-1,body:'船尾'});
  add(2,{time:start,body:'帆船 PT'});
  add(3,{body:'船头',sender:'104',media:[{kind:'image',summary:'[飞船]',key:'raw-hidden'}]});
  add(4,{time:start+DAY-1,body:'星船',sender:'104'});
  add(5,{time:start+DAY,body:'飞船',sender:'104'});
  add(6,{body:'晚安',mine:true,media:[{kind:'audio',japanese:'おやすみ。'}]});
  add(7,{body:'船帆',sender:'104',media:[{kind:'image'}]});
  add(8,{body:'100%_OK'});
  const find=o=>seqs(box.thread({room,...o}));
  assert.deepEqual(find({day:'2026-05-09',person:'104',q:'船',kind:'text'}),[4]);
  assert.deepEqual(find({kind:'image',day:'2026-05-09',q:'船'}),[3,7]);
  assert.deepEqual(find({kind:'image',q:'飞船'}),[3]);
  assert.deepEqual(find({q:'ｐt'}),[2]);
  assert.deepEqual(find({kind:'mine',person:me}),[6]);
  assert.deepEqual(find({kind:'audio',q:'やすみ'}),[6]);
  assert.deepEqual(find({kind:'text',q:'%_'}),[8]);
  assert.deepEqual(find({day:'2026-05-08'}),[1]);
  assert.deepEqual(find({day:'2026-05-10'}),[5]);
  assert.deepEqual(find({day:'',q:'raw-hidden',person:'',kind:'all'}),[]);
  assert.throws(()=>find({around:3,kind:'text'}));
  assert.throws(()=>find({around:3,person:peer}));
  assert.throws(()=>find({around:3,day:'2026-05-10'}));
});

test('credentials, raw media, corrupt fields and legacy speech annotations stay out of results and matching',t=>{
  const {box,add,name,groups,person}=workspace(t);
  groups.set('11','https://invalid.example');
  person(peer,'密码:never-name');
  name(peer,'[CQ:image,file=private]');
  const lines=['Bearer never-code','密 钥 ：never-value','access_token=never-token','[CQ:image,file=never-file]',
    '看图 https://never-host','data:image/png;base64,never-inline','abcDEF'.repeat(8),'ｗｗｗ．never-link'];
  for(const [i,body] of lines.entries())add(i+1,{body});
  add(10,{body:'这张纸',media:[{kind:'image',summary:'file:///never-open',key:'never-key',file:'never-file',
    url:'never-url',data:'never-data'},{kind:'file',summary:'图片/never-open'},{kind:'never-kind'}]});
  add(11,{body:'[语音2秒·我（12）never-line:おやすみ。]',legacy:true,mine:true,
    media:[{kind:'audio',japanese:'おやすみ。',chinese:'晚安。',url:'never-file'}]});
  add(12,{body:'never-annotation',legacy:true,mine:true,media:[{kind:'audio',japanese:'never-jp'}]});
  add(13,{body:'',media:[{kind:'audio',japanese:'never-input',summary:'token=never-id'}]});
  const view=box.thread({room});
  assert.doesNotMatch(JSON.stringify([view,box.members(room),box.rooms()]),/never|invalid\.example|abcDEF|CQ:/i);
  assert.equal(box.label(room),'11');assert.equal(box.person(room,peer),peer);
  assert.equal(view.messages.at(-3).text,'晚安。');
  assert.equal(view.messages.at(-3).media[0].japanese,'おやすみ。');
  assert.equal(view.messages.at(-2).text,'');
  assert.deepEqual(view.messages.at(-4).media,[{kind:'image',summary:'[图片]'},{kind:'file',summary:'[文件]'}]);
  assert.deepEqual(seqs(box.thread({room,q:'never'})),[]);
  assert.deepEqual(seqs(box.thread({room,q:'abcDEF'})),[]);
});

test('decisions are linked by account, room, type and message id, never time alone',t=>{
  const {box,db,add}=workspace(t);
  const entry=db.prepare('INSERT INTO ledger VALUES(?,?,?,?,?,?,?,?)');
  const key=(seq,kind='message',scope=room)=>fingerprint(['onebot11',me,scope,kind,String(seq)]);
  add(1);add(2,{mine:true});add(3,{mine:true});add(4,{kind:'poke'});add(5,{legacy:true});
  add(6);add(7);
  entry.run(key(1),room,start,'sent','addressed','text','2',at);
  entry.run(key(1,'message',other),other,start,'ignored','listen',null,null,at);
  entry.run('operator',room,start,'sent','manual','manual','3',at);
  entry.run(key(4,'poke'),room,start,'ignored','poke-off',null,null,at);
  entry.run(key(5),room,start,'ignored','listen',null,null,at);
  entry.run(key(6),room,start,'ignored','secrets-go-here','never-return','opaque',at);
  entry.run(key(7),other,start,'sent','manual','manual','7',at);
  const list=box.thread({room}).messages;
  assert.deepEqual(list[0].decision,{state:'sent',reason:'addressed',chosen:'text'});
  assert.equal(list[2].decision.chosen,'manual');
  assert.equal(list[3].decision.reason,'poke-off');
  assert(!list[4].decision);assert(!list[6].decision);
  assert.deepEqual(list[5].decision,{state:'ignored',reason:'other',chosen:null});
  assert.doesNotMatch(JSON.stringify(list),/opaque|secrets-go-here|never-return|operator/);
});

test('invalid input fails before a query can expand its scope',t=>{
  const {box,db,add}=workspace(t);
  add(1);
  const bad=[{room:null},{room:'group:011'},{room:'group:11:3'},{room:'group:0'},{room:'owner:11'},
    {room:'group:11\n'},{room:'group:9999'},{room:11},{person:103},{person:'03'},{person:'104 OR 1'},
    {before:0},{before:-1},{before:'1'},{around:null},{around:1,before:1},{around:2},{around:1.1},
    {day:1},{day:'2026-02-29'},{day:'2026-05-3'},{kind:'voice'},{kind:'toString'},{kind:false},
    {q:'x'.repeat(101)},{q:'\0'},{q:'\ud800'},{q:2},{offset:0},{extra:'oops'}];
  for(const patch of bad)assert.throws(()=>box.thread({room,...patch}));
  for(const input of [null,undefined,{},[],Object.create({room})])assert.throws(()=>box.thread(input));
  assert.equal(db.isTransaction,false);
  assert.throws(()=>createInbox(db,{selfId:'0002'}));
  db.exec('BEGIN');
  assert.deepEqual(seqs(box.thread({room})),[1]);
  assert.throws(()=>box.thread({room,around:9}));
  assert(db.isTransaction);db.exec('ROLLBACK');
});

test('large messages fit in the private transport envelope without breaking the page boundary',t=>{
  const {box,add}=workspace(t);
  const body='🚲'.repeat(8192);
  for(let i=1;i<=42;i++)add(i,{body});
  const first=box.thread({room});
  assert(Buffer.byteLength(JSON.stringify(first))<960*1024);
  assert(first.more&&first.messages.length>1&&first.messages.length<40);
  for(const row of first.messages)assert.equal(row.text,body);
  const second=box.thread({room,before:first.before});
  assert.deepEqual([...seqs(second),...seqs(first)],Array.from({length:42},(_,i)=>i+1));
});

test('same-room labels never fall back to private remarks and historical backfills do not raise unread badges',t=>{
  const {box,db,add,friends}=workspace(t);
  friends.set(peer,'仅限私聊备注');
  add(1,{room:dm});
  add(1);add(2);add(3,{time:start-100});add(4,{sender:'105'});
  const ledger=db.prepare("INSERT INTO ledger VALUES(?,?,?,'ignored','history',NULL,NULL,?)");
  ledger.run(fingerprint(['onebot11',me,room,'message','3']),room,at,at);
  ledger.run(fingerprint(['onebot11',me,other,'message','2']),other,at,at);
  assert.equal(box.label(dm),'仅限私聊备注');
  assert.equal(box.person(room,peer),peer);
  assert.doesNotMatch(JSON.stringify(box.thread({room})),/仅限私聊备注/);
  const group=box.rooms().rooms.find(item=>item.room===room);
  assert.equal(group.unread,3);assert.equal(group.count,4);
  const first=box.thread({room}).messages[0];
  assert.equal(first.decision.reason,'history');
  db.prepare("INSERT INTO names VALUES(?,?,?,?)").run(room,peer,'当前群名片',start+10);
  assert.equal(box.person(room,peer),'当前群名片');
});

test('an absent, cleared or malformed name must not double as an access code or raw media locator',t=>{
  const {box,add,name}=workspace(t);
  const mock=Array(5).fill('BCDE2').join(' ');
  name(peer,mock);
  add(1,{body:mock});
  add(2,{body:'正文',media:[{kind:'image',summary:'a.jpg'},{kind:'file',summary:'raw.bin'}]});
  add(3,{body:'另一个片段',media:[{kind:'video',summary:'C:\\temp\\movie.bin'}]});
  add(4,{sender:'109\0extra',body:'不可见'});
  const view=box.thread({room});
  assert.equal(box.person(room,peer),peer);
  assert.doesNotMatch(JSON.stringify(view),/BCDE2|a\.jpg|raw\.bin|movie\.bin|不可见/);
  assert.equal(view.messages[0].text,'〔已隐藏〕');
  assert.deepEqual(seqs(view),[1,2,3]);
  assert.deepEqual(seqs(box.thread({room,q:'BCDE2'})),[]);
});

test('QQ labels are searchable only where the corresponding face is visible, without any database mutation',async t=>{
  const {db,add}=workspace(t);
  const face={kind:'face',face:'7'};
  const box=createInbox(db,{selfId:me,clock:()=>at,faceName:id=>id==='7'?'捂脸':'https://example.invalid'});
  add(1,{body:'',media:[face]});
  add(2,{body:'',media:[{...face,face:'1'}],reply:'1'});
  add(3,{body:'',media:[face]});
  db.prepare('INSERT INTO retractions VALUES(?,?,?)').run(room,'3',at);
  add(4,{body:'',media:[face],room:other,legacy:true});
  const changes=db.prepare('SELECT total_changes() n').get().n;
  const result=box.thread({room});
  assert.deepEqual(result.messages.map(m=>m.media[0].summary),['[捂脸]','[表情]']);
  assert.equal(result.messages[1].reply.text,'[捂脸]');
  assert.deepEqual((await box.search({q:'捂脸'})).items.map(m=>m.seq),[4,1]);
  assert.deepEqual(seqs(box.thread({room,q:'捂脸'})),[1]);
  assert.equal((await box.search({q:'example'})).items.length,0);
  assert.equal(db.prepare('SELECT total_changes() n').get().n,changes);
});
