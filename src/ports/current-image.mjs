// Only a second authenticated reading of the same fresh message supplies
// download addresses. Never accept URLs from the event stream or a quote.
import {createHash} from 'node:crypto';
import {id} from '../foundation.mjs';
import {MAX_BYTES,imageType} from '../bridge/formats.mjs';
import {normalizeEvent,visualShape,visualPart,MAX_VISUALS,MAX_MEDIA} from './onebot.mjs';
import {credential,transport,collect} from './transport.mjs';
import {limits,sourceKind,validLayout} from './frame-source.mjs';

const site='https://multimedia.nt.qq.com.cn/download';
const layouts=new WeakMap();
export const visualLayout=photos=>layouts.get(photos);
function address(raw,video,direct){
  if(typeof raw!=='string'||raw.length>768||!raw.startsWith(site+'?')||
    !/^[a-zA-Z0-9&=_-]+$/.test(raw.slice(site.length+1)))return null;
  const q=new URL(raw).searchParams;
  const names=[...q.keys()].sort().join(' ');
  if(video){
    if(names!=='appid format orgfmt rkey spec'||q.get('appid')!==(direct?'1413':'1415')||
      !['t264','t265'].includes(q.get('orgfmt'))||!/^[a-zA-Z0-9_-]{40,480}={0,2}$/.test(q.get('rkey')))return null;
    if(!(q.get('format')==='origin'&&q.get('spec')==='0'||
         q.get('format')==='t264'&&q.get('orgfmt')==='t265'&&q.get('spec')==='200300'))return null;
  }else if(names!=='appid fileid rkey spec'||q.get('appid')!==(direct?'1406':'1407')||
    q.get('spec')!=='0'||!['fileid','rkey'].every(k=>/^[a-zA-Z0-9_-]{40,240}={0,2}$/.test(q.get(k))))return null;
  return raw;
}
function eligible(e){
  if(e?.kind!=='message'||e.hidden||e.mine||!e.connection||e.connection.aborted||
    !e[visualShape]||!Array.isArray(e.media)||!e.media.length||e.media.length>MAX_MEDIA)return false;
  return e.media.some(m=>m?.kind==='image'||m?.kind==='video')&&
    e.media.every(m=>/^[a-f0-9]{64}$/.test(m?.key)&&['image','video','face'].includes(m.kind));
}
function proof(data,e,me,now){
  if(!data||data.recalled||data.deleted||data.hidden||data.anonymous||
     (data.self_id!==undefined&&id(data.self_id)!==me)||
     (data.post_type!==undefined&&data.post_type!=='message')||
     id(data.sender?.user_id)!==e.sender||!Array.isArray(data.message))return null;
  const copy=normalizeEvent({...data,self_id:me,post_type:'message'},{selfId:me,now,maxAgeMs:30000});
  if(!copy||copy.key!==e.key||copy.at!==e.at||copy.room!==e.room||copy.sender!==e.sender||
    copy.upstream!==e.upstream||copy.mention!==e.mention||copy.body!==e.body||copy.replyTo!==e.replyTo||
    copy[visualShape]!==e[visualShape]||copy.media.length!==e.media.length||
    copy.media.some((part,i)=>part.key!==e.media[i].key||part.kind!==e.media[i].kind||
      part.still!==e.media[i].still||part.summary!==e.media[i].summary))return null;
  return data.message.filter(p=>p.type==='image'||p.type==='video').map(({type,data},i)=>({
    slot:i+1,kind:visualPart({type,data}),hash:data.file.slice(0,32).toLowerCase(),
    url:address(data.url,type==='video',e.direct)
  }));
}

