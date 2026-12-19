import { id, list, parse, scope } from '../foundation.mjs';
import { messageId } from './onebot.mjs';
import {faceCatalog} from './faces.mjs';
import { credential, requireValue, PortError, transport } from './transport.mjs';
import { audioBytes, localImages, outboundSegment, picture, MAX_AUDIO, MAX_PICTURES } from './media.mjs';

export { verifyWebhook, decodeWebhook, normalizeEvent, normalizeFriend, imageKey, MAX_WEBHOOK_BYTES } from './onebot.mjs';
export { PortError };

const string={type:'string'};
const scene={
  type:'object',
  properties:{topic:string,labels:{type:'array',items:string},detail:string},
  required:['topic','labels','detail']
};
function schema(visual) {
  return {type:'object',properties:{
    text:string,japanese:string,sticker:string,...(visual?{observation:scene}:{})
  },required:['text','japanese','sticker']};
}

function answer(result,visual) {
  const first=result.candidates?.[0];
  requireValue(first?.finishReason==='STOP','gemini');
  const parts=list(first.content?.parts).filter(part=>part && !part.thought);
  requireValue(parts.length>0 && parts.every(p=>typeof p.text==='string'&&!p.functionCall),'gemini');
  const data=parse(parts.map(p=>p.text).join(''));
  const line=(x,n)=>typeof x==='string' && x.length<=n;
  requireValue(line(data?.text,4000)&&line(data?.japanese,400)&&line(data?.sticker,128),'gemini');
  const {text,japanese,sticker}=data;
  const o=data.observation;
  if(!visual||o==null)return {text,japanese,sticker};
  requireValue(line(o.topic,160)&&line(o.detail,600)&&Array.isArray(o.labels)&&o.labels.length<=12
    && o.labels.every(x=>line(x,100)),'gemini');
  return {text,japanese,sticker,observation:{topic:o.topic,detail:o.detail,labels:o.labels}};
}

function bridge(url) {
  requireValue(typeof url==='string' && /^http:\/\/(?:127\.0\.0\.1|\[::1\]):[1-9]\d{0,4}\/?$/.test(url),'onebot');
  const port=Number(url.replace(/\/$/,'').split(':').pop());
  requireValue(port<=65535,'onebot');
  return url.replace(/\/$/,'');
}

// Read at most once per receiver lifetime after the connection is healthy.
// The fixed empty request never carries a message, sender or user-selected ID.
export async function systemFaces(onebot,fetchImpl,signal){
  const base=bridge(onebot?.baseUrl);
  const authorization='Bearer '+credential(onebot.token,'onebot');
  const result=await transport(fetchImpl)('onebot',base+'/fetch_sys_faces',{authorization},{},
    {signal,timeout:2400,maxBytes:512*1024});
  return result.status==='ok'&&result.retcode===0?faceCatalog(result.data):new Map();
}

// Read-only identity check before opening a forward event stream. No send API here.
export function oneBotIdentity(onebot,fetchImpl,selfId) {
  const base=bridge(onebot?.baseUrl);
  const token=credential(onebot?.token,'onebot');
  const account=id(selfId);
  requireValue(account && typeof fetchImpl==='function','onebot');
  const post=transport(fetchImpl);
  return async signal=>{
    const read=route=>post('onebot',base+route,{authorization:'Bearer '+token},{},
      {signal,timeout:5000,maxBytes:16*1024});
    const r=await read('/get_login_info');
    if(r.status!=='ok'||r.retcode!==0||id(r.data?.user_id)!==account)throw new PortError('onebot','identity');
    const health=await read('/get_status');
    if(health.status!=='ok'||health.retcode!==0||typeof health.data?.online!=='boolean'||
      (health.data.good!==undefined&&typeof health.data.good!=='boolean'))throw new PortError('onebot','invalid');
    return {online:health.data.online,good:health.data.good??null};
  };
}

