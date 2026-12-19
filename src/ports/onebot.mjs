import { createHmac, timingSafeEqual } from 'node:crypto';
import { compact, digest, fingerprint, id, scope } from '../foundation.mjs';

export const MAX_WEBHOOK_BYTES = 1024 * 1024;
// A symbol survives an internal event copy but is never serialized to the
// archive. A stored message or a CQ literal cannot grant fresh media access.
export const visualShape=Symbol('live visual envelope');
export const captionShape=Symbol('live plain caption');
export const MAX_VISUALS=4;
const MAX_PARTS = 256;
export const MAX_MEDIA = 16;
const MAX_TEXT = 8192;
const MAX_AGE = 120_000;
const scalar = v => typeof v === 'string' || typeof v === 'number';
const account = v => scalar(v) ? id(v) : '';
const record = v => v !== null && typeof v === 'object' && !Array.isArray(v);

export function messageId(v) {
  if (!scalar(v) || (typeof v === 'number' && !Number.isSafeInteger(v))) return '';
  const s = String(v);
  return /^(?:0|-?[1-9]\d{0,18})$/.test(s) ? s : '';
}

// 先限制原始请求体长度并验签，不能用重新序列化的 JSON 代替原文。
export function verifyWebhook(bytes, signature, secret) {
  if (!(bytes instanceof Uint8Array) || !bytes.byteLength || bytes.byteLength > MAX_WEBHOOK_BYTES) return false;
  if (typeof secret !== 'string' || !secret.trim() || typeof signature !== 'string') return false;
  if (!/^sha1=[0-9a-f]{40}$/i.test(signature)) return false;
  const expected = createHmac('sha1', secret).update(bytes).digest();
  return timingSafeEqual(expected, Buffer.from(signature.slice(5), 'hex'));
}

export function decodeWebhook(bytes, signature, secret, options) {
  if (!verifyWebhook(bytes, signature, secret)) return null;
  try {
    return normalizeEvent(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)), options);
  } catch {
    return null;
  }
}

const decodeText = value => value.replaceAll('&#91;', '[').replaceAll('&#93;', ']').replaceAll('&amp;', '&');

// 先拆 CQ 段再解码，转义的字面文本永远不会二次解释为指令。
function splitCq(text) {
  if (Buffer.byteLength(text) > MAX_WEBHOOK_BYTES) return null;
  const parts = [];
  let cursor = 0;
  while (cursor < text.length && parts.length < MAX_PARTS) {
    const start = text.indexOf('[CQ:', cursor);
    if (start !== cursor) {
      const literal = text.slice(cursor, start < 0 ? text.length : start);
      parts.push({ type:'text', data:{ text:decodeText(literal) } });
      cursor += literal.length;
      continue;
    }
    const end = text.indexOf(']', start + 4);
    if (end < 0) return null;
    const code = text.slice(start + 4, end);
    if (code.includes('[')) return null;
    const [type, ...args] = code.split(',', 66);
    if (!/^[\w.-]{1,40}$/.test(type) || args.length > 64) return null;
    const data = Object.create(null);
    for (const arg of args) {
      const eq = arg.indexOf('=');
      const key = arg.slice(0, eq);
      if (eq <= 0 || !/^[\w.-]{1,60}$/.test(key) || Object.hasOwn(data, key)) return null;
      data[key] = decodeText(arg.slice(eq + 1).replaceAll('&#44;', ','));
    }
    parts.push({ type, data });
    cursor = end + 1;
  }
  return cursor === text.length ? parts : null;
}

function mediaRef(data) {
  const ref = [data.file,data.file_id,data.md5].find(x=>scalar(x) && String(x).length > 0);
  return ref === undefined ? '' : digest(String(ref));
}

// A normalized event can omit flashes, forwards and unknown segments. Those
// messages must never acquire the privileges of a plain greeting after idle.
// Called only after normalizeEvent has checked the complete envelope.
export function recoveryShape(raw,selfId) {
  const parts=typeof raw==='string'?splitCq(raw):raw;
  const me=id(selfId);
  if(!me||!Array.isArray(parts)||!parts.length||parts.length>MAX_PARTS)return false;
  const photos=new Set();
  for(const part of parts){
    const data=part?.data;
    if(!record(data))return false;
    if(part.type==='text'&&typeof data.text==='string')continue;
    if(part.type==='at'&&account(data.qq)===me)continue;
    if(part.type==='reply'&&messageId(data.id))continue;
    if(!Array.isArray(raw)||!visualPart(part)||photos.size===MAX_VISUALS||photos.has(data.file))return false;
    photos.add(data.file);
  }
  return true;
}

