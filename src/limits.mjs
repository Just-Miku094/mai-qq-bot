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

export function availableVoice(db,p,room,now) {
  if(!p.speech||!scope(room))return 'off';
  if(suspended(db,'fish',now))return 'paused';
  const r=db.prepare("SELECT count(*) AS calls,coalesce(sum(room=? OR room='unknown'),0) AS here,max(requested) AS latest, "+
     "max(CASE WHEN room=? OR room='unknown' THEN requested END) AS local,"+
     "sum(status='reserved' AND requested>?) AS busy FROM voice_calls WHERE requested>?")
     .get(room,room,now-45_000,now-HOUR);
  if(r.calls>=p.speechHour||r.here>=p.speechRoom)return 'hourly';
  if(r.busy>0||r.latest!=null&&now-r.latest<5000)return 'serial';
  if(r.local!=null&&now-r.local<p.cooldown)return 'cooldown';
  return null;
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
// Use one decision (including just one roll) for both dispatch and the desk.
export function voiceChoice(db,event,context,reply,{chance=roll('voice.'+event.key),blocked,hasLine=false}={}) {
  if(['avoid','translation'].includes(context.voiceIntent))return context.voiceIntent;
  if(!context.canSpeak)return blocked||(context.preference==='text'?'preference':'off');
  if(!reply.japanese||!reply.text)return hasLine?'filtered':'no-line';
  if(context.voiceIntent==='request')return 'try';
  const turns=db.prepare('SELECT media FROM entries WHERE room=? AND hidden=0 AND mine=1 ORDER BY happened DESC,seq DESC LIMIT 12').all(event.room);
  const flags=turns.map(row=>list(parse(row.media,[])).some(m=>m?.kind==='audio'));
  if(flags[0] || flags.filter(Boolean).length>=3)return 'recent';
  const p=context.voiceIntent==='playful'?0.38:context.preference==='voice'?0.23:0.085;
  return chance<p?'try':'balance';
}
export function chooseVoice(db,event,context,reply,options) {
  return voiceChoice(db,event,context,reply,options)==='try';
}
