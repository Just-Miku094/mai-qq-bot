import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const derive=promisify(scrypt);
const alphabet='23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const name='__Host-stardust';
const minute=60_000;
const ttl=12*60*minute;
const remember=14*24*60*minute;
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

export function accessControl(verifier,clock=Date.now){
  if(typeof verifier!=='string'||!/^[a-f0-9]{32}:[a-f0-9]{64}$/.test(verifier))
    throw new Error('Missing remote verifier');
  const [salt,expected]=verifier.split(':').map(x=>Buffer.from(x,'hex'));
  const sessions=new Map();
  const failed=new Map();
  let batch=[],active=0;
  function prune(now){
    for(const [key,until] of sessions)if(until<=now)sessions.delete(key);
    for(const [addr,record] of failed)if(record.until<=now)failed.delete(addr);
    batch=batch.filter(t=>t>now-minute);
  }
  return {
    async login(address,input,stay,prior){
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
      active++;
      try{
        if(!timingSafeEqual(expected,await derive(code,salt,32)))return {status:401};
      }finally{active--;}
      failed.delete(address);
      sessions.delete(cookieId(prior));
      if(sessions.size>=16)sessions.delete(sessions.keys().next().value);
      const token=randomBytes(32).toString('hex');
      sessions.set(sessionId(token),clock()+(stay?remember:ttl));
      return {status:204,cookie:sessionCookie(token,stay?remember/1000:null)};
    },
    check(cookies){
      const id=cookieId(cookies);
      return !!id&&(sessions.get(id)??0)>clock();
    },
    logout(cookies){
      sessions.delete(cookieId(cookies));
      return sessionCookie('',0);
    }
  };
}