export function imageKey(segment) {
  if (segment?.type !== 'image' || !record(segment.data) || segment.data.type === 'flash') return '';
  return mediaRef(segment.data);
}

// A narrow hint for looking up the author's old conversation. Never open
// this value as a path or a URL. It does not authenticate pixels.
export function ordinaryImage(data) {
  return record(data)&&typeof data.file==='string'&&/^[a-f0-9]{32}\.(?:jpe?g|png|webp)$/iu.test(data.file)&&
    data.summary==='[图片]'&&!data.isSticker&&!data.fromFile&&!data.flash&&
    (data.type===undefined||data.type==='normal')&&data.file_id===undefined&&data.fileId===undefined&&
    data.md5===undefined&&data.subType===undefined;
}

// Never treat an emoji as an ordinary photo for history matching. QQ labels
// both animated GIFs and static JPEG reactions as animation, even with .jpg.
export function visualPart({type,data}={}){
  if(!record(data)||typeof data.file!=='string'||data.flash||data.isSticker||data.fromFile||
    data.type!==undefined&&data.type!=='normal'||data.file_id!==undefined||data.fileId!==undefined||
    data.md5!==undefined||data.subType!==undefined)return null;
  if(type==='video'){
    return /^[a-f0-9]{32}\.mp4$/i.test(data.file)&&(data.sub_type===undefined||data.sub_type===0)&&
      (data.summary===undefined||data.summary==='[视频]')?'video':null;
  }
  if(type!=='image'||!/^[a-f0-9]{32}\.(?:jpe?g|png|webp|gif)$/i.test(data.file))return null;
  if(data.sub_type===0&&data.summary==='[图片]')return 'image';
  return data.sub_type===1&&data.summary==='[动画表情]'?'reaction':null;
}

function visualEnvelope(parts,me){
  let count=0;
  const proof=[];
  for(const part of parts){
    const {type,data}=part;
    if(type==='text')proof.push(['text',data.text]);
    else if(type==='at'&&account(data.qq)===me)proof.push(['at',me]);
    else if(type==='face'&&/^(?:0|[1-9]\d{0,4})$/.test(messageId(data.id)))proof.push(['face',messageId(data.id)]);
    else if(type==='reply'&&messageId(data.id))proof.push(['reply',messageId(data.id)]);
    else{
      const kind=visualPart(part);
      if(!kind||++count>MAX_MEDIA)return null;
      proof.push([kind,data.file]);
    }
  }
  return count?fingerprint(proof):null;
}

