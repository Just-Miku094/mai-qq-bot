// A closed schema is the only path from a private rehearsal to the preview.
// Deliberately does not import the database, bot, migration or transport.
const sections = ['stamp','exclusions','rooms','entries','people','memberships','names','notes','revisions',
  'stickers','voice_calls','decisions','archive'];
const activities = ['desk','sleep','rest','walk','cook','dinner','study','balcony','read','bath','game',
  'music','window','sofa','outside','other'];
const ok = value => { if (!value) throw new Error('Invalid anonymous snapshot'); };
const count = n => ok(Number.isSafeInteger(n) && n>=0 && n<=2_147_483_647);
const timestamp = n => ok(Number.isSafeInteger(n) && n>=0 && n<4102444800000);
const percent = n => ok(Number.isFinite(n) && n>=0 && n<=100);
const flag = b => ok(typeof b==='boolean');
function date(s) {
  ok(typeof s==='string' && /^(19|20)\d\d-\d\d-\d\d$/.test(s) && Number.isFinite(Date.parse(s)));
  ok(new Date(s).toISOString().slice(0,10)===s);
}
function fields(value, names) {
  ok(value && Object.getPrototypeOf(value)===Object.prototype);
  const keys=names.split(' ');
  ok(Object.keys(value).length===keys.length && keys.every(k=>Object.hasOwn(value,k)));
}
function measures(value,names) {
  fields(value,names);
  Object.values(value).forEach(count);
}
const sum=map=>Object.values(map).reduce((a,b)=>a+b,0);
export const MAX_REPORT=2*1024*1024;
export function validateReport(r) {
  const demo=r?.demo===true;
  const running=r?.format===3;
  ok(r?.format===1||r?.format===2||running&&!demo);
  fields(r,'format at totals notes state activity peers rooms sessions cabin byCategory verification preferences integrations'+
    (r.format>=2?' readiness':'')+(running?' operation':'')+(demo?' demo':''));
  timestamp(r.at);
  const {totals:t,verification:v,preferences:p}=r;
  measures(t,'events people rooms notes memories versions stickers hiddenStickers aliases edges recalled excluded exclusions decisions selected archives ackRequired');
  measures(r.notes,'fact episode preference profile rule project commitment impression'+(r.notes?.other>0?' other':''));
  measures(r.state,'active review archive'+(running?' withdrawn':''));
  measures(r.peers,'single repeat steady close');
  measures(r.sessions,'group private');
  measures(r.byCategory,'relationship_states turns thread_checkpoints outbox effects incidents sticker_observations incoming_friend_requests social-topology.ownMoments life-feed.candidates');
  ok(t.excluded>=t.recalled && t.excluded<=t.events && t.hiddenStickers<=t.stickers && t.selected<=t.decisions);
  ok(sum(r.peers)===t.people && sum(r.sessions)===t.rooms && sum(r.state)===t.notes && t.memories+r.notes.impression===t.notes);
  ok(sum(r.notes)===t.notes && sum(r.byCategory)<=t.archives && t.ackRequired<=r.byCategory.outbox);
  if(running){
    const o=r.operation;
    fields(o,'migrated prepared indexed received sent voices held');
    timestamp(o.migrated);timestamp(o.prepared);
    [o.indexed,o.received,o.sent,o.voices,o.held].forEach(count);
    ok(o.migrated>0&&o.migrated<=o.prepared+5000&&o.migrated<=r.at&&o.prepared<=r.at&&
      o.sent+o.held<=o.received&&o.voices<=o.sent&&o.indexed<=r.state.active&&t.ackRequired===0);
  }
  if(r.format>=2){
    const q=r.readiness;
    fields(q,'trends stickerFiles voiceHour fishHold timeGuard budgetGuard');
    measures(q.trends,'up down steady unknown');
    ok(sum(q.trends)<=t.events-t.excluded);
    // A sealed import has no sticker binaries or outbound work.
    count(q.stickerFiles);
    ok(running?q.stickerFiles<=t.stickers:q.stickerFiles===0);
    count(q.voiceHour);
    [q.fishHold,q.timeGuard,q.budgetGuard].forEach(flag);
  }
  fields(r.activity,'days kinds');
  const {days,kinds}=r.activity;
  measures(kinds,'text image voice other');
  ok(Array.isArray(days)&&days.length===7);
  let weekly=0;
  for(const [i,day] of days.entries()){
    fields(day,'date inbound outbound images voice');
    date(day.date);
    const stamp=new Date(r.at+(8-24*(6-i))*3_600_000).toISOString().slice(0,10);
    ok(day.date===stamp);
    [day.inbound,day.outbound,day.images,day.voice].forEach(count);
    ok(day.voice<=day.outbound && day.images<=day.inbound+day.outbound);
    weekly+=day.inbound+day.outbound;
  }
  ok(sum(kinds)===weekly && weekly<=t.events-t.excluded);
  ok(Array.isArray(r.rooms) && r.rooms.length<=t.rooms);
  let visible=0;
  for(const [i,item] of r.rooms.entries()){
    fields(item,'type number messages lastDay outbound');
    ok((item.type==='private'||item.type==='group') && item.number===i+1);
    date(item.lastDay);
    count(item.messages);count(item.outbound);
    ok(item.outbound<=item.messages);
    visible+=item.messages;
  }
  ok(visible===t.events-t.excluded);
  if(r.cabin!==null){
    const c=r.cabin;
    fields(c,'activity energy hunger cleanliness mood paused events at');
    ok(activities.includes(c.activity));
    [c.energy,c.hunger,c.cleanliness,c.mood].forEach(percent);
    flag(c.paused);count(c.events);timestamp(c.at);
  }
  fields(v,'sources checks indexMatches indexCount indexDrift rebuilt indexed results provenance references');
  count(v.references);
  ok(v.references<=64);
  measures(v.provenance,'missing conflict excluded archivedMissing corroborated archivedMatched');
  const {missing,conflict,excluded,archivedMissing,corroborated,archivedMatched}=v.provenance;
  ok(running?missing+conflict+excluded+archivedMissing+archivedMatched<=t.notes:
    missing+conflict+excluded<=r.state.review && archivedMissing+archivedMatched<=r.state.archive);
  ok((v.references>0||corroborated+archivedMatched===0)&&corroborated+archivedMatched<=t.memories);
  ok(v.sources===7 && v.rebuilt===true && v.checks===sections.length);
  flag(v.indexMatches);
  [v.indexCount,v.indexDrift,v.indexed].forEach(count);
  ok(v.indexMatches===(v.indexDrift===0) && v.indexed<=(running?t.notes:r.state.active));
  ok(Array.isArray(v.results) && v.results.length===v.checks);
  const expected={entries:t.events,rooms:t.rooms,people:t.people,notes:t.notes,stickers:t.stickers,exclusions:t.exclusions,
    revisions:t.versions,memberships:t.edges,names:t.aliases,decisions:t.decisions,archive:t.archives};
  for(const [i,res] of v.results.entries()){
    fields(res,'section source target');
    ok(res.section===sections[i] && res.source===res.target);
    count(res.source);
    if(Object.hasOwn(expected,res.section)){
      if(running&&['entries','rooms','people','notes','stickers','memberships','names','decisions','revisions'].includes(res.section))
        ok(res.target<=expected[res.section]);
      else ok(res.target===expected[res.section]);
    }
    if(r.format===2&&res.section==='voice_calls')ok(r.readiness.voiceHour<=res.target);
  }
  fields(p,'wake cooldown speechHour speechRoom collectHour collectDay collectRoom minSightings speech collect hasPersona hold privateSource');
  [p.wake,p.cooldown,p.speechHour,p.speechRoom,p.collectHour,p.collectDay,p.collectRoom,p.minSightings].forEach(count);
  percent(p.wake);
  [p.speech,p.collect,p.hasPersona,p.hold,p.privateSource].forEach(flag);
  fields(r.integrations,'qq model fish send');
  ok(Object.values(r.integrations).every(x=>x===false));
  return r;
}
export function decodeReport(bytes) {
  ok(bytes?.length>0 && bytes.length<=MAX_REPORT);
  try {return validateReport(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)));}
  catch {throw new Error('Invalid anonymous snapshot');}
}
