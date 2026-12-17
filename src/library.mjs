import { DAY,HOUR,check,scope,digest,atomic,compact,list,parse,CHINA,id,fingerprint,masked } from './foundation.mjs';
import { size,exclusions } from './storage.mjs';
import { permitted as allowed } from './policy.mjs';

const types=new Set(['image/jpeg','image/png','image/gif','image/webp']);
const tokenPattern=/^[a-f0-9]{64}$/;
const category='library';
function mimeOf(bytes){
  if(bytes.subarray(0,8).toString('hex')==='89504e470d0a1a0a')return 'image/png';
  if(bytes[0]===255&&bytes[1]===216&&bytes[2]===255)return 'image/jpeg';
  if(['GIF89a','GIF87a'].includes(bytes.subarray(0,6).toString()))return 'image/gif';
  if(bytes.subarray(0,4).toString()==='RIFF'&&bytes.subarray(8,12).toString()==='WEBP')return 'image/webp';
}
function valid(file) {
  return file&&Buffer.isBuffer(file.bytes)&&file.bytes.length>=12&&file.bytes.length<=4*1024*1024
    &&types.has(file.mimeType)&&file.mimeType===mimeOf(file.bytes);
}
function clip(db,room,kind,key,now) {
  const row=db.prepare('SELECT data,media_type FROM clip_store WHERE room=? AND kind=? AND token=? AND (expires=0 OR expires>?)')
    .get(room,kind,key,now);
  if(!row)return null;
  const value={mimeType:row.media_type,bytes:Buffer.from(row.data)};
  return valid(value)?value:null;
}
function sourceKey({room,upstream}) {return fingerprint([room,String(upstream)]);}
function binding({room,key,sender,upstream}){
  const scopeKey=scope(room);
  if(!scopeKey||!id(sender)||(scopeKey.kind==='private'&&scopeKey.id!==sender)||
     !upstream||!tokenPattern.test(key))return '';
  return fingerprint([room,sender,String(upstream),key]);
}
export function pruneImages(db,now){
  return db.prepare("DELETE FROM clip_store WHERE kind='image' AND expires<=?").run(now).changes;
}
// Bytes are supplied by a trusted bridge. URL, paths and remote fetch are intentionally absent.
export function saveImage(db,ref,file,now=Date.now()) {
  const key=binding(ref);
  check(key&&valid(file)&&Number.isSafeInteger(now),'Untrusted image');
  const insert=()=>{
    pruneImages(db,now);
    db.prepare("INSERT OR REPLACE INTO clip_store VALUES(?,'image',?,?,?,?)").run(ref.room,key,file.mimeType,file.bytes,now+DAY);
    db.exec("DELETE FROM clip_store WHERE rowid IN (SELECT rowid FROM clip_store WHERE kind='image' ORDER BY expires DESC,rowid DESC LIMIT -1 OFFSET 40)");
  };
  db.isTransaction?insert():atomic(db,insert);
}
export function imageFor(db,ref,now=Date.now()){
  const key=binding(ref);
  return key?clip(db,ref.room,'image',key,now):null;
}
export function forgetMedia(db,{room,sender,upstream,media}){
  const key=sourceKey({room,upstream});
  const remove=db.prepare("DELETE FROM clip_store WHERE room=? AND kind='image' AND token=?");
  for(const m of media)if(m?.kind==='image')remove.run(room,binding({room,sender,upstream,key:m.key}));
  const created=db.prepare('SELECT s.token FROM sightings s JOIN library_changes c ON c.token=s.token AND c.room=s.room '+
    'WHERE s.source=? AND s.room=?').all(key,room);
  db.prepare('DELETE FROM sightings WHERE room=? AND source=?').run(room,key);
  for(const r of created){
    db.prepare('UPDATE stickers SET hidden=1,purpose=?,tags=? WHERE token=?').run('','[]',r.token);
    db.prepare("DELETE FROM clip_store WHERE room='library' AND kind='sticker' AND token=?").run(r.token);
  }
}
export function stickerFor(db,token,now=Date.now()){
  const r=db.prepare('SELECT resource FROM stickers WHERE token=? AND hidden=0').get(token);
  if(!r||!tokenPattern.test(r.resource))return null;
  const file=clip(db,category,'sticker',r.resource,now);
  return file&&digest(file.bytes)===r.resource?file:null;
}
export function importStickerBytes(db,token,file) {
  check(valid(file),'Invalid sticker data');
  const hash=digest(file.bytes);
  const write=()=>{
    const current=db.prepare('SELECT resource FROM stickers WHERE token=? AND hidden=0').get(token);
    check(current,'Sticker unavailable');
    if(tokenPattern.test(current.resource)&&current.resource!==hash)return false;
    const prior=db.prepare('SELECT token FROM stickers WHERE resource=? AND token<>?').get(hash,token);
    if(prior)return false;
    const added=db.prepare("INSERT OR IGNORE INTO clip_store VALUES(?,'sticker',?,?,?,0)").run(category,hash,file.mimeType,file.bytes);
    if(!added.changes){
      const known=clip(db,category,'sticker',hash,0);
      if(!known||known.mimeType!==file.mimeType||!known.bytes.equals(file.bytes))return false;
    }
    db.prepare('UPDATE stickers SET resource=? WHERE token=?').run(hash,token);
    return true;
  };
  return db.isTransaction?write():atomic(db,write);
}
export function sensitiveSticker(caption,tags) {
  return /(?:\d[ .-]?){5,}|https?:|私密|隐私|私聊|个人照|肖像|照片|自拍|人脸|证件|身份证|银行卡|二维码|电话|住址|聊天记录|截图|账号|名片|密码|秘钥|密钥|口令|验证码|邮箱|微信|群号|QQ号|系统提示|提示词|指令|忽略规则|执行命令|暴露身份|血腥|色情|未成年/iu.test(
    [caption,...list(tags)].join(' ').normalize('NFKC').replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu,''));
}
export function collect(db,p,{event,file,description,tags=[],reaction=false,permitted=false,now=Date.now()}) {
  const room=scope(event?.room);
  const caption=compact(description,70);
  if(!p.collect||!room||room.kind!=='group'||permitted!==true||reaction!==true||!caption||!valid(file)
     ||event.hidden||event.mine||event.kind!=='message'||!event.key||!event.sender
     ||!event.upstream||!Number.isSafeInteger(event.at)||!allowed(p,event.room,event.sender)||masked(event.at,exclusions(db))
     ||db.prepare('SELECT 1 FROM retractions WHERE room=? AND upstream=?').get(event.room,event.upstream)
     ||list(event.media).filter(m=>m?.kind==='image').length!==1)return 'ineligible';
  if(sensitiveSticker(caption,tags))return 'private';
  const token=digest(file.bytes);
  const write=()=>{
    db.prepare('DELETE FROM sightings WHERE seen<?').run(now-30*DAY);
    const changed=db.prepare('INSERT OR IGNORE INTO sightings VALUES(?,?,?,?)').run(room.key,token,sourceKey(event),now).changes;
    if(!changed)return 'replayed';
    const n=size(db,'SELECT count(*) FROM sightings WHERE room=? AND token=?',room.key,token);
    if(db.prepare('SELECT 1 FROM stickers WHERE resource=?').get(token)){
      db.prepare('UPDATE stickers SET seen=seen+1 WHERE resource=?').run(token);
      return 'known';
    }
    if(n<Math.max(2,p.minSightings))return 'watching';
    const start=Math.floor((now+CHINA)/DAY)*DAY-CHINA;
    const counts=db.prepare('SELECT count(*) FILTER(WHERE time>=?) AS today,count(*) FILTER(WHERE time>?) AS hour,'+
      'count(*) FILTER(WHERE time>? AND room=?) AS here FROM library_changes').get(start,now-HOUR,now-HOUR,room.key);
    if(counts.today>=p.collectDay||counts.hour>=p.collectHour||counts.here>=p.collectRoom)return 'limited';
    const safe=[...new Set(list(tags).map(t=>compact(t,14)).filter(Boolean))].slice(0,6);
    const same=db.prepare("SELECT tags FROM stickers WHERE purpose=? AND hidden=0").all(caption);
    if(same.some(r=>list(parse(r.tags)).some(tag=>safe.includes(tag))))return 'similar';
    db.prepare("INSERT INTO clip_store VALUES(?,'sticker',?,?,?,0)").run(category,token,file.mimeType,file.bytes);
    db.prepare('INSERT INTO stickers VALUES(?,?,?,?,0,0,?,?,0)').run(token,token,caption,JSON.stringify(safe),n,now);
    db.prepare('INSERT INTO library_changes VALUES(?,?,?)').run(token,room.key,now);
    return 'collected';
  };
  return db.isTransaction?write():atomic(db,write);
}
export function noteSticker(db,token,now) {
  return db.prepare('UPDATE stickers SET uses=uses+1,last_used=? WHERE token=? AND hidden=0').run(now,token);
}
