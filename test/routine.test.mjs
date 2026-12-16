import test from 'node:test';
import assert from 'node:assert/strict';
import { open, property, setProperty } from '../src/storage.mjs';
import { planReminder, cancelReminder, takeDue, finishReminder, advanceHome } from '../src/routine/index.mjs';

const minute = 60_000;
const now = Date.parse('2026-05-20T14:58:00Z');
const due = now+minute;
const access = {owner:'1',privateAllow:['2'],groupAllow:['7','8'],proactive:false};
const user = {room:'private:2',person:'2',key:'request',text:'关窗',now,due};
const group = {...user,room:'group:7',text:'带伞'};
function setup(t,p=access) {
  const db = open(':memory:',{create:true});
  t.after(()=>db.close());
  if (p) setProperty(db,'policy',p);
  return db;
}
const lookup = (db,task) => db.prepare('SELECT * FROM schedule WHERE task=?').get(task);

test('routine requires explicit scope grants even when ordinary chat is open',t=>{
  const db=setup(t,null);
  assert.throws(()=>planReminder(db,user),/permitted/);
  setProperty(db,'policy',{openPrivate:true,openGroups:true});
  for (const plan of [user,group]) assert.throws(()=>planReminder(db,plan),/permitted/);
  setProperty(db,'policy',access);
  assert.throws(()=>planReminder(db,{...user,person:'1'}),/scope/);
  assert.throws(()=>planReminder(db,{...group,room:'other:7'}),/scope/);
  assert.throws(()=>planReminder(db,{...group,room:'group:9'}),/permitted/);
  assert.equal(planReminder(db,{...user,person:1,room:'private:1'}).created,true);
});

test('routine applies private, group and user deny lists to explicit reminders',t=>{
  const db=setup(t);
  for (const deny of [{blocked:['2']},{privateDeny:['2']}]) {
    setProperty(db,'policy',{...access,...deny});
    for (const plan of [user,group]) assert.throws(()=>planReminder(db,plan),/permitted/);
  }
  setProperty(db,'policy',{...access,groupDeny:['7']});
  assert.throws(()=>planReminder(db,group),/permitted/);
  assert.equal(planReminder(db,user).created,true);
});

test('routine keys are stable within exactly one room and sender, with no replacement',t=>{
  const db=setup(t);
  const a=planReminder(db,user);
  assert.deepEqual(planReminder(db,{...user,due:due+minute,text:'更换'}),{...a,created:false});
  const row=lookup(db,a.task);
  assert.equal(row.due,due);
  assert.equal(row.text,user.text);
  const b=planReminder(db,group);
  const c=planReminder(db,{...group,person:'3'});
  assert.equal(new Set([a.task,b.task,c.task]).size,3);
  assert.equal(cancelReminder(db,{...group,room:'group:8'}),false);
  assert.equal(cancelReminder(db,{...group,person:'4'}),false);
  assert.equal(cancelReminder(db,group),true);
  assert.equal(cancelReminder(db,group),false);
  assert.equal(lookup(db,b.task).text,'');
  assert.equal(lookup(db,a.task).state,'pending');
  assert.equal(lookup(db,c.task).state,'pending');
  assert.deepEqual(planReminder(db,group),{...b,created:false,state:'cancelled'});
});

test('routine checks revocation inside the claim transaction and allows later cancellation',t=>{
  const db=setup(t);
  const {task}=planReminder(db,user);
  const a=planReminder(db,group);
  const b=planReminder(db,{...user,key:'another'});
  setProperty(db,'policy',{...access,privateDeny:['2']});
  assert.equal(cancelReminder(db,{...user,key:'another'}),true);
  assert.equal(lookup(db,b.task).state,'cancelled');
  assert.deepEqual(takeDue(db,{now:due,limit:1}),[]);
  for (const id of [task,a.task]) {
    assert.equal(lookup(db,id).state,'denied');
    assert.equal(lookup(db,id).text,'');
  }
  setProperty(db,'policy',access);
  assert.deepEqual(takeDue(db,{now:due}),[]);
});

