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
  const {wake=-1,textOnly=false}=r;
  check(['auto','paused','mention'].includes(r.mode)&&number(r.epoch)&&typeof textOnly==='boolean'&&
    (wake===-1||scope(room).kind==='group'&&number(wake)&&wake<=100),'Invalid room gate');
  return {mode:r.mode,epoch:r.epoch,wake,textOnly};
}
export function replyGate(db,room){
  const g=globalGate(db),r=roomGate(db,room);
  return {...r,mode:g.paused?'paused':r.mode,global:g.paused,epoch:g.epoch+'/'+r.epoch};
}
