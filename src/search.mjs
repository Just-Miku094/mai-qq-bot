import { atomic, check, scope, id, compact, parse, list, masked } from './foundation.mjs';
import { exclusions, property } from './storage.mjs';
import { permitted, policy } from './policy.mjs';

function transaction(db,fn) {return db.isTransaction?fn():atomic(db,fn);}
function entry(row) {
  return [row.topic,row.body,...list(parse(row.tags))].filter(Boolean).join('\n').normalize('NFC');
}
// Both direct recall and full-text lookup use this rule. Blank ownership is
// shared subject matter only, never a speaker's profile or instructions.
export function readableNote(row,room,person) {
  const s=scope(room);
  if(!s||row.room!==s.key||(row.person&&row.person!==person)||(s.kind==='private'&&s.id!==person))return false;
  if(!row.person&&!['fact','project','episode'].includes(row.category))return false;
  const text=entry(row).normalize('NFKC').replace(/[\s\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu,'');
  if(!row.person&&/我喜欢|我不喜欢|我的|我叫|只有你|私聊|不要告诉|别说出去/u.test(text))return false;
  return s.kind!=='group'||!/(?:私信|私聊|不公开|别告诉|别外传|家庭住址|身份证|微信号|真名|本名|密码|密钥|验证码|联系方式|〔编号〕|〔已隐藏〕|(?:\d[.-]?){5,}|(?:QQ|账号|扣扣号?|群号|UIN)[:=#]?\d+)/iu.test(text);
}

const sourceVisible="EXISTS(SELECT 1 FROM rooms r WHERE r.room=n.room) "+
  "AND NOT EXISTS(SELECT 1 FROM exclusions e WHERE (n.created>e.after_ms AND n.created<=e.through_ms) OR (n.updated>e.after_ms AND n.updated<=e.through_ms)) "+
  "AND (substr(n.origin,1,10)<>'utterance:' OR EXISTS(SELECT 1 FROM entries e WHERE e.room=n.room AND e.sender=n.person "+
  "AND e.seq=cast(substr(n.origin,11) AS INTEGER) AND n.origin='utterance:'||e.seq AND e.mine=0 AND e.hidden=0 "+
  "AND e.kind='message' AND e.happened=n.created "+
  "AND NOT EXISTS(SELECT 1 FROM retractions t WHERE t.room=e.room AND t.upstream=e.upstream)))";
const allowed="n.state='active' AND "+sourceVisible;
export function refreshSearch(db) {
  return transaction(db,()=>{
    const pending=db.prepare('SELECT key FROM pending_index ORDER BY key').all();
    const remove=db.prepare('DELETE FROM note_search WHERE key=?');
    const insert=db.prepare('INSERT INTO note_search(key,room,content) VALUES(?,?,?)');
    const fetch=db.prepare('SELECT * FROM notes n WHERE n.note=? AND '+allowed);
    const clear=db.prepare('DELETE FROM pending_index WHERE key=?');
    for (const {key} of pending) {
      remove.run(key);
      const row=fetch.get(key);
      if(row)insert.run(key,row.room,entry(row));
      clear.run(key);
    }
    return pending.length;
  });
}
export function checkSearch(db) {
  check(!db.prepare('SELECT key FROM pending_index LIMIT 1').get(),'Search is out of date');
  const rows=db.prepare('SELECT * FROM notes n WHERE '+allowed+' ORDER BY n.note').all();
  const index=db.prepare('SELECT key,room,content FROM note_search ORDER BY key').all();
  check(rows.length===index.length && rows.every((r,i)=>r.note===index[i].key && r.room===index[i].room && entry(r)===index[i].content),
    'Search projection mismatch');
  return index.length;
}
export function findNotes(db,{room,person='',query,limit=10,at=Date.now()}) {
  const s=scope(room);
  const term=compact(query,120);
  if(!s||!term||!Number.isSafeInteger(at)||at<0||s.kind==='private'&&person!==s.id||person&&!id(person))return [];
  const configured=property(db,'policy');
  if(configured&&!permitted(policy(configured),s.key,person))return [];
  const rows=Number.isInteger(limit)?Math.min(50,Math.max(1,limit)):10;
  const multi=[...term].length>=3;
  const condition=multi?'note_search MATCH ?':'instr(lower(z.content),lower(?))>0';
  const needle=multi?'"'+term.replaceAll('"','""')+'"':term;
  // Always enforce the source of truth even between edits and the next index update.
  const statement='SELECT n.note,n.room,n.person,n.topic,n.body,n.tags,n.category,n.updated FROM note_search z JOIN notes n ON n.note=z.key '+
    'WHERE '+condition+' AND n.room=? AND z.room=n.room AND (n.person=? OR n.person=?) '+
    'AND n.created<=? AND n.updated<=? AND (n.expires IS NULL OR n.expires=0 OR n.expires>?) AND '+allowed+
    ' AND NOT EXISTS(SELECT 1 FROM pending_index p WHERE p.key=n.note) ORDER BY n.updated DESC,n.note';
  const result=[];
  for(const row of db.prepare(statement).iterate(needle,s.key,person,'',at,at,at)) {
    if(!readableNote(row,s.key,person))continue;
    const {note,topic,body,category,updated}=row;
    result.push({note,topic,body,category,updated});
    if(result.length===rows)break;
  }
  return result;
}

export function saveRevision(db,row,changed,source) {
  const {note,room,person,origin,created,updated,body,topic,tags}=row;
  const version=db.prepare('SELECT coalesce(max(version),0)+1 AS v FROM revisions WHERE note=?').get(note).v;
  const snapshot=JSON.stringify({source,note,room,person,origin,created,updated,body,topic,tags});
  db.prepare('INSERT INTO revisions VALUES(?,?,?,?)').run(note,version,changed,snapshot);
  return version;
}

// Edits are explicit local operations. The public preview has no mutation interface.
export function revise(db,{key,room,expected,body,archive=false,now=Date.now()}) {
  check(scope(room)&&Number.isSafeInteger(now)&&now>expected,'Invalid edit request');
  const value=compact(body,5000);
  check(archive||value,'Empty edit');
  return transaction(db,()=>{
    const note=db.prepare('SELECT * FROM notes n WHERE n.note=? AND n.room=? AND n.updated=? AND '+allowed).get(key,room,expected);
    check(note&&!masked(now,exclusions(db)),'Review newer version first');
    const version=saveRevision(db,note,now,'stardust');
    db.prepare('UPDATE notes SET body=?,topic=?,tags=?,state=?,updated=? WHERE note=?')
      .run(archive?note.body:value,'','[]',archive?'archive':'active',now,key);
    refreshSearch(db);return version;
  });
}
export function restoreNote(db,{key,room,expected,version,now=Date.now()}) {
  return transaction(db,()=>{
    check(scope(room)&&Number.isSafeInteger(now)&&now>expected,'Invalid restoration');
    const row=db.prepare("SELECT * FROM notes n WHERE n.note=? AND n.room=? AND n.state IN ('active','archive') AND n.updated=? AND "+
      sourceVisible).get(key,room,expected);
    const previous=db.prepare('SELECT snapshot,changed FROM revisions WHERE note=? AND version=?').get(key,version);
    const old=parse(previous?.snapshot);
    const periods=exclusions(db);
    check(row&&old?.source==='stardust'&&old.note===row.note&&old.room===row.room&&old.person===row.person&&
      old.origin===row.origin&&old.created===row.created&&Number.isSafeInteger(old.updated)&&old.updated<=row.updated&&
      Number.isSafeInteger(previous.changed)&&previous.changed<=row.updated&&
      ![old.updated,previous.changed,now].some(at=>masked(at,periods))&&typeof old.body==='string'&&
      typeof old.topic==='string'&&Array.isArray(parse(old.tags)),'Version unavailable');
    const next=saveRevision(db,row,now,'stardust');
    db.prepare("UPDATE notes SET body=?,topic=?,tags=?,state='active',updated=? WHERE note=?").run(old.body,old.topic,old.tags,now,key);
    refreshSearch(db);
    return next;
  });
}