test('routine validates Shanghai wall times independently of server locale',t=>{
  const db=setup(t);
  const {task}=planReminder(db,{...user,due:'2026-05-20 22:59'});
  assert.equal(lookup(db,task).due,due);
  const b=planReminder(db,{...group,due:'2026-05-20T22:59:35'});
  assert.equal(lookup(db,b.task).due,due+35_000);
  for (const value of [now,now-1,NaN,1.5,'22:59','2026-05-20T22:59Z','2027-02-29 12:00','2026-05-22 24:00']) {
    assert.throws(()=>planReminder(db,{...user,key:'other',due:value}));
  }
});

test('routine never takes unsolicited chatter, even when proactive is enabled',t=>{
  const db=setup(t,{...access,proactive:true});
  db.prepare("INSERT INTO schedule VALUES('other','private:2','2','chat',?,'闲聊','pending')").run(now);
  assert.deepEqual(takeDue(db,{now:due+60*minute}),[]);
  assert.equal(lookup(db,'other').state,'pending');
});

test('routine prioritizes private tasks and never converts group events into private ones',t=>{
  const db=setup(t);
  const a=planReminder(db,group);
  const b=planReminder(db,{...user,due:due+minute});
  assert.deepEqual(takeDue(db,{now}),[]);
  assert.deepEqual(takeDue(db,{now:due,limit:0}),[]);
  const first=takeDue(db,{now:due+minute,limit:1});
  assert.deepEqual(first,[{task:b.task,person:user.person,room:user.room,due:due+minute,text:user.text}]);
  const next=takeDue(db,{now:due+minute,limit:1});
  assert.deepEqual(next,[{task:a.task,person:group.person,room:group.room,due,text:group.text}]);
  assert.deepEqual(takeDue(db,{now:due+minute}),[]);
});

test('routine rejects an accidentally reassigned room even if both destinations are authorized',t=>{
  const db=setup(t);
  const {task}=planReminder(db,group);
  db.prepare('UPDATE schedule SET room=? WHERE task=?').run(user.room,task);
  assert.deepEqual(takeDue(db,{now:due}),[]);
  assert.equal(lookup(db,task).state,'denied');
  assert.equal(lookup(db,task).text,'');
});

test('routine scans past a denied batch without returning private text',t=>{
  const db=setup(t);
  for (let i=0;i<70;i++) planReminder(db,{...user,key:String(i)});
  const {task}=planReminder(db,group);
  setProperty(db,'policy',{groupAllow:['7']});
  const ready=takeDue(db,{now:due,limit:1});
  assert.equal(ready.length,1);
  assert.equal(ready[0].task,task);
  assert.equal(db.prepare("SELECT count(*) AS n FROM schedule WHERE state='denied' AND text=''").get().n,70);
});

test('routine rolls back an interrupted claim if nothing has been handed off yet',t=>{
  const db=setup(t);
  const a=planReminder(db,user);
  const b=planReminder(db,group);
  db.exec(`CREATE TRIGGER stop_claim BEFORE UPDATE ON schedule WHEN old.room='group:7'
    BEGIN SELECT RAISE(ABORT,'claim interrupted'); END`);
  assert.throws(()=>takeDue(db,{now:due}),/claim interrupted/);
  assert.equal(lookup(db,a.task).state,'pending');
  assert.equal(lookup(db,a.task).text,user.text);
  assert.equal(lookup(db,b.task).state,'pending');
  assert.equal(db.isTransaction,false);
});

test('routine claims are one-shot through a lost receipt, rejection or duplicate finish',t=>{
  const db=setup(t);
  const a=planReminder(db,user);
  const b=planReminder(db,group);
  const c=planReminder(db,{...user,key:'lost'});
  assert.equal(finishReminder(db,{task:a.task,sent:true}),false);
  assert.equal(takeDue(db,{now:due}).length,3);
  assert.equal(cancelReminder(db,user),false);
  for (const {task} of [a,b,c]) {
    assert.equal(lookup(db,task).state,'taken');
    assert.equal(lookup(db,task).text,'');
  }
  assert.equal(finishReminder(db,{task:a.task,sent:true}),true);
  assert.equal(finishReminder(db,{task:a.task,sent:false}),false);
  assert.equal(finishReminder(db,{task:b.task,sent:false}),true);
  assert.equal(finishReminder(db,{task:b.task,sent:true}),false);
  for (const time of [due+1,now,due+24*60*minute]) assert.deepEqual(takeDue(db,{now:time}),[]);
  assert.equal(lookup(db,a.task).state,'sent');
  assert.equal(lookup(db,b.task).state,'failed');
  assert.equal(lookup(db,c.task).state,'taken');
  assert.equal(planReminder(db,{...user,now:due+1}).created,false);
});

