// 网络层只接受显式注入的 Fetch。异常只保留固定错误码、服务名及可用的等待时间。
import { list, parse } from '../foundation.mjs';

export class PortError extends Error {
  constructor(service, code, retryAt=0) {
    super(service+' '+code);
    this.name='PortError';
    this.service=service;
    this.code=code;
    this.retryAt=retryAt;
  }
}

export function requireValue(value, service) {
  if (!value) throw new PortError(service,'invalid');
}

export function credential(raw,service) {
  if(typeof raw!=='string' || !/^[\x21-\x7e]{1,4096}$/.test(raw)) throw new PortError(service,'denied');
  return raw;
}

export function retryDeadline(hint, now) {
  if(typeof hint!=='string' && typeof hint!=='number') return 0;
  const value=String(hint).trim();
  const amount=/^(\d+(?:\.\d+)?)(s|ms)?$/i.exec(value);
  const ms=amount ? now + Math.ceil(Number(amount[1]) * (amount[2]?.toLowerCase()==='ms' ? 1:1000)) : Date.parse(value);
  return ms>now && Number.isFinite(new Date(ms).getTime()) ? ms : 0;
}

function failure(service,status,headers,body,now) {
  const err=body?.error ?? body;
  const details=list(err?.details);
  const hints=[headers.get('retry-after'),err?.retryAfter,err?.retry_after, ...details.map(x=>x?.retryDelay)];
  const retryAt=hints.reduce((latest,hint)=>Math.max(latest,retryDeadline(hint,now)),0);
  if(service==='onebot' && (status===408 || status>=500 || (status>=300&&status<400)))
    return new PortError(service,'ambiguous',retryAt);
  const signals=[err?.status,err?.code,err?.message,err?.reason,err?.msg, ...details.map(i=>i?.reason)]
    .filter(s=>typeof s==='string').join(' ');
  const restricted=/(?:verification|validation)[_ -]+required|verify your (?:identity|account)/i.test(signals);
  if(restricted) return new PortError(service,'verification',retryAt);
  if(status===401||status===403||/PERMISSION_DENIED|UNAUTHENTICATED/i.test(signals))
    return new PortError(service,'denied',retryAt);
  if(status===429 || /RESOURCE_EXHAUSTED|rate[ _-]?limit|too many requests/i.test(signals))
    return new PortError(service,'limited',retryAt);
  if(status===408 || status===504) return new PortError(service,'timeout',retryAt);
  return new PortError(service,status>=400&&status<500?'invalid':'unavailable',retryAt);
}

export async function collect(response,limit,service) {
  const tooLarge=()=>new PortError(service,service==='onebot' ? 'ambiguous':'invalid');
  const reader=response.body?.getReader();
  if(!reader)return Buffer.alloc(0);
  let bytes=0;
  const chunks=[];
  try{
    if (Number(response.headers.get('content-length'))>limit)throw tooLarge();
    while(true) {
      const {done,value}=await reader.read();
      if(done)break;
      if(!(value instanceof Uint8Array) || (bytes+=value.byteLength)>limit)throw tooLarge();
      chunks.push(value);
    }
    return Buffer.concat(chunks,bytes);
  }catch(err){
    reader.cancel().catch(()=>{});
    throw err;
  }finally{
    reader.releaseLock();
  }
}

function readJson(bytes) {
  try {
    return parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes),null);
  }catch{return null;}
}

export function transport(fetchImpl,clock=Date.now) {
  return async function post(service,url,headers,body,options={}) {
    if(typeof fetchImpl!=='function')throw new PortError(service,'denied');
    if(options.signal?.aborted)throw new PortError(service,'offline');
    const sending=service==='onebot';
    const controller=new AbortController();
    const timeout=options.timeout??20_000;
    let timer,cancel;
    const until=new Promise((_,reject)=>{
      cancel=()=>{
        controller.abort();
        reject(new PortError(service,'offline'));
      };
      options.signal?.addEventListener('abort',cancel,{once:true});
      timer=setTimeout(()=>{
        controller.abort();
        reject(new PortError(service,sending?'ambiguous':'timeout'));
      },timeout);
    });
    async function run() {
      const response=await fetchImpl(url,{
        method:'POST',redirect:'error',credentials:'omit',signal:controller.signal,
        headers:{'content-type':'application/json',...headers},body:JSON.stringify(body)
      });
      const {status}=response;
      if(!Number.isInteger(status)||status<100||status>599)throw new PortError(service,sending?'ambiguous':'unavailable');
      if(status<200||status>=300) {
        const bytes=await collect(response,64*1024,service).catch(()=>Buffer.alloc(0));
        const reason=readJson(bytes);
        const detail=reason && typeof reason==='object' ? reason : {message:bytes.subarray(0,4096).toString('utf8')};
        throw failure(service,status,response.headers,detail,clock());
      }
      const bytes=await collect(response,options.maxBytes??128*1024,service);
      if(options.audio) {
        const type=response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
        if(type==='application/json')throw failure(service,status,response.headers,readJson(bytes),clock());
        requireValue(['audio/mpeg','audio/mp3','application/octet-stream'].includes(type),service);
        return bytes;
      }
      const parsed=readJson(bytes);
      if(!parsed || typeof parsed!=='object' || Array.isArray(parsed))
        throw new PortError(service,sending?'ambiguous':'invalid');
      if(!sending && parsed.error)throw failure(service,Number(parsed.error.code)||status,response.headers,parsed,clock());
      if(sending && parsed.status==='failed' && Number.isInteger(parsed.retcode) && ![0,1].includes(parsed.retcode)) {
        const cause=failure(service,status,response.headers,parsed,clock());
        if(parsed.retcode===429)throw new PortError(service,'limited',cause.retryAt);
        if([401,403].includes(parsed.retcode))throw new PortError(service,'denied',cause.retryAt);
        throw cause;
      }
      return parsed;
    }
    try {
      return await Promise.race([run(),until]);
    }catch(error){
      if(error instanceof PortError)throw error;
      const timed=controller.signal.aborted||['AbortError','TimeoutError'].includes(error?.name);
      throw new PortError(service,sending?'ambiguous':timed?'timeout':'unavailable');
    }finally{
      clearTimeout(timer);
      options.signal?.removeEventListener('abort',cancel);
    }
  };
}
