import { mkdtempSync,rmSync } from 'node:fs';
import { join,dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { check, id, scope, fingerprint, parse, list, masked } from '../src/foundation.mjs';
import { open,property,exclusions,size,verifyStorage } from '../src/storage.mjs';
import { contextFor,contextCurrent } from '../src/dialogue/index.mjs';
import { archivedMeaning,archivedSpeech } from '../src/dialogue/expression.mjs';
import { readLegacySpeech } from './legacy-speech.mjs';
import { decide,policy } from '../src/policy.mjs';
import { checkSearch } from '../src/search.mjs';
import { recover } from '../src/engine.mjs';
import { advanceHome } from '../src/routine/index.mjs';
import { verify,verifyPreview } from './verify.mjs';
import { prepareWorkspace } from './workspace.mjs';
import { fileHash } from './receipt.mjs';
import { exerciseCopy } from './exercise.mjs';

function voiceAudit(row,current,counts) {
  const media=list(parse(row.media));
  const recordings=media.filter(m=>m?.kind==='audio');
  const eligible=row.mine===1&&row.kind==='message'&&recordings.length===1&&media.length===1;
  if(!eligible){
    if(current)check(media.every(m=>m?.japanese==null&&m?.chinese==null),'Unexpected transcript source');
    return;
  }
  counts.recordings++;
  const {japanese,chinese}=recordings[0];
  if(!current){
    if(japanese)counts.japanese++;
    return;
  }
  const expected=readLegacySpeech(row.body);
  check(japanese===expected.japanese&&chinese===expected.chinese,'Recording fields differ from the source');
  if(japanese!=null){
    check(archivedSpeech(japanese),'Invalid recording transcript');
    counts.japanese++;
  }
  if(chinese!=null){
    check(japanese&&archivedMeaning(chinese),'Invalid recording meaning');
    counts.chinese++;
  }
}

// Offline structural checks only. No engine, listener, model or TTS is started.
// Historical mentions and the original random draw aren't reconstructed.
export function rehearse(folder,{statisticsOnly=false}={}){
  check(typeof statisticsOnly==='boolean','Unexpected rehearsal mode');
  const report=statisticsOnly?verifyPreview(folder,{statisticsOnly}):verify(folder);
  const original=join(folder,'stardust.sqlite');
  const hash=fileHash(original);
  const db=open(original,{readOnly:true});
  const result={records:0,hidden:0,own:0,blocked:0,eligible:0,other:0,pictures:0,contexts:0,roomsCovered:0,
    indexed:0,bootCopy:false,sourceUnchanged:false,workRemoved:false};
  try {
    const settings=policy(property(db,'policy')),periods=exclusions(db);
    const current=property(db,'speechArchive')===1;
    result.speech={current,recordings:0,japanese:0,chinese:0};
    const me=db.prepare("SELECT sender,count(*) AS total FROM entries WHERE mine=1 AND sender<>'' GROUP BY sender ORDER BY total DESC").all();
    const ids=me.filter(row=>row.sender!=='self');
    check(ids.length<=1&&ids.every(row=>id(row.sender)),'Review account history');
    result.historicalSelf=me.find(row=>row.sender==='self')?.total??0;
    const perRoom=new Map();
    const rows=db.prepare('SELECT * FROM entries ORDER BY happened DESC,seq DESC');
    for(const r of rows.iterate()){
      result.records++;
      const where=scope(r.room);
      check(where,'Invalid room');
      if(r.hidden){
        result.hidden++;
        check(!r.body&&r.media==='[]'&&r.reply_to===null,'Hidden content');
        continue;
      }
      check(!masked(r.happened,periods),'Excluded time');
      if(r.media!=='[]')voiceAudit(r,current,result.speech);
      if(r.mine){result.own++;continue;}
      if(!['message','poke'].includes(r.kind)||!id(r.sender)){result.other++;continue;}
      const event={key:fingerprint([r.room,r.seq]),room:r.room,sender:r.sender,seq:r.seq,upstream:r.upstream,at:r.happened,
        direct:where.kind==='private',kind:r.kind,body:r.body,media:list(parse(r.media)),replyTo:r.reply_to,mine:false};
      const plan=decide(settings,event,{periods});
      if(plan.reason==='access'){result.blocked++;continue;}
      check(!['self','excluded','quiet'].includes(plan.reason),'Unexpected authorization');
      result.eligible++;
      if(event.media.some(m=>m.kind==='image'))result.pictures++;
      const count=perRoom.get(r.room)||0;
      if(count>=5||!r.upstream||r.happened>report.at)continue;
      const ctx=contextFor(db,event,{now:report.at,policy:settings,canSpeak:false,hasImage:false});
      check(!ctx.skip&&contextCurrent(ctx)&&!ctx.canSpeak,'Invalid rehearsal context');
      const input=parse(ctx.input);
      check(input&&Array.isArray(input.previous)&&input.previous.length<=14&&input.current&&
        ctx.system.length<=65536&&ctx.input.length<=131072&&!input.images?.attached,'Invalid context structure');
      check(!/(?:\[(?:CQ|cq):|https?:\/\/|(?:group|private):[1-9]\d{4,})/i.test(ctx.input),'Unfiltered reference');
      result.contexts++;
      perRoom.set(r.room,count+1);
    }
    result.roomsCovered=perRoom.size;
    result.indexed=checkSearch(db);
    check(result.records===report.totals.events&&result.hidden===report.totals.excluded,'Unexpected totals');
    check(result.hidden+result.own+result.blocked+result.eligible+result.other===result.records,'Incomplete classification');
  } finally {db.close();}
  if(statisticsOnly){
    check(hash===fileHash(original),'Read-only evidence changed');
    return {...result,statisticsOnly:true,pendingReview:report.totals.ackRequired,sourceUnchanged:true};
  }
  const temp=mkdtempSync(join(tmpdir(),'stardust-rehearsal-'));
  try {
    const file=prepareWorkspace({folder,target:join(temp,'working'),offline:true,now:report.at});
    check(dirname(file)!==folder,'Unexpected destination');
    const copy=open(file);
    try{
      const held=recover(copy,report.at);
      check(!held.held&&!held.stopped,'Unexpected active work');
      check(!size(copy,"SELECT count(*) FROM service_notes WHERE key='runtime:account'"),'Unexpected account');
      result.controls=exerciseCopy(copy,report);
      const home=advanceHome(copy,{now:report.at+60000});
      check(home.state.at>0,'Cabin did not load');
      check(size(copy,'SELECT count(*) FROM ledger')===0&&size(copy,'SELECT count(*) FROM schedule')===0,'Unexpected tasks');
      check(size(copy,'SELECT count(*) FROM entries')===result.records,'Copy mismatch');
      verifyStorage(copy);
      result.bootCopy=true;
    }finally{copy.close();}
  }finally{
    rmSync(temp,{recursive:true,force:true});
    result.workRemoved=true;
  }
  check(hash===fileHash(original),'Read-only evidence changed');
  result.sourceUnchanged=true;
  return result;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  process.umask(0o077);
  try{
    check(process.argv.length===3||(process.argv.length===4&&process.argv[3]==='--statistics-only'),'Unexpected rehearsal arguments');
    console.log(JSON.stringify(rehearse(process.argv[2],{statisticsOnly:process.argv[3]==='--statistics-only'})));
  }
  catch(err){
    // Never log SQL arguments, chat text or personal identifiers.
    const location=err?.stack?.match(/(?:rehearse|workspace|verify|review|search|exercise|settings)\.mjs:\d+/)?.[0]??'initialization';
    console.error('Offline rehearsal halted at '+location+'. No cutover.');process.exitCode=1;
  }
}
