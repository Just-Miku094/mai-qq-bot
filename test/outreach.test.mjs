import test from 'node:test';
import assert from 'node:assert/strict';
import {open,setProperty,size} from '../src/storage.mjs';
import {HOUR,DAY} from '../src/foundation.mjs';
import {outreachSettings,outreachStatus} from '../src/routine/outreach.mjs';
import {stopService} from '../src/limits.mjs';

const initial=Date.UTC(2026,1,7,0);
const when=initial+4*HOUR;
const policy={owner:'10',groupAllow:['12'],privateAllow:['11'],openPrivate:true,proactive:true};
const config={enabled:true,privateEnabled:true,groupEnabled:false,probability:1,activeHours:{windows:[{start:'10:30',end:'22:30'}]}};
function set(t,settings=config){
  const db=open(':memory:',{create:true});
  t.after(()=>db.close());
  setProperty(db,'policy',policy);setProperty(db,'outreach',outreachSettings(settings));
  db.exec("INSERT INTO rooms VALUES('private:10','private')");
  db.prepare("INSERT INTO entries VALUES('private:10',1,'one',?,'10',0,'message','test','[]',NULL,0,1)").run(initial);
  const inspect=(opts={})=>outreachStatus(db,{room:'private:10',now:when,optedIn:true,...opts});
  return {db,inspect};
}
test('advice is stable per opportunity, only for opted-in private rooms and cannot create work',t=>{
  const {db,inspect}=set(t);
  const first=inspect();
  assert.equal(first.candidate,true);
  for(let n=0;n<100;n++)assert.deepEqual(inspect({now:when+n}),first);
  for(const options of [{room:'group:12'},{room:'private:99'},{optedIn:false},{room:'invalid'}])
    assert.equal(inspect(options).reason,'consent');
  for(const table of ['ledger','schedule','service_notes','decisions'])assert.equal(size(db,'SELECT count(*) FROM '+table),0);
  db.exec('UPDATE entries SET mine=1');
  assert.equal(inspect().reason,'unanswered');
});
test('never recommend after an expiry, exclusion, service hold, quiet period or missing configuration',t=>{
  const {db,inspect}=set(t);
  assert.equal(inspect({now:initial+2.75*HOUR}).reason,'recent');
  assert.equal(inspect({now:initial+15*HOUR}).reason,'outside-hours');
  assert.equal(inspect({now:when+8*DAY}).reason,'stale');
  assert.equal(inspect({quiet:true}).reason,'paused');
  db.prepare('INSERT INTO exclusions VALUES(?,?)').run(initial-1,initial);
  assert.equal(inspect().reason,'unavailable');
  stopService(db,'gemini',{code:'denied'},initial);
  assert.equal(inspect().reason,'paused');
  setProperty(db,'outreach',outreachSettings(null));
  assert.equal(inspect().reason,'off');
});
test('invalid or ambiguous windows cannot expand activity',t=>{
  const {inspect}=set(t,{...config,activeHours:{windows:[{start:'26:00',end:'04:00'},{start:'00:00',end:'00:00'}]}});
  assert.equal(inspect().reason,'outside-hours');
  assert.equal(set(t,{...config,probability:0}).inspect().reason,'sample');
});
