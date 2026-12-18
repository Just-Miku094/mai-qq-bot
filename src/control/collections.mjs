import {CHINA,DAY,check,compact,digest,fingerprint,id,masked,parse,scope} from '../foundation.mjs';
import {exclusions,property,writableRuntime} from '../storage.mjs';
import {policy,permitted} from '../policy.mjs';
import {readableNote,restoreNote,revise} from '../search.mjs';
import {sensitiveSticker} from '../library.mjs';
import {checkedBody,eligibleVersions} from './settings.mjs';
import {MAX_BYTES} from '../bridge/formats.mjs';
import {favouriteType} from '../../tools/favourite-format.mjs';

const pageSize=12;
const categories=new Set(['fact','episode','project','profile','preference','rule','commitment','impression']);
const validHash=x=>typeof x==='string'&&/^[0-9a-f]{64}$/.test(x);
const time=x=>Number.isSafeInteger(x)&&x>0;
const ensure=ok=>check(ok,'Unavailable collection item');
const fold=x=>x.normalize('NFKC').toLowerCase().replace(/[\s\p{Cf}]/gu,'');
const match=(q,...values)=>!q||values.some(v=>fold(v).includes(q));
function fields(params,keys){
  ensure(params&&typeof params==='object'&&!Array.isArray(params)&&
    [Object.prototype,null].includes(Object.getPrototypeOf(params))&&
    Object.keys(params).every(key=>keys.includes(key)));
}
// Never include raw profiles, free-form URLs, credentials or media paths in a response.
function plain(value,max){
  return typeof value==='string'&&value.length<=max&&!/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)&&
    !/(?:https?|file|ftp|data|javascript|blob|mailto):|www\.|\/\/|\\|\[cq:|@[^@]+\.|base64|(?:api[_-]?key|access[_-]?token|private[_-]?key|password|passwd|secret|bearer|authorization|cookie|token[:=]|signature=|(?:sk-|ghp_|gho_|github_pat_|AIza)[\w-]{8,})|(?:密码|密钥|秘钥|口令|验证码|令牌|凭据|访问码)|[a-z0-9_+/=-]{24,}/iu.test(fold(value));
}
const label=(s,fallback)=>plain(s,96)&&s.trim()?compact(s,64):fallback;
const cleanTags=tags=>Array.isArray(tags)&&tags.length<=24&&tags.every(x=>plain(x,60));
function safeNote(n){
  return plain(n.body,4096)&&n.body.trim()&&plain(n.topic,400)&&cleanTags(parse(n.tags));
}
function windowOf(items,{page=1}){
  ensure(Number.isSafeInteger(page)&&page>=1&&page<=10000);
  const pages=Math.max(1,Math.ceil(items.length/pageSize));
  page=Math.min(page,pages);
  return {items:items.slice((page-1)*pageSize,page*pageSize),page,pages,total:items.length};
}
function filters(op,params){
  const allowed=op==='stickers'?['active','paused']:op==='people'?['friends']:['active','archive'];
  fields(params,['page','state','q',...(op==='stickers'?[]:['room','person'])]);
  const {room='',person='',q='',state='all'}=params;
  ensure((!room&&room===''||scope(room))&&(person===''||room&&person&&id(person)===person)&&
    typeof q==='string'&&q.length<=80&&(state==='all'||allowed.includes(state)));
  return {room,person,q:fold(q),state};
}
const noteKey=n=>fingerprint(['note',n.note,n.room,n.person,n.created,n.updated,n.expires,n.state,
  n.origin,n.category,n.topic,n.body,n.tags]);

