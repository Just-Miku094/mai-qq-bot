import { HOUR, check, atomic, parse, list, scope } from './foundation.mjs';
import { roll } from './policy.mjs';
import { property } from './storage.mjs';

const within=(db,fn)=>db.isTransaction?fn():atomic(db,fn);
const allowed=new Set(['gemini','fish','onebot']);
const manual=new Set(['verification','denied']);
export function suspended(db,service,now) {
  check(allowed.has(service),'Unknown service');
  const r=db.prepare('SELECT service,code,started,until_ms AS untilMs FROM holds WHERE service=? AND (until_ms=0 OR until_ms>?)').get(service,now);
  if(r)return {...r};
  const legacy=service==='gemini'&&property(db,'legacyHold');
  if(legacy?.paused && (!legacy.until||legacy.until>now))return {service,code:'legacy',started:0,untilMs:legacy.until};
  if(service==='fish'){
    const current=property(db,'fishBlockedUntil',0);
    if(current>now)return {service,code:'limited',started:0,untilMs:current};
  }
  return null;
}
export function stopService(db,service,error,now) {
  const code=error?.code;
  check(allowed.has(service),'Unknown service');
  if(!manual.has(code)&&code!=='limited' && !['timeout','unavailable','ambiguous'].includes(code))return null;
  return within(db,()=>{
    const current=suspended(db,service,now);
    const hint=Number.isSafeInteger(error.retryAt)?error.retryAt:0;
    const deadline=manual.has(code)?0:Math.max(hint,now+(code==='limited'?300_000:30_000));
    if(current&&(!current.untilMs||(deadline&&current.untilMs>=deadline)))return current;
    db.prepare('INSERT OR REPLACE INTO holds VALUES(?,?,?,?)').run(service,code,now,deadline);
    return suspended(db,service,now);
  });
}
// Used only by an authenticated operator after resolving a provider challenge.
// No scheduled retry or implicit request is tied to this operation.
export function acknowledge(db,{service,started,confirmed}) {
  if(!confirmed||confirmed!==true||!allowed.has(service))return false;
  return db.prepare('DELETE FROM holds WHERE service=? AND started=? AND until_ms=0').run(service,started).changes===1;
}

// The desk and dispatcher use the same rolling window. A failed or interrupted
// request can still count towards the provider's limit. Unattributed imports
// count conservatively in each room but are only counted once globally.
export function voiceWindow(db,p,room,now) {
  const local=!!scope(room);
  const target=local?room:'';
  const r=db.prepare("SELECT count(*) AS calls,coalesce(sum(room=? OR room='unknown'),0) AS here,max(requested) AS latest, "+
     "max(CASE WHEN room=? OR room='unknown' THEN requested END) AS lastHere,"+
     "max(CASE WHEN status='reserved' THEN requested END) AS busy,"+
     "count(*) FILTER(WHERE room='unknown') AS unknown FROM voice_calls WHERE requested>?")
     .get(target,target,now-HOUR);
  const hold=suspended(db,'fish',now);
  const globalFull=r.calls>=p.speechHour,roomFull=local&&r.here>=p.speechRoom;
  const serialUntil=Math.max(r.busy==null?0:r.busy+45000,r.latest==null?0:r.latest+5000);
  const coolUntil=local&&r.lastHere!=null?r.lastHere+Math.min(p.cooldown,HOUR):0;
  const restriction=!p.speech?'off':hold?'paused':globalFull||roomFull?'hourly':
    serialUntil>now?'serial':coolUntil>now?'cooldown':null;
  // After an operator lowers a limit several older calls might have to
  // expire. The oldest call alone cannot determine the next available time.
  function release(limit,here){
    if(!limit)return 0;
    const sql='SELECT requested FROM voice_calls WHERE requested>? '+
      (here?"AND (room=? OR room='unknown') ":'')+'ORDER BY requested DESC LIMIT 1 OFFSET ?';
    const row=db.prepare(sql).get(now-HOUR,...(here?[target]:[]),limit-1);
    return row?row.requested+HOUR:0;
  }
  const disabled=!p.speech||!p.speechHour||local&&!p.speechRoom||hold&&!hold.untilMs;
  const until=disabled?null:Math.max(now,hold?.untilMs||0,serialUntil,coolUntil,
    globalFull?release(p.speechHour,false):0,roomFull?release(p.speechRoom,true):0);
  return {attempts:r.calls,ceiling:p.speechHour,roomCeiling:p.speechRoom,
    ...(local?{here:r.here,unknown:r.unknown,roomFull}:{}),globalFull,restriction,until};
}
export function availableVoice(db,p,room,now) {
  if(!p.speech||!scope(room))return 'off';
  return voiceWindow(db,p,room,now).restriction;
}
export function reserveVoice(db,p,room,now,key) {
  return within(db,()=>{
    if(availableVoice(db,p,room,now))return false;
    return db.prepare("INSERT OR IGNORE INTO voice_calls VALUES(?,?,?,'reserved')").run(key,room,now).changes===1;
  });
}
export function settleVoice(db,key,successful){
  // Even a failed request may have consumed the vendor's budget.
  db.prepare("UPDATE voice_calls SET status=? WHERE reservation=? AND status='reserved'").run(successful?'synthesized':'failed',key);
}
// Pick one slot before drafting. Never ask the model to roll a second time.
export function voicePlan(db,event,context,{chance=roll('voice.'+event.key),blocked}={}) {
  if(['avoid','translation'].includes(context.voiceIntent))return context.voiceIntent;
  if(!context.canSpeak)return blocked||(context.preference==='text'?'preference':'off');
  if(context.voiceIntent==='request')return 'try';
  const turns=db.prepare('SELECT media FROM entries WHERE room=? AND hidden=0 AND mine=1 ORDER BY happened DESC,seq DESC LIMIT 12').all(event.room);
  const flags=turns.map(row=>list(parse(row.media,[])).some(m=>m?.kind==='audio'));
  if(flags[0] || flags.filter(Boolean).length>=3)return 'recent';
  const p=context.voiceIntent==='playful'?0.38:context.preference==='voice'?0.23:0.085;
  return chance<p?'try':'balance';
}
export function voiceResult(choice,reply,hasLine=false) {
  if(choice!=='try')return choice;
  return reply.japanese&&reply.text?'try':hasLine?'filtered':'no-line';
}
export function voiceChoice(db,event,context,reply,options={}) {
  return voiceResult(voicePlan(db,event,context,options),reply,options.hasLine);
}
export function chooseVoice(db,event,context,reply,options) {
  return voiceChoice(db,event,context,reply,options)==='try';
}
