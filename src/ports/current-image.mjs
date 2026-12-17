// Only the authenticated protocol's second reading of the same fresh message
// can supply an image. No URL, filename, cookie or token reaches the draft.
import {createHash} from 'node:crypto';
import {id} from '../foundation.mjs';
import {MAX_BYTES,imageType} from '../bridge/formats.mjs';
import {normalizeEvent} from './onebot.mjs';
import {credential,transport,collect} from './transport.mjs';

const site='https://multimedia.nt.qq.com.cn/download';
function address(raw){
  if(typeof raw!=='string'||raw.length>768||!raw.startsWith(site+'?')||
    !/^[a-zA-Z0-9&=_-]+$/.test(raw.slice(site.length+1)))return null;
  const q=new URL(raw).searchParams;
  if([...q.keys()].sort().join(' ')!=='appid fileid rkey spec'||!['1406','1407'].includes(q.get('appid'))||
    q.get('spec')!=='0'||!['fileid','rkey'].every(k=>/^[a-zA-Z0-9_-]{40,240}={0,2}$/.test(q.get(k))))return null;
  return site+'?'+raw.slice(site.length+1);
}
const ordinary=e=>e?.kind==='message'&&!e.hidden&&!e.mine&&e.media?.length===1&&e.media[0].kind==='image'&&
  e.media[0].still===true&&e.media[0].summary==='[图片]'&&e.connection&&!e.connection.aborted;
function proof(data,e,me,now){
  if(!data||data.recalled||data.deleted||data.hidden||data.anonymous||
     (data.self_id!==undefined&&id(data.self_id)!==me)||
     (data.post_type!==undefined&&data.post_type!=='message')||
     id(data.sender?.user_id)!==e.sender||!Array.isArray(data.message))return null;
  const copy=normalizeEvent({...data,self_id:me,post_type:'message'},{selfId:me,now,maxAgeMs:30000});
  if(!copy||copy.key!==e.key||copy.at!==e.at||copy.room!==e.room||copy.sender!==e.sender||
    copy.upstream!==e.upstream||copy.mention!==e.mention||copy.body!==e.body||copy.media.length!==1||
    copy.media[0].still!==true||copy.media[0].key!==e.media[0].key)return null;
  const image=data.message.find(p=>p.type==='image')?.data;
  const url=address(image?.url);
  return url?{url,hash:image.file.slice(0,32).toLowerCase()}:null;
}
export function currentImage({onebot,selfId,fetchImpl,clock=Date.now}){
  const me=id(selfId);
  if(!me||typeof fetchImpl!=='function'||!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(onebot?.baseUrl)||
    Number(onebot.baseUrl.split(':').at(-1))>65535)throw new Error('Invalid protocol bridge');
  const authorization='Bearer '+credential(onebot.token,'onebot');
  const post=transport(fetchImpl,clock);
  return async(e,valid)=>{
    const allowed=()=>ordinary(e)&&clock()>=e.at&&clock()-e.at<=30000&&valid();
    if(!allowed()||!Number.isSafeInteger(Number(e.upstream))||String(Number(e.upstream))!==e.upstream)return [];
    const signal=AbortSignal.any([e.connection,AbortSignal.timeout(6500)]);
    try{
      const r=await post('onebot',onebot.baseUrl+'/get_msg',{authorization},{message_id:Number(e.upstream)},
        {signal,timeout:2300,maxBytes:128*1024});
      if(r.status!=='ok'||r.retcode!==0||!allowed())return [];
      const capture=proof(r.data,e,me,clock());
      if(!capture||signal.aborted)return [];
      const result=await fetchImpl(capture.url,{method:'GET',signal,redirect:'error',credentials:'omit',
        referrerPolicy:'no-referrer',headers:{accept:'image/jpeg,image/png,image/webp'}});
      if(result.status!==200||result.redirected||(result.url&&result.url!==capture.url)||!allowed()){
        await result.body?.cancel();return [];
      }
      const bytes=await collect(result,MAX_BYTES,'image');
      const mimeType=imageType(bytes);
      // QQ's file stem is a content hint, never an authentication mechanism.
      if(!mimeType||createHash('md5').update(bytes).digest('hex')!==capture.hash||
        signal.aborted||!allowed())return [];
      return [{bytes,mimeType}];
    }catch(error){
      if(error?.service==='onebot'&&['verification','denied','limited'].includes(error.code))throw error;
      return [];
    }
  };
}