// The receiver supplies the account, directory and approval set. The browser
// cannot select a source database, pass raw database keys or grant approval.
export function createCollections(db,{selfId,clock=Date.now,inbox,approved}){
  ensure(id(selfId)&&inbox&&typeof clock==='function'&&approved instanceof Set);
  const account=id(selfId);
  const binding=db.prepare("SELECT value FROM service_notes WHERE key='runtime:account'");
  function access(){
    writableRuntime(db,account);
    ensure(parse(binding.get()?.value)?.account===account);
    const at=clock();
    ensure(time(at));
    return {at,periods:exclusions(db),p:policy(property(db,'policy'))};
  }
  function directory(env,wanted){
    const {p}=env;
    const rooms=new Map(),members=new Map();
    for(const r of inbox.rooms().rooms){
      const s=scope(r.room);
      if(!s||!inbox.has(s.key))continue;
      if(s.kind==='group'){
        if(p.groupDeny.includes(s.id)||!(p.groupAllow.includes(s.id)||p.openGroups&&!p.groupAllow.length))continue;
      }else if(!permitted(p,s.key,s.id)||s.id===account)continue;
      rooms.set(s.key,{room:s.key,type:s.kind,number:s.id,name:label(r.name,s.id)});
    }
    if(wanted)ensure(rooms.has(wanted));
    for(const room of wanted?[wanted]:rooms.keys()){
      const set=new Map();
      for(const m of inbox.members(room)){
        const person=m.person;
        if(!person||id(person)!==person||person===account||!permitted(p,room,person))continue;
        if(!time(m.at)||m.at>env.at||masked(m.at,env.periods)||!Number.isSafeInteger(m.count)||m.count<=0)continue;
        set.set(person,{room,person,name:label(m.name,person),count:m.count,at:m.at,friend:m.friend===true,notes:0});
      }
      members.set(room,set);
    }
    return {rooms,members};
  }
  const hasMember=db.prepare('SELECT 1 FROM memberships WHERE room=? AND person=?');
  const source=db.prepare("SELECT 1 FROM entries e WHERE room=? AND sender=? AND 'utterance:'||seq=? AND happened=? "+
    "AND hidden=0 AND mine=0 AND kind='message' AND NOT EXISTS(SELECT 1 FROM retractions t WHERE t.room=e.room AND t.upstream=e.upstream)");
  function visible(n,env,dir){
    if(!dir.rooms.has(n.room)||!['active','archive'].includes(n.state)||!categories.has(n.category)||
      !time(n.created)||!time(n.updated)||n.created>n.updated||n.updated>env.at||n.expires&&n.expires<=env.at||
      [n.created,n.updated].some(at=>masked(at,env.periods))||!safeNote(n))return false;
    const s=scope(n.room);
    if(!readableNote(n,n.room,n.person||(s.kind==='private'?s.id:'')))return false;
    // An unowned legacy item is at most a read-only shared topic.
    if(!n.person)return n.origin==='memory'&&n.state==='active'&&
      (s.kind==='group'||dir.members.get(n.room)?.has(s.id));
    if(!dir.members.get(n.room)?.has(n.person)||!hasMember.get(n.room,n.person))return false;
    if(n.origin.startsWith('utterance:'))return !!source.get(n.room,n.person,n.origin,n.created);
    return n.origin==='memory'||n.origin==='impression';
  }
  const snapshot=db.prepare('SELECT snapshot FROM revisions WHERE note=? AND version=?');
  function versions(n,at){
    return eligibleVersions(db,n,at).flatMap(row=>{
      const old=parse(snapshot.get(n.note,row.id)?.snapshot);
      if(!old||!time(old.updated)||old.updated<n.created||!safeNote(old))return [];
      return [{version:fingerprint([noteKey(n),row.id,row.at,old]),at:row.at,body:old.body,id:row.id}];
    });
  }
  function targets(params,env){
    const {room,person,key}=params;
    ensure(scope(room)&&person&&person===id(person)&&validHash(key));
    const dir=directory(env,room);
    for(const n of db.prepare('SELECT * FROM notes WHERE room=? AND person=?').iterate(room,person)){
      if(noteKey(n)===key&&visible(n,env,dir))return n;
    }
    ensure(false);
  }
  // Calculate only the visible page. No global profile scores or activity from
  // another conversation are ever joined into a speaker's local record.
  const counts=db.prepare('SELECT CAST((e.happened-?)/? AS INTEGER) bucket,count(*) n FROM entries e '+
    'WHERE e.room=? AND e.sender=? AND e.happened BETWEEN ? AND ? AND e.hidden=0 AND e.mine=0 '+
    "AND e.kind='message' AND e.seq>0 "+
    'AND NOT EXISTS(SELECT 1 FROM exclusions x WHERE e.happened>x.after_ms AND e.happened<=x.through_ms) '+
    'AND NOT EXISTS(SELECT 1 FROM retractions r WHERE r.room=e.room AND r.upstream=e.upstream) GROUP BY bucket');
  function activity(row,at){
    const from=(Math.floor((at+CHINA)/DAY)-13)*DAY-CHINA;
    const trend=Array(7).fill(0);
    let prior=0;
    for(const {bucket,n} of counts.iterate(from,DAY,row.room,row.person,from,at)){
      if(bucket<7)prior+=n;
      else trend[bucket-7]=n;
    }
    return {...row,trend,prior};
  }
  function memory(op,params,env){
    const {room,person,q,state}=filters(op,params);
    const {rooms,members}=directory(env,room);
    const items=[];
    if(person)ensure(members.get(room)?.has(person));
    const rows=db.prepare("SELECT * FROM notes WHERE state IN ('active','archive')"+
      (room?' AND room=?':'')+(person?' AND person=?':'')+' ORDER BY updated DESC,note');
    for(const n of rows.iterate(...[room,person].filter(Boolean))){
      if(!visible(n,env,{rooms,members}))continue;
      const m=members.get(n.room)?.get(n.person);
      if(n.state==='active'&&m)m.notes++;
      if(op!=='notes'||state!=='all'&&state!==n.state)continue;
      const name=m?.name??'会话话题',tags=parse(n.tags);
      if(!match(q,n.body,n.topic,...tags,name,n.person,rooms.get(n.room).name))continue;
      // No historical or unverified archive can be promoted. Only an available
      // version created by an explicit, local edit is eligible for restoration.
      if(n.state==='archive'&&!versions(n,env.at).length)continue;
      items.push({room:n.room,person:n.person,name,category:n.category,topic:n.topic,body:n.body,
        tags:tags.slice(0,6),state:n.state,key:noteKey(n),updated:n.updated,expires:n.expires,
        editable:!!m&&n.state==='active'&&n.updated<env.at&&!masked(env.at,env.periods)});
    }
    if(op==='people'){
      for(const set of members.values())for(const m of set.values()){
        if((!person||person===m.person)&&(state==='all'||m.friend)&&match(q,m.name,m.person,rooms.get(m.room).name))items.push(m);
      }
      items.sort((a,b)=>b.at-a.at||b.count-a.count);
    }
    const page=windowOf(items,params);
    if(op==='people')page.items=page.items.map(m=>activity(m,env.at));
    const choices=room?[...members.get(room).values()].map(({person,name})=>({person,name})):[];
    return {...page,rooms:[...rooms.values()],members:choices,at:env.at};
  }
  const clips=db.prepare("SELECT s.token,s.resource,s.purpose,s.tags,s.uses,s.hidden,s.last_used,s.collected,c.media_type FROM stickers s "+
    "JOIN clip_store c ON c.room='library' AND c.kind='sticker' AND c.token=s.resource "+
    "WHERE (c.expires=0 OR c.expires>?) AND length(c.data) BETWEEN 20 AND ? "+
    "AND c.media_type IN ('image/jpeg','image/png','image/gif','image/webp') "+
    "AND NOT EXISTS(SELECT 1 FROM stickers d WHERE d.resource=s.resource AND d.token<>s.token) "+
    "ORDER BY s.last_used DESC,s.uses DESC,s.collected DESC,s.token");
  const marker=db.prepare('SELECT value FROM service_notes WHERE key=?');
  const blob=db.prepare("SELECT data FROM clip_store WHERE room='library' AND kind='sticker' AND token=?");
  function* catalogue(at){
    for(const row of clips.iterate(at,MAX_BYTES)){
      if(!validHash(row.resource)||!approved.has(row.resource)||![0,1].includes(row.hidden)||!row.purpose.trim())continue;
      const tags=parse(row.tags);
      if(!cleanTags(tags)||!plain(row.purpose,400)||sensitiveSticker(row.purpose,tags))continue;
      const subject=JSON.stringify(fingerprint([account,row.token,row.resource,row.purpose,row.tags,row.media_type]));
      const mark='control:sticker:'+fingerprint([account,row.token]);
      const existing=marker.get(mark);
      if(row.hidden?existing?.value!==subject:existing)continue;
      const key=fingerprint(['sticker',subject,row.hidden]);
      yield {row,tags,mark,subject,key};
    }
  }
  function image(row){
    const raw=blob.get(row.resource)?.data;
    if(!raw||raw.length>MAX_BYTES)return null;
    const bytes=Buffer.from(raw.buffer,raw.byteOffset,raw.byteLength);
    return digest(bytes)===row.resource&&favouriteType(bytes)===row.media_type?bytes:null;
  }
  function sticker(params,at){
    fields(params,['key']);
    ensure(validHash(params.key));
    for(const item of catalogue(at))if(item.key===params.key){
      const bytes=image(item.row);
      ensure(bytes);
      return {...item,bytes};
    }
    ensure(false);
  }
  function stickers(params,at){
    const {q,state}=filters('stickers',params);
    const items=[];
    for(const {row,tags,key} of catalogue(at)){
      const status=row.hidden?'paused':'active';
      if(state!=='all'&&status!==state||!match(q,row.purpose,...tags))continue;
      items.push({key,state:status,purpose:row.purpose,tags:tags.slice(0,6),uses:row.uses,
        last:row.last_used,collected:row.collected,mime:row.media_type});
    }
    return {...windowOf(items,params),at};
  }
  function query(op,params){
    const env=access();
    switch(op){
      case 'notes':case 'people':return memory(op,params,env);
      case 'versions':{
        fields(params,['room','person','key']);
        const n=targets(params,env);
        const items=versions(n,env.at).map(({version,at,body})=>({version,at,body}));
        return {items,at:env.at};
      }
      case 'stickers':return stickers(params,env.at);
      case 'sticker':{
        const {row,bytes}=sticker(params,env.at);
        return {mime:row.media_type,base64:bytes.toString('base64')};
      }
      default:ensure(false);
    }
  }
  function read(op,params={}){
    // Keep policy, membership, retractions, clips and revision checks in one
    // SQLite snapshot. An outer transaction belongs to the control service.
    if(db.isTransaction)return query(op,params);
    db.exec('BEGIN');
    try{return query(op,params);}
    finally{db.exec('ROLLBACK');}
  }
  function write(op,params){
    ensure(db.isTransaction);
    const env=access();
    ensure(!masked(env.at,env.periods));
    if(op==='sticker.hide'||op==='sticker.show'){
      const {row,mark,subject}=sticker(params,env.at);
      const next=+(op==='sticker.hide');
      ensure(row.hidden!==next);
      if(next)db.prepare('INSERT INTO service_notes VALUES(?,?)').run(mark,subject);
      else ensure(db.prepare('DELETE FROM service_notes WHERE key=? AND value=?').run(mark,subject).changes===1);
      ensure(db.prepare('UPDATE stickers SET hidden=? WHERE token=? AND hidden=?').run(next,row.token,row.hidden).changes===1);
    }else{
      ensure(['note.edit','note.archive','note.restore'].includes(op));
      fields(params,['room','person','key',...(op==='note.edit'?['body']:op==='note.restore'?['version']:[])]);
      const n=targets(params,env);
      ensure(n.updated<env.at);
      const args={key:n.note,room:n.room,expected:n.updated,now:env.at};
      if(op==='note.restore'){
        ensure(validHash(params.version));
        const selected=versions(n,env.at).find(item=>item.version===params.version);
        ensure(selected);
        restoreNote(db,{...args,version:selected.id});
      }else{
        ensure(n.state==='active');
        const archive=op==='note.archive';
        const body=archive?'':checkedBody(params.body);
        ensure(archive||body!==n.body&&plain(body,600)&&readableNote({...n,body,topic:'',tags:'[]'},n.room,n.person));
        revise(db,{...args,archive,body});
      }
    }
    return {ok:true};
  }
  return Object.freeze({read,write});
}
