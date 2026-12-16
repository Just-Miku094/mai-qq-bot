import { createHmac,timingSafeEqual } from 'node:crypto';
import { constants,lstatSync,realpathSync } from 'node:fs';
import { open,lstat,opendir,unlink } from 'node:fs/promises';
import { isAbsolute,join,parse as parsePath,resolve } from 'node:path';
import { check,compact,digest,fingerprint,id,list,masked,parse,scope } from '../foundation.mjs';
import { exclusions,property,writableRuntime } from '../storage.mjs';
import { policy,permitted } from '../policy.mjs';
import { decodeWebhook,messageId,MAX_WEBHOOK_BYTES } from '../ports/onebot.mjs';
import { imageType,MAX_BYTES } from './formats.mjs';

const TTL=120_000;
const MAX_FILES=32;
const HEADER=64; // 32-byte signed-event digest followed by a 32-byte authentication tag
const hex=value=>typeof value==='string' && /^[a-f\d]{64}$/.test(value);
const safeTime=n=>Number.isSafeInteger(n) && n>0;
const fresh=(at,now)=>safeTime(at) && safeTime(now) && at<=now+5000 && now-at<=TTL;
const source=({room,upstream})=>fingerprint([room,upstream]);
const owner=stat=>!process.getuid || (stat.uid===process.getuid() && !(stat.mode&0o077));
const same=(a,b)=>a.dev===b.dev && a.ino===b.ino;
const disabled=Object.freeze({readMedia:async()=>null,stage:async()=>false,recall:async()=>0,prune:async()=>0});

function rootGuard(directory) {
  try {
    if (!isAbsolute(directory) || /^[\\/]{2}/.test(directory)) throw Error();
    const root=resolve(directory);
    if (root===parsePath(root).root) throw Error();
    const original=lstatSync(root);
    const verify=()=>{
      const stat=lstatSync(root);
      if (!stat.isDirectory() || !owner(stat) || !same(stat,original) || realpathSync.native(root)!==root) throw Error();
    };
    verify();
    return name=>{verify();return name ? join(root,name) : root;};
  } catch {
    throw new Error('Private media directory required');
  }
}

function reference(ref) {
  const {room,sender,upstream,key}=ref??{};
  const where=scope(room);
  if (!where || !id(sender) || id(sender)!==sender || !hex(key) ||
      !messageId(upstream) || messageId(upstream)!==upstream ||
      (where.kind==='private' && where.id!==sender)) return null;
  return Object.freeze({room,sender,upstream,key});
}

function authorization(approve,ref,eventDigest,bytes) {
  if (!approve || !ref.room.startsWith('group:')) return;
  try {
    const sha256=digest(bytes);
    const a=approve(Object.freeze({...ref,eventDigest,sha256}));
    if (a?.then) { Promise.resolve(a).catch(()=>{}); return; }
    if (a?.eventDigest!==eventDigest || a?.sha256!==sha256 || a?.shareable!==true ||
        a?.reaction!==true || typeof a?.description!=='string') return;
    const description=compact(a.description,70);
    if (!description) return;
    const tags=list(a.tags).slice(0,6).filter(t=>typeof t==='string').map(t=>compact(t,14)).filter(Boolean);
    return {description,tags,reaction:true,shareable:true};
  } catch { /* A failed local review never grants collection. */ }
}

