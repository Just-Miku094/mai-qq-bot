import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const derive=promisify(scrypt);
const alphabet='23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const name='__Host-stardust';
const minute=60_000;
const ttl=12*60*minute;
const remember=180*24*60*minute;
export const maxSessions=16;
const sessionId=value=>createHash('sha256').update(value).digest('hex');

export async function createAccess(){
  const code=Array.from(randomBytes(25),byte=>alphabet[byte&31]).join('');
  const salt=randomBytes(16);
  const key=await derive(code,salt,32);
  return {code:code.match(/.{5}/g).join('-'),verifier:salt.toString('hex')+':'+key.toString('hex')};
}
function sessionCookie(token,seconds){
  return name+'='+token+'; Path=/; Secure; HttpOnly; SameSite=Strict'+
    (seconds==null?'':'; Max-Age='+seconds);
}
function cookieId(cookies){
  const fields=(cookies||'').split(';').map(s=>s.trim()).filter(v=>v.startsWith(name+'='));
  if(fields.length!==1)return;
  const token=fields[0].slice(name.length+1);
  if(/^[0-9a-f]{64}$/.test(token))return sessionId(token);
}

export function accessControl(verifier,clock=Date.now,devices){
  if(typeof verifier!=='string'||!/^[a-f0-9]{32}:[a-f0-9]{64}$/.test(verifier))
    throw new Error('Missing remote verifier');
  const [salt,expected]=verifier.split(':').map(x=>Buffer.from(x,'hex'));
  let sessions=new Map();
  const now=clock();
  const saved=devices?.read()??[];
  for(const [id,until,grant] of saved){
    if(until>now&&until<=now+remember)sessions.set(id,{until,stay:true,manage:grant===1});
  }
  if(sessions.size!==saved.length)devices.write(remembered(sessions));
  const failed=new Map();
  let batch=[],active=0,generation=0;
  function remembered(map){
    return Array.from(map,([id,s])=>s.stay?[id,s.until,...(s.manage?[1]:[])]:null).filter(Boolean);
  }
  // No await between constructing and committing the new state. Don't issue a
  // cookie or acknowledge revocation before the private store accepts it.
  function commit(next){
    if(devices){
      const rows=remembered(next);
      if(JSON.stringify(rows)!==JSON.stringify(remembered(sessions)))devices.write(rows);
    }
    sessions=next;
  }
  function prune(now){
    for(const [addr,record] of failed)if(record.until<=now)failed.delete(addr);
    batch=batch.filter(t=>t>now-minute);
  }
  function current(cookies){
    const s=sessions.get(cookieId(cookies));
    if(s&&s.until>clock())return s;
  }
  return {
    async login(address,input,stay,prior,mode='view'){
      const original=current(prior);
      if(mode==='unlock'&&!original)return {status:401};
      const now=clock();
      prune(now);
      const record=failed.get(address)??{until:now+5*minute,count:0};
      if(record.count>=6)return {status:429,seconds:Math.max(1,Math.ceil((record.until-now)/1000))};
      if(active>=3||batch.length>=36)return {status:429,seconds:active>=3?3:60};
      record.count++;
      failed.set(address,record);
      batch.push(now);
      if(typeof input!=='string'||input.length>60||typeof stay!=='boolean')return {status:400};
      if(!/^[a-z0-9 -]+$/i.test(input))return {status:401};
      const code=input.replace(/[ -]/g,'').toUpperCase();
      if(code.length!==25||[...code].some(char=>!alphabet.includes(char)))return {status:401};
      const started=generation;
      active++;
      try{
        if(!timingSafeEqual(expected,await derive(code,salt,32)))return {status:401};
      }finally{active--;}
      if(started!==generation||mode==='unlock'&&current(prior)!==original)return {status:401};
      failed.delete(address);
      const at=clock();
      const next=new Map([...sessions].filter(([,s])=>s.until>at));
      next.delete(cookieId(prior));
      if(next.size>=maxSessions)next.delete(next.keys().next().value);
      const token=randomBytes(32).toString('hex');
      if(mode==='unlock')stay=original.stay;
      const until=mode==='unlock'?original.until:at+(stay?remember:ttl);
      next.set(sessionId(token),{until,stay,manage:mode==='unlock'||mode==='manage'});
      commit(next);
      return {status:204,cookie:sessionCookie(token,stay?Math.ceil((until-at)/1000):null)};
    },
    check(cookies){return !!current(cookies);},
    manager(cookies){
      return current(cookies)?.manage?sessionId('desk.'+cookieId(cookies)):null;
    },
    deadline(cookies){return current(cookies)?.until??0;},
    rememberedUntil(cookies){
      const s=current(cookies);
      return s?.stay?s.until:0;
    },
    logout(cookies,all=false){
      if(all&&!current(cookies))return;
      const next=all?new Map():new Map(sessions);
      next.delete(cookieId(cookies));
      commit(next);
      if(all)generation++;
      return sessionCookie('',0);
    }
  };
}