function japaneseText(raw) {
  requireValue(typeof raw==='string' && raw.length<=400,'fish');
  const text=raw.trim().normalize('NFC');
  requireValue(text.length>0 && [...text].length<=160 && /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)
    && /^[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}ー々〇０-９0-9。、？！「」『』・…〜～♡♪—,.!? 　]+$/u.test(text),'fish');
  return text;
}

// 只在调用方明确传入标准 Fetch 实现时提供传输能力。没有默认密钥、环境读取或流量。
export function createPorts(config={},dependencies={}) {
  const {onebot={},gemini={},fish={}}=config??{};
  const {fetchImpl,resolveImage,resolveSticker,now}=dependencies??{};
  const post=transport(fetchImpl,typeof now==='function'?now:()=>Number.isSafeInteger(now)?now:Date.now());

  async function generate(request) {
    if(typeof fetchImpl!=='function') throw new PortError('gemini','denied');
    const {system,input,images=[]}=request??{};
    const key=credential(gemini?.key,'gemini');
    const model=gemini.model;
    requireValue(typeof model==='string' && /^gemini-[a-zA-Z0-9][a-zA-Z0-9.-]{0,100}$/.test(model),'gemini');
    requireValue(typeof system==='string' && system.trim() && system.length<=65_536
      && typeof input==='string' && input.trim() && input.length<=131_072,'gemini');
    requireValue(Array.isArray(images) && images.length<=MAX_PICTURES,'gemini');
    const parts=Array.from(images,value=>{
      const {mimeType,bytes}=picture(value,'gemini');
      return {inlineData:{mimeType,data:bytes.toString('base64')}};
    });
    const visual=parts.length>0;
    parts.push({text:input});
    const body={
      systemInstruction:{parts:[{text:system}]},
      contents:[{role:'user',parts}],
      generationConfig:{responseMimeType:'application/json',responseJsonSchema:schema(visual),maxOutputTokens:4096}
    };
    const result=await post('gemini','https://generativelanguage.googleapis.com/v1beta/models/'+model+':generateContent',
      {'x-goog-api-key':key},body,{timeout:45_000});
    if(result.usageMetadata && typeof dependencies?.reportUsage==='function') {
      const {promptTokenCount:prompt,candidatesTokenCount:response,totalTokenCount:total}=result.usageMetadata;
      try{dependencies.reportUsage({prompt,response,total});}catch{}
    }
    return answer(result,visual);
  }

  async function speak(japanese) {
    if(typeof fetchImpl!=='function') throw new PortError('fish','denied');
    const key=credential(fish?.key,'fish');
    const {model,referenceId}=fish;
    requireValue(['s3-pro-free','s3-pro'].includes(model),'fish');
    requireValue(typeof referenceId==='string' && /^[a-zA-Z0-9_-]{1,128}$/.test(referenceId),'fish');
    const data=await post('fish','https://api.fish.audio/v1/tts',{authorization:'Bearer '+key,model},
      {text:japaneseText(japanese),reference_id:referenceId,format:'mp3'},
      {audio:true,maxBytes:MAX_AUDIO,timeout:24_000});
    return audioBytes(data,'fish');
  }

  async function send(request) {
    if(typeof fetchImpl!=='function') throw new PortError('onebot','denied');
    const token=credential(onebot?.token,'onebot');
    const local=bridge(onebot.baseUrl);
    const room=typeof request?.room==='string' && scope(request.room);
    requireValue(room && Number.isSafeInteger(Number(room.id)),'onebot');
    const target=room.kind==='group'?{group_id:Number(room.id)}:{user_id:Number(room.id)};
    const message=[await outboundSegment(request,resolveSticker)];
    if(request.connection?.aborted || dependencies?.allowSend?.()===false)throw new PortError('onebot','offline');
    const result=await post('onebot',local+'/send_'+room.kind+'_msg',{authorization:'Bearer '+token},
      {...target,message},{timeout:15_000,maxBytes:32*1024});
    const id=messageId(result.data?.message_id);
    if(result.status!=='ok'||result.retcode!==0||!id)throw new PortError('onebot','ambiguous');
    return {id};
  }

  return Object.freeze({generate,speak,send,images:event=>localImages(event,resolveImage)});
}