async function download(item,{signal,fetchImpl,allowed,convert,budget}){
  if(!item.url)return 'address';
  const video=item.kind==='video';
  const size=Math.min(budget.remaining,video?limits.video:convert?limits.picture:MAX_BYTES);
  if(size<20)return 'size';
  const response=await fetchImpl(item.url,{method:'GET',signal,redirect:'error',credentials:'omit',
    referrerPolicy:'no-referrer',headers:{accept:video?'video/mp4,application/octet-stream':'image/jpeg,image/png,image/webp,image/gif'}});
  if(response.status!==200||response.redirected||(response.url&&response.url!==item.url)||signal.aborted||!allowed()){
    await response.body?.cancel();return 'download';
  }
  let bytes;
  try{bytes=await collect(response,size,'image');}
  catch(error){
    // On an interrupted stream charge the entire reservation, even if only
    // a few bytes made it through. Corrupt attachments cannot renew a budget.
    budget.remaining-=size;
    return error?.code==='invalid'?'size':'download';
  }
  budget.remaining-=bytes.length;
  const kind=sourceKind(bytes);
  if(!kind||video!==(kind==='video'))return 'format';
  // This hint checks byte identity only. Authentication came from get_msg.
  if(createHash('md5').update(bytes).digest('hex')!==item.hash)return 'mismatch';
  if(signal.aborted||!allowed())return 'expired';
  const mimeType=imageType(bytes);
  const view={slot:item.slot,kind:kind==='picture'?item.kind:kind,frames:1,columns:1,ms:0};
  if(mimeType)return {photo:{bytes,mimeType},view};
  if(!convert||kind==='picture'&&bytes.length<=MAX_BYTES)return 'format';
  const board=await convert(bytes,signal);
  if(!board||!validLayout(kind,board.frames,board.columns,board.ms)||imageType(board.bytes)!=='image/jpeg')return 'decode';
  return {photo:{bytes:board.bytes,mimeType:'image/jpeg'},view:{...view,frames:board.frames,columns:board.columns,ms:board.ms}};
}

export function currentImage({onebot,selfId,fetchImpl,clock=Date.now,convert}){
  const me=id(selfId);
  if(!me||typeof fetchImpl!=='function'||convert!==undefined&&typeof convert!=='function'||
    !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(onebot?.baseUrl)||
    Number(onebot.baseUrl.split(':').at(-1))>65535)throw new Error('Invalid protocol bridge');
  const authorization='Bearer '+credential(onebot.token,'onebot');
  const post=transport(fetchImpl,clock);
  return async(e,valid,report=()=>{})=>{
    const fail=why=>{report(why);return [];};
    const allowed=()=>eligible(e)&&clock()>=e.at&&clock()-e.at<=30000&&valid();
    if(!eligible(e)||!Number.isSafeInteger(Number(e.upstream))||String(Number(e.upstream))!==e.upstream)return fail('shape');
    if(!allowed())return fail('expired');
    const extended=e.media.length>1||e.media.some(m=>m.kind==='video'||!m.still);
    const signal=AbortSignal.any([e.connection,AbortSignal.timeout(Math.min(extended?22500:10000,30001-(clock()-e.at)))]);
    try{
      const r=await post('onebot',onebot.baseUrl+'/get_msg',{authorization},{message_id:Number(e.upstream)},
        {signal,timeout:2300,maxBytes:128*1024});
      if(r.status!=='ok'||r.retcode!==0||!allowed())return fail('proof');
      const items=proof(r.data,e,me,clock());
      if(!items||!items.length||signal.aborted)return fail('proof');
      const photos=[],views=[],seen=new Map();
      let failure='download';
      const budget={remaining:limits.video};
      for(const item of items.slice(0,MAX_VISUALS)){
        if(signal.aborted||!allowed())return fail('expired');
        const key=item.kind+':'+item.hash;
        let result=seen.get(key);
        if(!result){
          try{
            result=await download(item,{fetchImpl,signal,allowed,convert,budget});
          }catch{result='download';}
          if(typeof result==='string'){failure=result;continue;}
          seen.set(key,result);
        }
        photos.push(result.photo);
        views.push({...result.view,slot:item.slot});
      }
      if(signal.aborted||!allowed())return fail('expired');
      if(!photos.length)return fail(failure);
      if(extended||views[0].kind!=='image')layouts.set(photos,views);
      report(photos.length!==items.length?'partial':items.length>1?'album':views[0].kind);
      return photos;
    }catch(error){
      if(error?.service==='onebot'&&['verification','denied','limited'].includes(error.code))throw error;
      return fail(signal.aborted?'expired':'proof');
    }
  };
}
