// Private, offline, opt-in migration. The preview and the chat bridge never load these files.
import { createHash } from 'node:crypto';
import { constants,openSync,closeSync,fstatSync,lstatSync,readSync,realpathSync,readdirSync } from 'node:fs';
import { join,resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { atomic,check,digest,fingerprint,id,parse,HOUR } from '../src/foundation.mjs';
import { open,property,verifyStorage,writableRuntime } from '../src/storage.mjs';
import { importStickerBytes,stickerFor,sensitiveSticker } from '../src/library.mjs';
import { picture } from '../src/ports/media.mjs';
import { MAX_BYTES } from '../src/bridge/formats.mjs';
import { favouriteType } from './favourite-format.mjs';
import { verify } from './verify.mjs';
import { fileHash } from './receipt.mjs';

const hash=s=>typeof s==='string' && /^[0-9a-f]{64}$/.test(s);
const requireVault=ok=>check(ok,'Invalid private sticker vault');
const exact=(o,names)=>o && typeof o==='object' && !Array.isArray(o) &&
  Object.keys(o).length===names.split(' ').length && names.split(' ').every(k=>Object.hasOwn(o,k));
const maxFile=4*1024*1024;
const privateMode=s=>!process.getuid || (s.uid===process.getuid() && !(s.mode&0o077));

function readPrivate(file,cap) {
  const s=lstatSync(file);
  requireVault(s.isFile() && s.nlink===1 && privateMode(s) && s.size>0 && s.size<=cap);
  const fd=openSync(file,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
  try {
    const f=fstatSync(fd);
    requireVault(f.isFile() && f.nlink===1 && privateMode(f) && s.ino===f.ino && s.dev===f.dev && f.size===s.size);
    const b=Buffer.alloc(f.size);
    for(let i=0;i<b.length;){
      const n=readSync(fd,b,i,b.length-i,null);
      requireVault(n>0);
      i+=n;
    }
    requireVault(fstatSync(fd).size===b.length);
    return b;
  } finally { closeSync(fd); }
}

function inventory(directory,pin) {
  const root=resolve(directory),dir=lstatSync(root);
  requireVault(hash(pin) && dir.isDirectory() && privateMode(dir) && realpathSync(root)===root);
  const bytes=readPrivate(join(root,'index.json'),128*1024);
  requireVault(digest(bytes)===pin);
  const index=parse(bytes.toString('utf8'));
  requireVault(exact(index,'account checkedAt format items') && index.format===1 && hash(index.account) &&
    Number.isSafeInteger(index.checkedAt) && index.checkedAt>0 &&
    Array.isArray(index.items) && index.items.length>0 && index.items.length<=500);
  const files=new Set(['index.json']),keys=new Set();
  let total=0;
  for(const item of index.items) {
    requireVault(exact(item,'edited hash key size') && hash(item.key) && hash(item.hash) && typeof item.edited==='boolean' &&
      !keys.has(item.key) && !files.has(item.hash) && Number.isSafeInteger(item.size) && item.size>=12 && item.size<=maxFile);
    files.add(item.hash);
    keys.add(item.key);
    total+=item.size;
  }
  requireVault(total<=128*1024*1024);
  const names=readdirSync(root);
  requireVault(names.length===files.size && names.every(name=>files.has(name)));
  return {root,index};
}

function catalog(db,account) {
  const owners=db.prepare("SELECT DISTINCT sender FROM entries WHERE mine=1 AND sender NOT IN ('self','') LIMIT 2").all();
  // Some legacy installations store only the literal "self". Each matched
  // resource still has to carry the exact account from the pinned inventory.
  requireVault(owners.length===0 || (owners.length===1 && id(owners[0].sender) && digest(owners[0].sender)===account));
  const entries=new Map();
  let hidden=0,visible=0;
  for(const r of db.prepare('SELECT token,resource,purpose,tags,hidden FROM stickers').iterate()){
    if (r.hidden!==0) { hidden++; continue; }
    visible++;
    if (r.token!==r.resource) continue;
    const match=/^([1-9]\d{4,19})_0_0_0_([A-F0-9]{32})_0_0$/.exec(r.token);
    if (match && digest(match[1])===account) entries.set(digest(r.token),{...r,md5:match[2].toLowerCase()});
  }
  return {entries,hidden,visible};
}

function insert(db,token,bytes,mimeType) {
  requireVault(importStickerBytes(db,token,{bytes,mimeType}));
  const copy=picture(stickerFor(db,token),'onebot');
  requireVault(copy.mimeType===mimeType && copy.bytes.equals(bytes));
}

// A pinned collection can outlive an individual favourite. Consult an independent,
// current, operator-provided membership record before opening any of the image files.
function membership(proof,index,now) {
  requireVault(exact(proof,'account checkedAt format items') && proof.format===1 && proof.account===index.account &&
    Number.isSafeInteger(now) && Number.isSafeInteger(proof.checkedAt) && proof.checkedAt>=index.checkedAt &&
    proof.checkedAt<=now && now-proof.checkedAt<=HOUR/4 && Array.isArray(proof.items) && proof.items.length<=500);
  const current=new Map();
  for(const item of proof.items){
    requireVault(exact(item,'edited key label') && hash(item.key) && hash(item.label) &&
      typeof item.edited==='boolean' && !current.has(item.key));
    current.set(item.key,item);
  }
  return current;
}

function scan(db,{directory,pin,visibility},now,accept) {
  const {root,index}=inventory(directory,pin);
  const current=membership(visibility,index,now);
  const {entries,hidden,visible}=catalog(db,index.account);
  const counts={visible,hidden,unmatched:visible,withdrawn:0,verified:0,oversize:0,invalid:0,unedited:0,restricted:0,
    eligible:0,formats:{jpeg:0,png:0,gif:0,webp:0}};
  for(const item of index.items) {
    if (!current.has(item.key)) { counts.withdrawn++; continue; }
    // If a current claim conflicts with the snapshot, fail closed.
    const r=entries.get(item.key),visibleItem=current.get(item.key);
    requireVault(r && fingerprint([r.purpose,parse(r.tags)])===visibleItem.label);
    const bytes=readPrivate(join(root,item.hash),item.size);
    // The legacy resource contains MD5. Trust the independently pinned SHA-256 first.
    requireVault(bytes.length===item.size && digest(bytes)===item.hash &&
      createHash('md5').update(bytes).digest('hex')===r.md5);
    counts.verified++;
    counts.unmatched--;
    if (bytes.length>MAX_BYTES) { counts.oversize++; continue; }
    const mime=favouriteType(bytes);
    if (!mime) { counts.invalid++; continue; }
    if (!item.edited || !visibleItem.edited) { counts.unedited++; continue; }
    const tags=parse(r.tags);
    if (!r.purpose.trim() || !Array.isArray(tags) || tags.some(x=>typeof x!=='string') ||
        sensitiveSticker(r.purpose,tags)) { counts.restricted++; continue; }
    accept(r.token,bytes,mime,item.hash);
    counts.eligible++;
    counts.formats[mime.slice(6)]++;
  }
  return {counts,index};
}

// Exercise only the sticker table in memory. No account binding or working copy,
// even if the snapshot contains unresolved historical output.
export function auditStickerVault(folder,options,now=Date.now()) {
  const file=join(folder,'stardust.sqlite'),before=fileHash(file);
  verify(folder);
  const db=open(file,{readOnly:true});
  try {
    const scratch=open(':memory:',{create:true});
    try {
      const row=scratch.prepare("INSERT INTO stickers VALUES(?,?,'','[]',0,0,0,0,0)");
      const {counts}=scan(db,options,now,(token,bytes,mime)=>{
        row.run(token,token);
        insert(scratch,token,bytes,mime);
      });
      verifyStorage(scratch);
      requireVault(fileHash(file)===before);
      return counts;
    } finally { scratch.close(); }
  } finally { db.close(); }
}

// For a one-time, operator-approved batch. Return only the digests that
// satisfy every original, membership, description, edit and size check.
// This list stays in private memory and is reverified during restoration.
export function approvedBatch(folder,options,{selfId,now,confirmed}={}){
  const user=id(selfId);
  requireVault(confirmed===true&&user&&Number.isSafeInteger(now));
  const source=verify(folder),file=join(folder,'stardust.sqlite');
  requireVault(!source.totals.ackRequired&&now>=source.at&&now-source.at<=HOUR/4&&
    options?.visibility?.checkedAt>=source.at&&options.visibility.account===digest(user));
  const db=open(file,{readOnly:true});
  try{
    const approved=[];
    const {counts}=scan(db,options,now,(_token,_bytes,_mime,key)=>approved.push(key));
    requireVault(counts.eligible===approved.length&&new Set(approved).size===approved.length);
    return approved;
  }finally{db.close();}
}

// Called only while staging a fresh workspace. Any failure discards the whole staging directory.
// A pinned receipt is not consent. Only explicitly approved SHA-256 digests may be installed.
export function restoreApprovedStickers(db,options,selfId,now) {
  const account=id(selfId);
  writableRuntime(db,account);
  const stamp=key=>parse(db.prepare('SELECT value FROM service_notes WHERE key=?').get('runtime:'+key)?.value);
  const created=property(db,'at');
  requireVault(account && stamp('account')?.account===account && stamp('account')?.created===now &&
    stamp('workspace')?.created===now &&
    Number.isSafeInteger(now) && Number.isSafeInteger(created) && now>=created && now-created<=HOUR/4 &&
    !db.prepare('SELECT 1 FROM clip_store LIMIT 1').get() && !db.prepare('SELECT 1 FROM ledger LIMIT 1').get() &&
    !db.prepare("SELECT 1 FROM archive WHERE family='outbox' AND coalesce(json_extract(payload,'$.state'),'') NOT IN ('sent','failed') LIMIT 1").get());
  requireVault(exact(options,'approved directory pin visibility'));
  const {approved,visibility}=options;
  requireVault(visibility?.checkedAt>=created);
  requireVault(Array.isArray(approved) && approved.length>0 && approved.length<=500 && approved.every(hash));
  const allowed=new Set(approved),pending=[];
  requireVault(allowed.size===approved.length);
  const {index}=scan(db,options,now,(token,bytes,mime,key)=>{
    if (allowed.delete(key)) pending.push({token,bytes,mime});
  });
  requireVault(!allowed.size && index.account===digest(account));
  atomic(db,()=>{
    for(const {token,bytes,mime} of pending) insert(db,token,bytes,mime);
    verifyStorage(db);
  });
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  try {
    const [folder,directory,pinFile,visibilityFile]=process.argv.slice(2);
    requireVault(process.argv.length===6 && realpathSync(pinFile)===resolve(pinFile) &&
      realpathSync(visibilityFile)===resolve(visibilityFile));
    const pin=readPrivate(pinFile,66).toString('utf8').trim();
    const visibility=parse(readPrivate(visibilityFile,128*1024).toString('utf8'));
    console.log(JSON.stringify(auditStickerVault(folder,{directory,pin,visibility})));
  } catch {
    console.error('Sticker audit halted. No workspace created.');
    process.exitCode=1;
  }
}
