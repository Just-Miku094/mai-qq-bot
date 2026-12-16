import { CHINA,DAY,HOUR,bounded,list,masked,scope,fingerprint } from '../foundation.mjs';
import { exclusions,property } from '../storage.mjs';
import { policy,permitted,roll } from '../policy.mjs';
import { suspended } from '../limits.mjs';

const minute=s=>{
  if(typeof s!=='string'||!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(s))return null;
  return Number(s.slice(0,2))*60+Number(s.slice(3));
};
export function outreachSettings(raw) {
  const windows=list(raw?.activeHours?.windows).slice(0,8).map(r=>[minute(r?.start),minute(r?.end)])
    .filter(([a,b])=>a!=null&&b!=null&&a!==b);
  const floor=bounded(raw?.checkIntervalMinMs,HOUR,30*DAY,4*HOUR);
  const ceiling=bounded(raw?.checkIntervalMaxMs,floor,30*DAY,Math.max(floor,8*HOUR));
  return {private:raw?.enabled===true&&raw?.privateEnabled===true,
    groups:raw?.enabled===true&&raw?.groupEnabled===true,
    delay:bounded(raw?.idleThresholdMs,HOUR,60*DAY,3*HOUR),
    chance:bounded(raw?.probability,0,1,0),windows,floor,ceiling};
}
// Advisory only: calling this reads no message bodies, creates no job and has no transport.
// Stateless absolute slots prevent repeated calls from repeatedly drawing a new result.
export function outreachStatus(db,{room,now,optedIn=false,quiet=false}={}){
  const scopeInfo=scope(room),p=policy(property(db,'policy'));
  const controls=property(db,'outreach');
  const deny=reason=>({candidate:false,reason});
  if(!Number.isSafeInteger(now)||now<0||!controls?.private||!p.proactive)return deny('off');
  if(!scopeInfo||scopeInfo.kind!=='private'||optedIn!==true||!permitted(p,room,scopeInfo.id))return deny('consent');
  if(!(p.owner===scopeInfo.id||p.privateAllow.includes(scopeInfo.id)))return deny('consent');
  if(quiet||suspended(db,'gemini',now)||suspended(db,'onebot',now))return deny('paused');
  const local=Math.floor(((now+CHINA)%DAY)/60000);
  if(!list(controls.windows).some(([a,b])=>a<b?local>=a&&local<b:local>=a||local<b))return deny('outside-hours');
  const last=db.prepare('SELECT happened,mine,sender,seq,kind,hidden FROM entries WHERE room=? AND happened<=? ORDER BY happened DESC,seq DESC LIMIT 1').get(room,now);
  if(!last||last.hidden||last.kind!=='message'||masked(last.happened,exclusions(db)))return deny('unavailable');
  if(last.mine||last.sender!==scopeInfo.id)return deny('unanswered');
  if(now-last.happened<controls.delay)return deny('recent');
  if(now-last.happened>7*DAY)return deny('stale');
  const elapsed=now-last.happened-controls.delay;
  const span=controls.floor+Math.floor(roll([room,last.seq,'span'])*(controls.ceiling-controls.floor));
  if(!(span>=HOUR))return deny('off');
  const slot=Math.floor(elapsed/span);
  const key=fingerprint([room,last.seq,slot,'opportunity']);
  if(roll(key)>=controls.chance)return deny('sample');
  return {candidate:true,reason:'review',key};
}