test('routine quiet windows use Shanghai, cover midnight and discard late reminders',t=>{
  const db=setup(t);
  const quiet={from:'23:00',to:'07:00'};
  const a=planReminder(db,{...user,due:due+minute});
  assert.deepEqual(takeDue(db,{now:due+minute,quiet}),[]);
  assert.deepEqual(takeDue(db,{now:due+6*minute,quiet:true}),[]);
  assert.equal(lookup(db,a.task).state,'pending');
  assert.deepEqual(takeDue(db,{now:due+6*minute+1,quiet}),[]);
  assert.equal(lookup(db,a.task).state,'expired');
  assert.equal(lookup(db,a.task).text,'');
  const morning=Date.parse('2026-05-21T07:00:00+08:00');
  const b=planReminder(db,{...group,due:morning-5*minute});
  assert.deepEqual(takeDue(db,{now:morning-1,quiet}),[]);
  assert.equal(takeDue(db,{now:morning,quiet})[0].task,b.task);
});

test('routine rejects malformed input and never embeds a message instruction',t=>{
  const db=setup(t);
  for (const text of [' ','x'.repeat(501),'[CQ:at,qq=all]','a\u0000b','a\u202eb',{},null]) {
    assert.throws(()=>planReminder(db,{...user,text}),/text/);
  }
  for (const key of [null,'',' '.repeat(3),'x'.repeat(257)]) assert.throws(()=>planReminder(db,{...user,key}),/key/);
  for (const limit of [-1,0.5,51]) assert.throws(()=>takeDue(db,{now,limit}),/batch/);
  assert.throws(()=>takeDue(db,{now,quiet:{from:'25:00',to:'02:00'}}),/quiet/);
  assert.throws(()=>finishReminder(db,{task:'bogus',sent:1}),/receipt/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM schedule').get().n,0);
});

test('routine advances a separate Tokyo cabin without modifying the import or scheduling chat',t=>{
  const db=setup(t);
  const cabin={activity:'desk',started:now-1000,ends:now+minute,at:now,paused:false,
    energy:60,hunger:32,cleanliness:75,mood:64,events:6};
  setProperty(db,'cabin',cabin);
  const t1=advanceHome(db,{now:due});
  assert.equal(t1.state.phase,'night');
  assert.equal(t1.state.activity,'sleep');
  assert.ok(t1.events.length>0);
  assert.deepEqual(advanceHome(db,{now:due}),{state:t1.state,events:[]});
  assert.deepEqual(advanceHome(db,{now}),{state:t1.state,events:[]});
  const t2=advanceHome(db,{now:due+30*minute});
  assert.ok(t2.state.energy>t1.state.energy);
  assert.deepEqual(property(db,'cabin'),cabin);
  const current=db.prepare("SELECT value FROM service_notes WHERE key='routine:home'").get();
  assert.deepEqual(JSON.parse(current.value),t2.state);
  assert.equal(db.prepare('SELECT count(*) AS n FROM schedule').get().n,0);
});

test('routine creates a local home on first use and refuses to overwrite corrupted state',t=>{
  const db=setup(t);
  const weather={status:'fresh',at:now,code:61,temperature:12,wind:3,isDay:false};
  assert.deepEqual(advanceHome(db,{now,weather}).state.weather,weather);
  db.exec("UPDATE service_notes SET value='bad' WHERE key='routine:home'");
  assert.throws(()=>advanceHome(db,{now:due}));
  assert.equal(db.prepare("SELECT value FROM service_notes WHERE key='routine:home'").get().value,'bad');
  assert.equal(db.isTransaction,false);
});
