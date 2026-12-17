import { day, HOUR, DAY, parse, check } from './foundation.mjs';
import { suspended, availableVoice } from './limits.mjs';
import { property, size } from './storage.mjs';
import { policy } from './policy.mjs';

const peers=['gemini','fish','onebot'];
const empty=()=>({requests:0,completed:0,failed:0,prompt:0,response:0,total:0,metered:0});
const number=v=>Number.isSafeInteger(v)&&v>=0?v:0;
function counts(value) {
  const usage=empty();
  for(const k in usage)usage[k]=number(value?.[k]);
  return usage;
}
// No background quota probes. Only approved in-band responses populate token counts.
export function meter(db,service,now,stage,usage){
  check(peers.includes(service)&&['request','complete','failed','usage'].includes(stage),'Invalid counter');
  const key='usage:'+day(now)+':'+service;
  const data=counts(parse(db.prepare('SELECT value FROM service_notes WHERE key=?').get(key)?.value));
  switch(stage) {
    case 'request':data.requests++;break;
    case 'complete':data.completed++;break;
    case 'failed':data.failed++;break;
    case 'usage':
      if(service!=='gemini'||!number(usage?.total))return;
      data.prompt+=number(usage.prompt);
      data.response+=number(usage.response);
      data.total+=number(usage.total);
      data.metered++;
  }
  db.prepare('INSERT INTO service_notes VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
     .run(key,JSON.stringify(data));
  db.prepare("DELETE FROM service_notes WHERE key LIKE 'usage:%' AND key<?").run('usage:'+day(now-90*DAY));
}
export function usageOverview(db,{now,room}){
  const p=policy(property(db,'policy'));
  const daily={};
  for(const service of peers){
    const row=db.prepare('SELECT value FROM service_notes WHERE key=?').get('usage:'+day(now)+':'+service);
    daily[service]={...counts(parse(row?.value)),hold:suspended(db,service,now)};
  }
  return {
    day:day(now),daily,
    voice:{attempts:size(db,'SELECT count(*) FROM voice_calls WHERE requested>?',now-HOUR),
      ceiling:p.speechHour,roomCeiling:p.speechRoom,restriction:room?availableVoice(db,p,room,now):null},
    providerRemaining:null
  };
}
export function measurePorts(db,ports,clock){
  const result={...ports};
  for(const [name,service] of [['generate','gemini'],['draft','gemini'],['send','onebot'],['speak','fish']]){
    if(!ports[name])continue;
    result[name]=async (...args)=>{
      const now=clock();
      meter(db,service,now,'request');
      let result;
      try{result=await ports[name](...args);}
      catch(err){
        try{meter(db,service,now,'failed');}catch{}
        throw err;
      }
      // Bookkeeping must never turn a successful delivery into a second attempt.
      try{meter(db,service,now,'complete');}catch{}
      return result;
    };
  }
  return result;
}
