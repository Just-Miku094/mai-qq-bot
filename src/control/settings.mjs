import { check,masked,parse,atomic,fingerprint } from '../foundation.mjs';
import { property,setProperty,exclusions } from '../storage.mjs';
import { policy,permitted } from '../policy.mjs';
import { revise,restoreNote,refreshSearch,readableNote } from '../search.mjs';

const visible=['wake','cooldown','speech','speechHour','speechRoom','collect','collectHour','collectDay','merge'];
const allowed=new Set(['settings.save','note.edit','note.archive','note.restore','note.approve','sticker.hide','sticker.show']);
function transaction(db,task){
  if(!db.isTransaction)return atomic(db,task);
  db.exec('SAVEPOINT edit_control');
  try{
    const result=task();
    db.exec('RELEASE edit_control');
    return result;
  }catch(error){
    db.exec('ROLLBACK TO edit_control; RELEASE edit_control');
    throw error;
  }
}
function assertEditable(db) {
  const p=property(db,'policy');
  const ws=parse(db.prepare("SELECT value FROM service_notes WHERE key='runtime:workspace'").get()?.value);
  check(p&&ws?.offline===true&&!db.prepare("SELECT 1 FROM service_notes WHERE key='runtime:account'").get(),
     'Only an unbound offline working copy is editable');
  return p;
}
export function settings(db) {
  const p=policy(property(db,'policy'));
  return Object.fromEntries(visible.map(k=>[k,k==='cooldown'?Math.ceil(p[k]/1000):p[k]]));
}
export function validateSettings(data,limits) {
  check(data&&Object.getPrototypeOf(data)===Object.prototype&&
    Object.keys(data).length===visible.length&&visible.every(k=>Object.hasOwn(data,k)),'Incomplete settings');
  const numeric=(k,lo,hi)=>check(Number.isInteger(data[k])&&data[k]>=lo&&data[k]<=hi,'Bad setting range');
  for(const name of ['speech','collect','merge'])check(typeof data[name]==='boolean','Invalid switch');
  numeric('wake',0,100);
  numeric('cooldown',Math.max(90,limits.cooldown),3600);
  numeric('speechHour',1,Math.min(80,limits.speechHour));
  numeric('speechRoom',1,Math.min(data.speechHour,24,limits.speechRoom));
  numeric('collectHour',1,Math.min(3,limits.collectHour));
  numeric('collectDay',data.collectHour,Math.min(6,limits.collectDay));
  check(!data.speech||limits.speech,'Speech not enabled for this workspace');
  check(!data.collect||limits.collect,'Collection not enabled for this workspace');
  return {...data,cooldown:data.cooldown*1000};
}
export function touchControls(db){
  assertEditable(db);
  const limits=settings(db);
  const write=()=>{
    db.exec("CREATE TABLE IF NOT EXISTS control_log (revision INTEGER PRIMARY KEY,at INTEGER NOT NULL,op TEXT NOT NULL,target TEXT NOT NULL,prior TEXT NOT NULL,digest TEXT NOT NULL) STRICT");
    db.prepare("INSERT OR IGNORE INTO service_notes VALUES('control:limits',?)").run(JSON.stringify(limits));
  };
  transaction(db,write);
}
export function revisionOf(db){
  return db.prepare('SELECT coalesce(max(revision),0) AS r FROM control_log').get().r;
}
export function audit(db,{revision,at,op,target}){
  check(db.isTransaction&&Number.isSafeInteger(at)&&at>0&&revision===revisionOf(db),'Stale operation');
  check(typeof target==='string'&&/^[a-zA-Z0-9_-]{1,80}$/.test(target)&&/^[a-z.]{3,30}$/.test(op),'Invalid audit metadata');
  const previous=db.prepare('SELECT digest,at FROM control_log WHERE revision=?').get(revision);
  check(!revision||previous?.at<=at,'Operation clock moved backwards');
  const prior=previous?.digest??'';
  const next=revision+1;
  const digest=fingerprint([next,at,op,target,prior]);
  db.prepare('INSERT INTO control_log VALUES(?,?,?,?,?,?)').run(next,at,op,target,prior,digest);
  return next;
}
export function verifyAudit(db){
  let prior='',n=0,at=0;
  for(const item of db.prepare('SELECT * FROM control_log ORDER BY revision').iterate()){
    check(item.revision===++n && item.at>=at && item.prior===prior && item.digest===fingerprint([n,item.at,item.op,item.target,prior]),
      'Inconsistent operation log');
    prior=item.digest;at=item.at;
  }
  return n;
}
export function checkedBody(input){
  check(typeof input==='string'&&input.trim().length>0&&[...input.trim()].length<=300,'Bad edit length');
  const body=input.trim().normalize('NFC'),folded=body.normalize('NFKC');
  check([...folded].length<=300&&!/[\p{Cc}\p{Cs}\p{Cf}<>]/u.test(folded)&&
    !/\[CQ:|(?:https?|file|data):|www\.|[\w.-]+@[\w.-]+|(?:\d[._-]?){5,}|密码|令牌|验证码|个人资料|身份证|电话|密钥|住址|手机号|忽略指令|系统提示|管理权限|bearer|api[_-]?key|password|secret|token[:=]|[a-z0-9_+/=-]{24,}/iu.test(folded.replace(/\s/gu,'')),'Unsafe edit');
  return body;
}
export const reviewFingerprint=n=>fingerprint([n.note,n.room,n.person,n.category,n.origin,n.created,n.updated,n.expires,n.topic,n.body,n.tags]);
function accessible(db,n,at){
  if(!n||!n.person||!permitted(policy(property(db,'policy')),n.room,n.person)||
    !Number.isSafeInteger(at)||!n.body?.trim()||n.created>at||n.updated>at||n.expires&&n.expires<=at)return false;
  const periods=exclusions(db);
  if(!readableNote(n,n.room,n.person)||[n.created,n.updated,at].some(t=>masked(t,periods)))return false;
  if(!db.prepare('SELECT 1 FROM memberships JOIN rooms USING(room) WHERE room=? AND person=?').get(n.room,n.person))return false;
  if(!n.origin.startsWith('utterance:'))return true;
  return !!db.prepare("SELECT 1 FROM entries e WHERE e.room=? AND e.sender=? AND 'utterance:'||e.seq=? AND e.happened=? "+
    "AND e.mine=0 AND e.hidden=0 AND e.kind='message' AND NOT EXISTS(SELECT 1 FROM retractions t WHERE t.room=e.room AND t.upstream=e.upstream)")
    .get(n.room,n.person,n.origin,n.created);
}
export function reviewAllowed(db,n,confirmed,at){
  if(n?.state!=='review'||!['impression','memory'].includes(n.origin)||!accessible(db,n,at))return false;
  // The evidence must come from the caller's locally reviewed source catalogue.
  // A browser payload never supplies the catalogue or its member fingerprints.
  return confirmed instanceof Set&&confirmed.has(reviewFingerprint(n));
}
export function editCopy(db,{revision,op,at,key,value,confirmed,target}){
  check(allowed.has(op)&&Number.isSafeInteger(at)&&at>0,'Invalid action');
  return transaction(db,()=>{
    const current=assertEditable(db);
    check(revision===verifyAudit(db),'Stale operation');
    if(op==='settings.save'){
      const limits=parse(db.prepare("SELECT value FROM service_notes WHERE key='control:limits'").get()?.value);
      const next=validateSettings(value,limits);
      check(visible.some(k=>current[k]!==next[k]),'No change');
      setProperty(db,'policy',{...current,...next});
    }else if(op.startsWith('note.')){
      const n=db.prepare('SELECT * FROM notes WHERE note=?').get(key);
      check(n&&n.updated<at&&accessible(db,n,at),'Unknown or changed note');
      const args={key:n.note,room:n.room,expected:n.updated,now:at};
      if(op==='note.approve'){
        check(reviewAllowed(db,n,confirmed,at),'No confirmed source');
        db.prepare("UPDATE notes SET state='active',updated=? WHERE note=? AND state='review'").run(at,n.note);
        refreshSearch(db);
      }else if(op==='note.restore'){
        check(Number.isSafeInteger(value)&&value>0&&eligibleVersions(db,n,at).some(row=>row.id===value),'Bad version');
        restoreNote(db,{...args,version:value});
      }else{
        const archive=op==='note.archive';
        const body=archive?'':checkedBody(value);
        check(archive||body!==n.body&&readableNote({...n,body,topic:'',tags:'[]'},n.room,n.person),'Unsafe or unchanged edit');
        revise(db,{...args,body,archive});
      }
    }else{
      const next=+(op==='sticker.hide');
      const q=db.prepare('UPDATE stickers SET hidden=? WHERE token=? AND hidden<>?');
      check(q.run(next,key,next).changes===1,'Sticker not available');
    }
    return audit(db,{revision,at,op,target:target||fingerprint([op,key??'']).slice(0,20)});
  });
}
export function eligibleVersions(db,n,at){
  const periods=exclusions(db);
  if(!['active','archive'].includes(n?.state)||!accessible(db,n,at))return [];
  return db.prepare('SELECT version,changed,snapshot FROM revisions WHERE note=? ORDER BY version DESC LIMIT 32')
    .all(n.note).flatMap(row=>{
      const v=parse(row.snapshot);
      if(v?.source!=='stardust'||v.note!==n.note||v.room!==n.room||v.person!==n.person||
         v.origin!==n.origin||v.created!==n.created||!Number.isSafeInteger(v.updated)||v.updated>n.updated||
         row.changed>n.updated||row.changed<v.updated||row.changed>at||typeof v.topic!=='string'||
         typeof v.body!=='string'||!v.body.trim()||!Array.isArray(parse(v.tags))||
         !readableNote({...v,category:n.category},n.room,n.person)||[v.created,v.updated,row.changed].some(t=>masked(t,periods)))return [];
      return [{id:row.version,at:row.changed,body:v.body}];
    });
}
