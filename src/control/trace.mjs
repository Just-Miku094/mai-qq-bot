import {atomic,fingerprint,parse} from '../foundation.mjs';

// Never serialize the event, prompt, draft, vendor errors or arbitrary input.
// These optional annotations are bounded independently of conversation history.
const labels={
  trigger:new Set(['private','addressed','sample','follow-up','listen','mention-only','poke-off']),
  stopped:new Set(['global','room','changed','closing','connection','source','quiet','onebot','gemini','recovery','expired']),
  intent:new Set(['request','playful','translation','avoid']),
  reference:new Set(['quote','recent','paired']),
  visual:new Set(['image','reaction','gif','album','video','partial','shape','expired','proof','address','download','size','format','mismatch','decode']),
  voice:new Set(['off','room-text','unavailable','paused','hourly','serial','cooldown','translation','avoid',
    'preference','no-line','filtered','recent','balance','reservation','failed','synthesized'])
};
function clean(raw){
  const tags={};
  for(const [field,values] of Object.entries(labels)){
    if(values.has(raw?.[field]))tags[field]=raw[field];
  }
  return Object.keys(tags).length?tags:undefined;
}
const key=event=>'trace:'+fingerprint(['reply',event]);
export function recordTrace(db,event,tags){
  try{
    const values=clean(tags);
    if(!values)return;
    const write=()=>{
      db.prepare('INSERT OR REPLACE INTO service_notes VALUES(?,?)').run(key(event),JSON.stringify(values));
      db.exec("DELETE FROM service_notes WHERE rowid IN (SELECT rowid FROM service_notes WHERE key GLOB 'trace:*' "+
        "ORDER BY rowid DESC LIMIT -1 OFFSET 512)");
    };
    if(db.isTransaction)write();
    else atomic(db,write);
  }catch{/* Recording a diagnostic must never prevent or repeat a delivery. */}
}
export function readTrace(db,event){
  const raw=db.prepare('SELECT value FROM service_notes WHERE key=?').get(key(event))?.value;
  if(typeof raw==='string'&&raw.length<=256)return clean(parse(raw));
}
