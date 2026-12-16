import { id, list, scope } from '../foundation.mjs';
import { messageId } from './onebot.mjs';
import { requireValue, PortError } from './transport.mjs';

export const MAX_AUDIO = 4 * 1024 * 1024;
export const MAX_PICTURES = 4;
const MAX_IMAGE = 3 * 1024 * 1024;

export function audioBytes(bytes,service) {
  requireValue(bytes instanceof Uint8Array && bytes.byteLength>=4 && bytes.byteLength<=MAX_AUDIO,service);
  const mp3=Buffer.from(bytes);
  const tag=mp3.length>=10 && mp3.subarray(0,3).toString('latin1')==='ID3';
  const sync=mp3[0]===255 && (mp3[1]&0xe0)===0xe0 && (mp3[1]&6)!==0;
  requireValue(tag || sync,service);
  return mp3;
}

export function picture(value,service) {
  const {mimeType,bytes}=value??{};
  requireValue(bytes instanceof Uint8Array && bytes.byteLength>0 && bytes.byteLength<=MAX_IMAGE,service);
  const b=Buffer.from(bytes);
  const is=(at,magic)=>b.subarray(at,at+magic.length).toString('latin1')===magic;
  const valid=(mimeType==='image/jpeg' && is(0,'\xff\xd8\xff')) ||
    (mimeType==='image/png' && is(0,'\x89PNG\r\n\x1a\n')) ||
    (mimeType==='image/webp' && is(0,'RIFF') && is(8,'WEBP')) ||
    (mimeType==='image/gif' && service==='onebot' && (is(0,'GIF87a')||is(0,'GIF89a')));
  requireValue(valid,service);
  return {mimeType,bytes:b};
}

async function load(resolve,key) {
  if(typeof resolve!=='function')throw new PortError('onebot','denied');
  try{return await resolve(key);}
  catch{throw new PortError('onebot','unavailable');}
}

// 受信媒体库只能根据当前房间、发送者、消息号及不可逆的标识查找已授权的字节。
export async function localImages(event,resolveImage) {
  if(typeof resolveImage!=='function' || event?.hidden || event?.mine || event?.kind!=='message')return [];
  const {room,sender,upstream}=event;
  const where=typeof room==='string' && scope(room);
  requireValue(where && typeof sender==='string' && id(sender) && messageId(upstream)
    && (where.kind==='group'||sender===where.id),'onebot');
  const seen=new Set();
  const found=[];
  for(const item of list(event.media)){
    if(item?.kind!=='image' || typeof item.key!=='string' || !/^[a-f0-9]{64}$/.test(item.key) || seen.has(item.key))continue;
    if(seen.size===MAX_PICTURES) break;
    seen.add(item.key);
    const value=await load(resolveImage,{room,sender,upstream:String(upstream),key:item.key});
    if(value!=null) found.push(picture(value,'gemini'));
  }
  return found;
}

export async function outboundSegment({text,audio,sticker},resolveSticker) {
  const hasText=text!=null && text!=='';
  const hasAudio=audio!=null;
  const hasSticker=sticker!=null && sticker!=='';
  requireValue(Number(hasText)+Number(hasAudio)+Number(hasSticker)===1,'onebot');
  if(hasText) {
    requireValue(typeof text==='string'&&text.trim()&&text.length<=4000&&!text.includes('\0'),'onebot');
    return {type:'text',data:{text}};
  }
  if(hasAudio) return {type:'record',data:{file:'base64://'+audioBytes(audio,'onebot').toString('base64')}};
  requireValue(typeof sticker==='string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(sticker),'onebot');
  const ref=await load(resolveSticker,sticker);
  const value=picture(ref,'onebot');
  return {type:'image',data:{file:'base64://'+value.bytes.toString('base64')}};
}