export function createMediaBridge({enabled=false,directory,selfId,secret,db,clock=Date.now,
  concurrency=2,approveSticker}={}) {
  if (enabled!==true) return disabled;
  const self=id(selfId);
  check(self && typeof secret==='string' && secret.trim().length>=16 && typeof clock==='function' &&
    Number.isInteger(concurrency) && concurrency>=1 && concurrency<=4 &&
    (approveSticker===undefined || typeof approveSticker==='function'),'Invalid local media configuration');
  if(db)writableRuntime(db,self);
  const file=rootGuard(directory);
  const prefix='sdm1.'+digest(self).slice(0,16)+'.';
  const auth=createHmac('sha256',secret).update('stardust/local-media/v1/'+self).digest();
  const sign=(name,event,bytes)=>createHmac('sha256',auth).update(name).update(event).update(bytes).digest();
  const nameOf=(ref,at)=>prefix+source(ref)+'.'+fingerprint([ref.sender,ref.key])+'.'+at+'.img';
  const busy=new Set(), revoked=new Map();
  const denied=(ref,now)=>revoked.get(source(ref))>=now || (db &&
    db.prepare('SELECT 1 FROM retractions WHERE room=? AND upstream=?').get(ref.room,ref.upstream));
  const allowed=(ref,at,now)=>fresh(at,now) && !denied(ref,now) && (!db || (
    permitted(policy(property(db,'policy')),ref.room,ref.sender) && !masked(at,exclusions(db))));

  // Only the admitted, current, live event can consume a spool file.
  function admission(ref) {
    if (!db || !ref || ref.sender===self) return null;
    const event=fingerprint(['onebot11',self,ref.room,'message',ref.upstream]);
    const row=db.prepare(`SELECT e.media,e.happened FROM entries e JOIN ledger l ON l.room=e.room
      WHERE e.room=? AND e.sender=? AND e.upstream=? AND e.kind='message' AND e.mine=0
      AND e.hidden=0 AND e.legacy=0 AND l.event=? AND l.state='received'`)
      .get(ref.room,ref.sender,ref.upstream,event);
    if (!row || !allowed(ref,row.happened,clock())) return null;
    return list(parse(row.media)).some(m=>m?.kind==='image' && m.key===ref.key) ? row.happened : null;
  }

  async function remove(name) {
    try {
      const stat=await lstat(file(name));
      if (!stat.isFile() || stat.nlink!==1 || !owner(stat)) return false;
      await unlink(file(name));
      return true;
    } catch { return false; }
  }

  async function scan(target) {
    const now=clock();
    check(safeTime(now),'Invalid media clock');
    for (const [key,until] of revoked) if (until<now) revoked.delete(key);
    const withdrawn=new Set(revoked.keys());
    if (db && !target) {
      const rows=db.prepare('SELECT room,upstream FROM retractions WHERE at_ms>=?').iterate(now-TTL-5000);
      for (const r of rows) withdrawn.add(source(r));
    }
    let count=0,removed=0;
    for await (const entry of await opendir(file())) {
      if (!entry.isFile() || !entry.name.startsWith(prefix)) continue;
      const match=/^([a-f0-9]{64})\.[a-f0-9]{64}\.(\d{1,16})\.img(\.used)?$/.exec(entry.name.slice(prefix.length));
      if (!match) continue;
      const [,key,at,marker]=match;
      if (target ? key===target : !fresh(Number(at),now) || withdrawn.has(key)) {
        if (await remove(entry.name)) removed++;
      } else if (!marker) count++;
    }
    return {count,removed};
  }

  async function recall({room,upstream}={}) {
    if (!scope(room) || !messageId(upstream) || messageId(upstream)!==upstream) return 0;
    try {
      const key=source({room,upstream});
      revoked.set(key,clock()+TTL+5000);
      if (revoked.size>2048) revoked.delete(revoked.keys().next().value);
      return (await scan(key)).removed;
    } catch { return 0; }
  }

  async function prune() {
    try { return (await scan()).removed; } catch { return 0; }
  }

  // Called by an approved local provider before forwarding the original webhook.
  // A signed image identifier is not a filename and is never opened or fetched.
  async function stage({body,signature,key,bytes}={}) {
    if (busy.size>=concurrency || !hex(key) || !(body instanceof Uint8Array) ||
        body.byteLength>MAX_WEBHOOK_BYTES || !(bytes instanceof Uint8Array) || bytes.byteLength>MAX_BYTES) return false;
    let name,handle,claimed=false,written=false;
    try {
      const raw=Buffer.from(body);
      const event=decodeWebhook(raw,signature,secret,{selfId:self,now:clock(),maxAgeMs:TTL});
      if (!event || event.kind!=='message' || event.hidden || event.mine ||
          !event.media.some(m=>m.kind==='image' && m.key===key)) return false;
      const ref=reference({...event,key});
      if (!ref || !allowed(ref,event.at,clock())) return false;
      name=nameOf(ref,event.at);
      if (busy.has(name)) return false;
      busy.add(name);
      claimed=true;
      const data=Buffer.from(bytes);
      if (!imageType(data) || (await scan()).count+busy.size>MAX_FILES) return false;
      try { await lstat(file(name+'.used')); return false; } catch(e) { if (e.code!=='ENOENT') return false; }
      const eventHash=Buffer.from(digest(raw),'hex');
      const tag=sign(name,eventHash,data);
      handle=await open(file(name),'wx',0o600);
      await handle.writeFile(Buffer.concat([eventHash,tag,data]));
      await handle.close();
      written=!!allowed(ref,event.at,clock());
      return written;
    } catch { return false; }
    finally {
      if (handle && !written) {await handle.close().catch(()=>{});await remove(name);}
      if (claimed) busy.delete(name);
    }
  }

  async function readMedia(input,{signal,eventDigest}={}) {
    if (busy.size>=concurrency || signal?.aborted) return null;
    let name,handle,claimed=false,consumed=false;
    try {
      const ref=reference(input);
      const at=admission(ref);
      if (!at) return null;
      name=nameOf(ref,at);
      if (busy.has(name)) return null;
      busy.add(name);
      claimed=true;
      const stat=await lstat(file(name));
      if (signal?.aborted || !stat.isFile() || !owner(stat) || stat.nlink!==1 ||
          stat.size<=HEADER || stat.size>MAX_BYTES+HEADER) return null;
      handle=await open(file(name),constants.O_RDONLY | (constants.O_NOFOLLOW??0) | (constants.O_NONBLOCK??0));
      const current=await handle.stat();
      if (!same(stat,current) || !current.isFile() || current.nlink!==1 || !owner(current) ||
          current.size!==stat.size || signal?.aborted) return null;
      const marker=await open(file(name+'.used'),'wx',0o600);
      consumed=true;
      await marker.close();
      const data=Buffer.alloc(current.size);
      for (let pos=0;pos<data.length;) {
        if (signal?.aborted) return null;
        const {bytesRead}=await handle.read(data,pos,data.length-pos,pos);
        if (!bytesRead) return null;
        pos+=bytesRead;
      }
      const event=data.subarray(0,32),tag=data.subarray(32,HEADER),bytes=data.subarray(HEADER);
      if (!timingSafeEqual(tag,sign(name,event,bytes))) return null;
      if (eventDigest!==undefined && (!hex(eventDigest) || eventDigest!==event.toString('hex'))) return null;
      const mimeType=imageType(bytes);
      if (!mimeType || signal?.aborted || admission(ref)!==at) return null;
      const sticker=authorization(approveSticker,ref,event.toString('hex'),bytes);
      await handle.close();
      handle=null;
      if (!await remove(name)) return null;
      consumed=false;
      if (signal?.aborted || admission(ref)!==at) return null;
      const result={mimeType,bytes:Buffer.from(bytes)};
      if (sticker) result.sticker=sticker;
      return result;
    } catch { return null; }
    finally {
      if (handle) await handle.close().catch(()=>{});
      if (consumed) await remove(name);
      if (claimed) busy.delete(name);
    }
  }
  return Object.freeze({stage,readMedia,recall,prune});
}
