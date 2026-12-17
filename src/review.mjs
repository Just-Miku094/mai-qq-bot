import { createHash } from 'node:crypto';
import { check, day, DAY, HOUR, CHINA, parse, list } from './foundation.mjs';
import { property, size, verifyStorage, exclusions, writableRuntime } from './storage.mjs';
import { suspended } from './limits.mjs';
import { checkSearch } from './search.mjs';
import { activityBuckets } from './social/privacy.mjs';

export const imported = ['stamp','exclusions','rooms','entries','people','memberships','names','notes','revisions',
  'stickers','voice_calls','decisions','archive'];
export const hasher = () => createHash('sha256');
export const feed = (hash, row) => hash.update(JSON.stringify(row)).update('\n');
export function replayTable(db,section){
  check(imported.includes(section),'Unexpected section');
  const rows=db.prepare('SELECT * FROM '+section+' ORDER BY rowid').iterate();
  let count=0;
  const hash=hasher();
  for(const r of rows){feed(hash,Object.values(r));count++;}
  return {count,hash:hash.digest('hex')};
}
export function verifyImport(db){
  verifyStorage(db);
  const sums=db.prepare('SELECT * FROM checks ORDER BY rowid').all();
  check(sums.length===imported.length,'Incomplete coverage');
  for(const s of sums) {
    const now=replayTable(db,s.section);
    check(now.count===s.source_total && now.count===s.destination_total &&
     now.hash===s.source_digest && now.hash===s.destination_digest,'Verification failed: '+s.section);
  }
  for(const table of ['ledger','schedule','sightings','visuals','holds','preferences','clip_store','library_changes','service_notes','retractions']){
    check(size(db,'SELECT count(*) FROM '+table)===0,'Staged migration contains active work');
  }
  check(!size(db,"SELECT count(*) FROM entries WHERE legacy<>1 OR (kind='recalled' AND hidden=0)"),'Recall guard failed');
  check(!size(db,'SELECT count(*) FROM entries e JOIN exclusions x ON e.happened>x.after_ms AND e.happened<=x.through_ms WHERE e.hidden=0'),'History interval breach');
  check(!size(db,"SELECT count(*) FROM notes WHERE state='active' AND room NOT IN (SELECT room FROM rooms)"),'Scope review required');
  checkSearch(db);
  return sums.length;
}

const amount=(db,from,...args)=>size(db,'SELECT count(*) FROM '+from,...args);
function aggregate(db,at) {
  const start=Math.floor((at+CHINA)/DAY)*DAY-CHINA-6*DAY;
  const days=Array.from({length:7},(_,i)=>({date:day(start+i*DAY),inbound:0,outbound:0,images:0,voice:0}));
  const kinds={text:0,image:0,voice:0,other:0};
  for(const r of db.prepare('SELECT happened,mine,media FROM entries WHERE hidden=0 AND happened BETWEEN ? AND ?').iterate(start,at)) {
    const entry=days[Math.floor((r.happened-start)/DAY)];
    if(!entry)continue;
    entry[r.mine?'outbound':'inbound']++;
    const formats=list(parse(r.media)).map(m=>m.kind);
    const image=formats.includes('image');
    const sound=formats.some(k=>['record','audio','voice'].includes(k));
    if(image)entry.images++;
    if(sound&&r.mine)entry.voice++;
    kinds[sound?'voice':image?'image':formats.length?'other':'text']++;
  }
  return {days,kinds};
}

export function overview(db,{format=2}={}){
  check(format===1||format===2,'Unknown report version');
  const count=verifyImport(db);
  return summarize(db,format,count,property(db,'at'));
}