function attachment(type, data, seed, slot) {
  if (type === 'face') {
    const face = messageId(data.id);
    return face ? {kind:'face', key:digest('face:'+face), face} : null;
  }
  if (!['image','record','video'].includes(type) || data.type === 'flash') return null;
  // 仅将来源用于生成摘要键，永远不为消息里的 URL、路径或文件名开启 I/O。
  const kind = type === 'record' ? 'audio' : type;
  const key = mediaRef(data) || fingerprint([seed, slot, kind]);
  const raw = typeof data.summary==='string' ? compact(data.summary.slice(0,500),200) : '';
  const summary = /:\/\/|[\\/]|\[CQ:|base64|(?:token|key)\s*=/i.test(raw) ? '' : raw;
  return summary ? {kind,key,summary} : {kind,key};
}

function contents(raw, event, me) {
  const parts = typeof raw === 'string' ? splitCq(raw) : raw;
  if (!Array.isArray(parts) || !parts.length || parts.length > MAX_PARTS) return false;
  const chunks = [];
  let length = 0;
  for (const [slot, part] of parts.entries()) {
    if (!record(part) || typeof part.type !== 'string' || !record(part.data)) return false;
    const {type, data} = part;
    if (type === 'text') {
      if (typeof data.text !== 'string') return false;
      length += data.text.length;
      if (length > MAX_TEXT) return false;
      chunks.push(data.text);
    } else if (type === 'at') {
      if (account(data.qq) === me) event.mention = true;
    } else if (type === 'reply') {
      const reference = messageId(data.id);
      if (!reference || event.replyTo !== null) return false;
      event.replyTo = reference;
      // 引用内容、引用人、引用中的 @ 均不属于当前发言。是否回复自己由房间内记录确认。
    } else {
      const partMedia = attachment(type, data, event.key, slot);
      if (partMedia) event.media.push(partMedia);
      if (event.media.length > MAX_MEDIA) return false;
    }
  }
  event.body = compact(chunks.join(''),MAX_TEXT);
  if(Array.isArray(raw)&&event.media.length){
    const proof=visualEnvelope(parts,me);
    if(proof)event[visualShape]=proof;
  }
  if(Array.isArray(raw)&&event.body&&!event.media.length&&parts.every(({type,data})=>
    type==='text'||type==='at'&&account(data.qq)===me||type==='reply'&&messageId(data.id)))event[captionShape]=true;
  // Do not promote CQ strings, embedded messages, mixed segments or
  // multiple pictures whose other parts were discarded during parsing.
  if(Array.isArray(raw)&&event.media.length===1&&event.media[0].kind==='image'&&
     parts.every(p=>['image','at','text'].includes(p.type))&&parts.filter(p=>p.type==='image').length===1){
    const image=parts.find(p=>p.type==='image').data;
    if(image.sub_type===0&&ordinaryImage(image))event.media[0].still=true;
  }
  return event.body.length > 0 || event.media.length > 0 || event.mention;
}

export function normalizeEvent(payload, {now=Date.now(), selfId, maxAgeMs=MAX_AGE}={}) {
  if (!record(payload) || !Number.isSafeInteger(now) || !Number.isSafeInteger(maxAgeMs)
      || maxAgeMs < 0 || maxAgeMs > 86_400_000) return null;
  const me=account(selfId);
  const sender=account(payload.user_id);
  if (!me || !sender || account(payload.self_id) !== me) return null;
  const at=Number.isSafeInteger(payload.time) ? payload.time * 1000 : 0;
  if (!Number.isSafeInteger(at) || at <= 0 || at > now+5000 || now-at > maxAgeMs) return null;

  let kind, direct, upstream=messageId(payload.message_id);
  if (payload.post_type === 'message' && ['group','private'].includes(payload.message_type)) {
    kind='message';
    direct=payload.message_type==='private';
    if (!upstream || payload.sub_type==='anonymous' || payload.anonymous) return null;
  } else if (payload.post_type === 'notice' && payload.notice_type==='notify'
      && payload.sub_type==='poke' && account(payload.target_id)===me) {
    kind='poke';
    direct=payload.group_id == null;
    upstream=upstream || 'poke:'+sender+':'+payload.time;
  } else if (payload.post_type === 'notice' && ['group_recall','friend_recall'].includes(payload.notice_type)) {
    kind='recall';
    direct=payload.notice_type==='friend_recall';
    if (!upstream) return null;
  } else return null;

  const room=direct ? 'private:'+sender : 'group:'+account(payload.group_id);
  if (!scope(room)) return null;
  const key=fingerprint(['onebot11',me,room,kind,upstream]);
  const event={key,room,sender,at,direct,mine:sender===me,kind,body:'',replyTo:null,
    mention:kind==='poke',repliesToMe:false,media:[],upstream,hidden:kind==='recall'};
  return kind!=='message' || contents(payload.message,event,me) ? event : null;
}

// Keep requests separate from dialogue events. Neither the note nor the
// platform's action token can be passed on to the bot, the model or the UI.
export function normalizeFriend(payload,{selfId,now=Date.now()}={}){
  if(!record(payload)||payload.post_type!=='request'||payload.request_type!=='friend')return null;
  const me=account(selfId),sender=account(payload.user_id),flag=payload.flag;
  if(!me||me!==account(payload.self_id)||!sender||sender===me||
     typeof flag!=='string'||!flag.trim()||flag.length>2048||/[\p{Cc}\p{Cs}]/u.test(flag))return null;
  const at=Number.isSafeInteger(payload.time)?payload.time*1000:0;
  if(!Number.isSafeInteger(now)||!Number.isSafeInteger(at)||at<=0||at>now+5000||now-at>MAX_AGE)return null;
  return {sender,key:fingerprint(['onebot11',me,'friend',sender,flag]),at:Math.min(at,now),now};
}
