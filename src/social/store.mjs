import {randomBytes} from 'node:crypto';
import {atomic, check, DAY, id, sign} from '../foundation.mjs';
import {policy,permitted} from '../policy.mjs';
import {property} from '../storage.mjs';

// The extension is optional. Importing this module never creates tables or changes user_version.
const schema = [
  "CREATE TABLE IF NOT EXISTS social_local (singleton INTEGER PRIMARY KEY CHECK(singleton=1), version INTEGER NOT NULL CHECK(version=1), material BLOB NOT NULL CHECK(length(material)=32)) STRICT",
  "CREATE TABLE IF NOT EXISTS social_items ("+
    "id TEXT PRIMARY KEY CHECK(length(id)=25 AND id NOT GLOB '*[^a-z]*'),"+
    "kind TEXT NOT NULL CHECK(kind IN('friend','draft')),"+
    "subject TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,"+
    "created INTEGER NOT NULL CHECK(created>=0),updated INTEGER NOT NULL CHECK(updated>=created),"+
    "expires INTEGER,revision INTEGER NOT NULL CHECK(revision>=1),"+
    "state TEXT NOT NULL,delivery TEXT NOT NULL CHECK(delivery IN('idle','reserved','held','confirmed','failed')),"+
    "CHECK(delivery='idle' OR state='approved'),"+
    "CHECK((kind='friend' AND substr(id,1,1)='f' AND length(subject)=64 AND title='' AND body='' "+
      "AND expires IS NOT NULL AND expires>created AND state IN('pending','approved','ignored','expired')) OR "+
      "(kind='draft' AND substr(id,1,1)='d' AND subject='' AND expires IS NULL AND length(title) BETWEEN 1 AND 48 "+
      "AND length(body) BETWEEN 1 AND 300 AND state IN('draft','approved','ignored')))) STRICT",
  "CREATE INDEX IF NOT EXISTS social_subject ON social_items(kind,subject,created DESC)",
  "CREATE INDEX IF NOT EXISTS social_review ON social_items(kind,state,updated DESC)",
  "CREATE TABLE IF NOT EXISTS social_seen (hash TEXT PRIMARY KEY CHECK(length(hash)=64), item TEXT NOT NULL REFERENCES social_items(id)) STRICT",
  "CREATE TABLE IF NOT EXISTS social_events ("+
    "item TEXT NOT NULL REFERENCES social_items(id),revision INTEGER NOT NULL CHECK(revision>=1),"+
    "at INTEGER NOT NULL,op TEXT NOT NULL CHECK(op IN('received','created','approve','ignore','undo','expired','reserve','held','confirmed','failed','resolve','recover')),"+
    "role TEXT NOT NULL CHECK(role IN('system','owner')),state TEXT NOT NULL,delivery TEXT NOT NULL, PRIMARY KEY(item,revision)) STRICT"
].join(';\n');

export const timeOK=value=>Number.isSafeInteger(value)&&value>=0&&value<8_640_000_000_000_000-30*DAY;
export const validId=value=>typeof value==='string'&&/^[fd][a-z]{24}$/.test(value);
export const validKey=value=>typeof value==='string'&&value.length<=512&&value.trim().length>0&&!/[\p{Cc}\p{Cs}]/u.test(value);

export function transact(db,fn){
  if(!db.isTransaction)return atomic(db,fn);
  // The caller may handle a conflict and continue its own transaction.
  db.exec('SAVEPOINT stardust_social_change');
  try{
    const value=fn();
    db.exec('RELEASE stardust_social_change');
    return value;
  }catch(error){
    db.exec('ROLLBACK TO stardust_social_change;RELEASE stardust_social_change');
    throw error;
  }
}

export function installSocial(db){
  return transact(db,()=>{
    db.exec(schema);
    db.prepare('INSERT INTO social_local SELECT 1,1,? WHERE NOT EXISTS(SELECT 1 FROM social_local)').run(randomBytes(32));
    check(db.prepare('SELECT 1 FROM social_local WHERE singleton=1 AND version=1 AND length(material)=32').get(),'Unsupported social schema');
    return {version:1};
  });
}

export function environment(db,now,actor=null){
  check(timeOK(now),'Invalid social clock');
  const p=policy(property(db,'policy'));
  const row=db.prepare('SELECT material FROM social_local WHERE singleton=1 AND version=1').get();
  check(row?.material?.length===32,'Missing social installation');
  const tag=(...values)=>sign(row.material,JSON.stringify(values));
  const subject=user=>tag('friend',user);
  const blocked=new Set([...p.blocked,...p.privateDeny].map(subject));
  const owner=!!(p.owner&&actor?.role==='owner'&&typeof actor.person==='string'&&id(actor.person)===p.owner&&
    (actor.room===undefined||actor.room==='private:'+p.owner)&&permitted(p,'private:'+p.owner,p.owner));
  return {p,now,owner,subject,tag,blocked};
}

export function requireOwner(env) {
  check(env.owner,'Owner authorization required');
}

function letters(hex,n){
  return [...Buffer.from(hex.slice(0,n*2),'hex')].map(x=>String.fromCharCode(97+x%26)).join('');
}
export const makeId=kind=>(kind==='friend'?'f':'d')+letters(randomBytes(24).toString('hex'),24);
export const labelFor=hash=>'访客 · '+letters(hash,6).toUpperCase();

export function loadItem(db,id,revision,now){
  check(validId(id)&&Number.isSafeInteger(revision)&&revision>0,'Invalid social reference');
  const row=db.prepare('SELECT * FROM social_items WHERE id=? AND revision=?').get(id,revision);
  check(row&&row.updated<=now,'Stale social revision');
  return row;
}
export function expired(row,now){
  return row.kind==='friend'&&row.delivery==='idle'&&now>=row.expires;
}

function record(db,row,op,role){
  db.prepare('INSERT INTO social_events VALUES(?,?,?,?,?,?,?)')
    .run(row.id,row.revision,row.updated,op,role,row.state,row.delivery);
  return row;
}
export function insert(db,{kind,subject='',title='',body='',at,now,expires=null}){
  const state=kind==='draft'?'draft':now>=expires?'expired':'pending';
  const row=db.prepare("INSERT INTO social_items VALUES(?,?,?,?,?,?,?,?,1,?,'idle') RETURNING *")
    .get(makeId(kind),kind,subject,title,body,at,now,expires,state);
  return record(db,row,kind==='friend'?'received':'created','system');
}
export function change(db,row,now,op,{state=row.state,delivery=row.delivery,role='owner'}={}){
  const updated=db.prepare('UPDATE social_items SET revision=revision+1,state=?,delivery=?,updated=? '+
    'WHERE id=? AND revision=? AND updated<=? RETURNING *').get(state,delivery,now,row.id,row.revision,now);
  check(updated,'Stale social revision');
  return record(db,updated,op,role);
}