// Keep the original thirteen migration results intact. Read the current
// projection in a single read-only transaction, never recertify mutable rows.
export function operatingOverview(db,{at,prepared,selfId,source}){
  check(!db.isTransaction&&size(db,'PRAGMA query_only')===1,'Use an independent read-only connection');
  db.exec('BEGIN');
  try{
    writableRuntime(db,selfId);
    const item=key=>parse(db.prepare('SELECT value FROM service_notes WHERE key=?').get('runtime:'+key)?.value);
    check(source?.format===2&&source.at===property(db,'at')&&!source.totals.ackRequired&&
      Number.isSafeInteger(at)&&Number.isSafeInteger(prepared)&&at>=prepared&&at>=source.at&&
      item('workspace')?.created===prepared&&item('account')?.created===prepared&&
      item('account')?.account===selfId&&selfId,'Unbound working copy');
    verifyStorage(db);
    checkSearch(db);
    const report=summarize(db,3,source.verification.checks,at);
    check(JSON.stringify(report.verification.results)===JSON.stringify(source.verification.results)&&
      report.totals.events===source.totals.events+amount(db,'entries WHERE legacy=0')&&
      !amount(db,'entries e JOIN exclusions x ON e.happened>x.after_ms AND e.happened<=x.through_ms WHERE e.hidden=0'),
      'Working copy does not match migration');
    report.verification=source.verification;
    report.operation={migrated:source.at,prepared,indexed:amount(db,'note_search'),
      ...db.prepare("SELECT count(*) AS received,count(*) FILTER(WHERE state='sent') AS sent,"+
        "count(*) FILTER(WHERE state='sent' AND chosen='audio') AS voices,count(*) FILTER(WHERE state='held') AS held FROM ledger").get()};
    return report;
  }finally{db.exec('ROLLBACK');}
}
function summarize(db,format,count,at){
  const running=format===3;
  const p=property(db,'policy');
  const life=(running?parse(db.prepare("SELECT value FROM service_notes WHERE key='routine:home'").get()?.value):null)??property(db,'cabin');
  const excluded=exclusions(db);
  check(Number.isSafeInteger(at)&&p,'Missing snapshot metadata');
  const category=(table,col,types)=>Object.fromEntries(types.map(t=>[t,amount(db,table+' WHERE '+col+'=?',t)]));
  const notes=category('notes','category',['fact','episode','preference','profile','rule','project','commitment','impression']);
  const categorized=Object.values(notes).reduce((a,n)=>a+n,0);
  if(categorized<amount(db,'notes'))notes.other=amount(db,'notes')-categorized;
  const backlog=amount(db,"archive WHERE family='outbox' AND coalesce(json_extract(payload,'$.state'),'') NOT IN ('sent','failed')");
  const safety=amount(db,"entries WHERE hidden=1");
  const snapshot=property(db,'indexMatches')===true;
  const results = db.prepare('SELECT section,source_total,destination_total FROM checks ORDER BY rowid').all()
     .map(r=>({section:r.section,source:r.source_total,target:r.destination_total}));
  const byCategory=category('archive','family',['relationship_states','turns','thread_checkpoints','outbox','effects',
    'incidents','sticker_observations','incoming_friend_requests','social-topology.ownMoments','life-feed.candidates']);
  const state=category('notes','state',running?['active','review','archive','withdrawn']:['active','review','archive']);
  const peers={single:0,repeat:0,steady:0,close:0};
  for(const {contacts} of db.prepare('SELECT contacts FROM people').all()){
    peers[contacts<2?'single':contacts<10?'repeat':contacts<50?'steady':'close']++;
  }
  const activity=aggregate(db,at);
  const total=table=>amount(db,table);
  const sessions=category('rooms','kind',['group','private']);
  const hot=db.prepare("SELECT r.kind, count(*) AS count,max(e.happened) AS recent,sum(e.mine) AS mine FROM entries e JOIN rooms r USING(room) WHERE e.hidden=0 GROUP BY e.room ORDER BY count DESC, recent DESC,e.room").all()
    .map(({kind,count,recent,mine},i)=>({type:kind==='group'?'group':'private',number:i+1,
      messages:count,lastDay:day(recent),outbound:mine}));
  const totals={events:total('entries'),people:total('people'),rooms:total('rooms'),notes:total('notes'),
    memories:amount(db,running?"notes WHERE category<>'impression'":"notes WHERE origin='memory'"),versions:total('revisions'),stickers:total('stickers'),
    hiddenStickers:amount(db,'stickers WHERE hidden=1'), aliases:total('names'), edges:total('memberships'),
    recalled:amount(db,"entries WHERE kind='recalled'"),excluded:safety,exclusions:excluded.length,
    decisions:total('decisions'),selected:amount(db,'decisions WHERE responded=1'),
    archives:total('archive'),ackRequired:backlog};
  const activities=['desk','sleep','rest','walk','cook','dinner','study','balcony','read','bath','game','music','window','sofa','outside'];
  const cabin=life?{activity:activities.includes(life.activity)?life.activity:'other',energy:life.energy,
    hunger:life.hunger,cleanliness:life.cleanliness,mood:life.mood,paused:life.paused,events:life.events,at:life.at}:null;
  const configuration=property(db,'integration');
  const readiness=format===1?{}:{readiness:{
    trends:activityBuckets(db,at),
    stickerFiles:amount(db,"clip_store WHERE kind='sticker'"),
    voiceHour:amount(db,'voice_calls WHERE requested>? AND requested<=?',at-HOUR,at),
    fishHold:running?!!suspended(db,'fish',at):property(db,'fishBlockedUntil',0)>at,
    timeGuard:configuration?.timeControl===true,budgetGuard:configuration?.costGuard===true
  }};
  return {format,at,totals,notes,state,activity,peers,rooms:hot,sessions,cabin,byCategory,...readiness,
    verification:{sources:property(db,'dbCount'),checks:count,indexMatches:snapshot,indexCount:property(db,'indexCount'),provenance:property(db,'provenance'),
      references:list(property(db,'referenceDigests')).length,
      indexDrift:property(db,'indexDrift'),rebuilt:true,indexed:total('note_search'),results},
    preferences:{wake:p.wake,cooldown:p.cooldown,speechHour:p.speechHour,speechRoom:p.speechRoom,
      collectHour:p.collectHour,collectDay:p.collectDay,collectRoom:p.collectRoom,minSightings:p.minSightings,
      speech:p.speech,collect:p.collect,hasPersona:Boolean(property(db,'persona')?.role),
      hold:!!property(db,'legacyHold'),privateSource:!!p.owner},
    integrations:{qq:false,model:false,fish:false,send:false}};
}
