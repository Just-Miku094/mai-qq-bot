import {check,parse,scope} from '../foundation.mjs';

export const note=(db,key,fallback)=>{
  const row=db.prepare('SELECT value FROM service_notes WHERE key=?').get('desk:'+key);
  if(!row)return fallback;
  const value=parse(row.value);
  check(value!==null,'Invalid control value');
  return value;
};
export const put=(db,key,value)=>db.prepare('INSERT OR REPLACE INTO service_notes VALUES(?,?)')
  .run('desk:'+key,JSON.stringify(value));
const number=x=>Number.isSafeInteger(x)&&x>=0;
export function globalGate(db){
  const g=note(db,'global',{paused:false,epoch:0});
  check(typeof g.paused==='boolean'&&number(g.epoch),'Invalid global gate');
  return g;
}
export function roomGate(db,room){
  check(scope(room),'Invalid conversation');
  const r=note(db,'room:'+room,{mode:'auto',epoch:0});
  check(['auto','paused','mention'].includes(r.mode)&&number(r.epoch),'Invalid room gate');
  return r;
}
export function replyGate(db,room){
  const g=globalGate(db),r=roomGate(db,room);
  return {mode:g.paused?'paused':r.mode,epoch:g.epoch+'/'+r.epoch};
}
