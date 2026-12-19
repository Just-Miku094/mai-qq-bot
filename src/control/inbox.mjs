import { check, scope, day, DAY, CHINA, id, fingerprint, list, parse } from '../foundation.mjs';
import { property, writableRuntime } from '../storage.mjs';
import { policy, permitted } from '../policy.mjs';
import { authored } from '../dialogue/guard.mjs';
import { archivedMeaning, archivedSpeech, isJapanese } from '../dialogue/expression.mjs';
import {readTrace} from './trace.mjs';
import {faceLabel} from '../ports/faces.mjs';

const ensure=ok=>check(ok,'Invalid conversation request');
const positive=n=>Number.isSafeInteger(n)&&n>0;
const pageSize=40;
const rosterNames=new Intl.Collator('zh-CN',{numeric:true});
const budget=950*1024;
const filters=new Set(['room','before','around','person','day','q','kind']);
const kinds=new Set(['all','text','image','audio','mine']);
const states=new Set(['received','planning','dispatching','sent','held','stopped','ignored','joined','failed']);
const reasons=new Set([...states,'saved','history','listen','sample','private','addressed','follow-up','poke-off',
  'backlog','paused','stale','context','recalled','withdrawn','disconnected','unverified-photo','empty-draft',
  'invalid-draft','sticker-unavailable','missing-translation','unseen-photo','repeated-detail','repeated-reply',
  'text-filtered','silence','interrupted','verification','limited','denied','timeout','unavailable','ambiguous',
  'invalid','internal','uncertain','manual','reviewed','quiet','mention','mention-only','access','excluded']);
const short=(s,n)=>s.length<=n?s:[...s].length<=n?s:[...s].slice(0,n-1).join('')+'…';
const fold=s=>s.normalize('NFKC').toLowerCase();
const clean=s=>s.replace(/[\u0000-\u0009\u000b-\u001f\u007f\p{Cs}\u200b\u202a-\u202e\u2066-\u2069\ufeff]/gu,' ').trim();
// The console is private. It can show account numbers and names but never
// raw attachment references, links, access codes, transport data or tokens.
const credentials=/(?:密钥|秘钥|令牌|验证码|密码|口令|凭据|访问码|api[_-]?key\b|access[_-]?token|(?:password|passwd|secret|authorization|bearer|cookie|private[_-]?key|token)\b|token[:=]|(?:sk-|ghp_|gho_|AIza|github_pat_)[\w-]{8,}|[A-HJ-NP-Z2-9]{5}(?:[-\s]*[A-HJ-NP-Z2-9]{5}){4}|[a-z0-9_+/=-]{28,})/iu;
const unsafe=/(?:[a-z][a-z0-9+.-]{0,20}:\/\/|www\.|(?:file|javascript|mailto|data|blob):|base64|\/{2}|\\\\|\[CQ:|\b(?:token|key|signature|auth)=|[a-z]:[\\/]|\/(?:home|tmp|private|users|var|root)\/)/iu;
function privateValue(s){
  const raw=fold(s).replace(/\p{Cf}/gu,'');
  if(credentials.test(raw)||unsafe.test(raw))return true;
  const v=raw.replace(/\s/gu,'');
  return /(?:密钥|秘钥|令牌|验证码|密码|口令|凭据|访问码|api[_-]?key|access[_-]?token|password|passwd|authorization|bearer|private[_-]?key|token[:=]|[a-hj-np-z2-9]{5}(?:-[a-hj-np-z2-9]{5}){4})/iu.test(v)||unsafe.test(v);
}
function nameOf(...choices){
  for(const v of choices){
    const name=memberName(v);
    if(name)return short(name,64);
  }
  return '';
}
function memberName(value){
  if(typeof value!=='string'||value.length>160||privateValue(value))return '';
  return clean(value).replace(/\s+/gu,' ');
}
function textOf(s,n){
  if(typeof s!=='string')return '';
  s=clean(s);
  return privateValue(s)?'〔已隐藏〕':short(s,n);
}

const hints=new Map([['image','[图片]'],['video','[视频]'],['audio','[语音]'],['face','[表情]'],['file','[文件]']]);
function content(row,faceName){
  const items=list(parse(row.media)).slice(0,16);
  const media=[];
  let text=authored(row);
  for(const m of items){
    const kind=m?.kind==='voice'||m?.kind==='record'?'audio':m?.kind;
    if(!hints.has(kind))continue;
    const item={kind,summary:hints.get(kind)};
    const label=faceLabel(m,faceName);
    if(label)item.summary='['+label+']';
    if(!label&&kind!=='file'&&typeof m.summary==='string'&&m.summary.length<=300&&!/[\\/\r\n]|\.\w{2,6}\b/iu.test(m.summary))
      item.summary=nameOf(m.summary,item.summary);
    if(kind==='audio'&&row.mine&&items.length===1){
      const value=m.japanese;
      if(typeof value==='string'&&value.length<=160&&!privateValue(value)&&(row.legacy?archivedSpeech(value):isJapanese(value)))
        item.japanese=value;
      // Some old voice entries include private production notes in their
      // body. Only the explicitly parsed speech and gloss are public copy.
      if(row.legacy)text=item.japanese&&archivedMeaning(m.chinese)?m.chinese:'';
    }
    media.push(item);
  }
  return {text:textOf(text,8192),media};
}
function brief({text,media},kind){
  return short((text||media.map(m=>m.summary).join(' ')||
    (kind==='poke'?'[戳一戳]':kind==='emoji-like'?'[表态]':kind==='face'?'[表情]':'[消息]')).replace(/\s+/gu,' '),110);
}
function criteria({q='',day:date='',kind='all'}){
  ensure(kinds.has(kind));
  ensure(typeof q==='string'&&q.length<=200&&[...q].length<=100&&!/[\p{Cc}\p{Cs}]/u.test(q));
  let start;
  if(date!==''){
    ensure(typeof date==='string'&&/^\d{4}-\d{2}-\d{2}$/u.test(date));
    start=Date.parse(date+'T00:00:00Z')-CHINA;
    ensure(Number.isSafeInteger(start)&&day(start)===date);
  }
  return {start,q:fold(q.trim()),kind};
}
function validate(input){
  ensure(input&&typeof input==='object'&&[null,Object.prototype].includes(Object.getPrototypeOf(input))&&
    Object.hasOwn(input,'room')&&Object.keys(input).every(k=>filters.has(k)));
  const {room,before,around,person=''}=input;
  ensure(scope(room)&&(!Object.hasOwn(input,'before')||positive(before))&&
    (!Object.hasOwn(input,'around')||positive(around))&&!(before&&around));
  ensure(person===''||typeof person==='string'&&id(person)===person);
  return {room,before,around,person,...criteria(input)};
}

// Every projection, including counts, reply targets, members and pagination
// anchors, is based on this predicate. Never bind a room using a client ID
// without first consulting the current admission policy and rooms table.
const visible=" FROM entries e WHERE e.room=:room AND e.seq BETWEEN 1 AND 9007199254740991 "+
  "AND e.hidden=0 AND e.kind IN ('message','poke','emoji-like','face') AND e.happened BETWEEN 1 AND :at "+
  "AND NOT EXISTS(SELECT 1 FROM exclusions x WHERE e.happened>x.after_ms AND e.happened<=x.through_ms) "+
  "AND NOT EXISTS(SELECT 1 FROM retractions r WHERE r.room=e.room AND r.upstream=e.upstream) "+
  "AND ((e.mine=1 AND e.sender IN (:me,'self','')) OR (e.mine=0 AND e.sender<>:me "+
  "AND instr(e.sender,char(0))=0 AND length(e.sender) BETWEEN 1 AND 20 AND e.sender GLOB '[1-9]*' AND e.sender NOT GLOB '*[^0-9]*' "+
  "AND (:peer='' OR e.sender=:peer) AND e.sender NOT IN (SELECT value FROM json_each(:denied))))";
const columns='SELECT e.seq,e.happened,e.sender,e.mine,e.kind,e.body,e.media,e.reply_to,e.upstream,e.legacy';
const latest=' ORDER BY e.happened DESC,e.seq DESC';
const searchLimit=20;
const searchFields=new Set(['q','kind','type','day','beforeRoom','beforeSeq']);
const fieldsOf=value=>[value.text,...value.media.flatMap(m=>[m.summary,m.japanese??''])];
function matchingContent(row,kind,q,faceName){
  if(kind==='mine'&&!row.mine)return;
  const value=content(row,faceName);
  if(kind==='text'&&(!value.text||value.media.length))return;
  if((kind==='image'||kind==='audio')&&!value.media.some(m=>m.kind===kind))return;
  if(q&&!fieldsOf(value).some(v=>fold(v).includes(q)))return;
  return value;
}
function excerpt(value,q){
  const field=fieldsOf(value).find(v=>fold(v).includes(q)).normalize('NFKC');
  // Only produce excerpts from a field already visible in the thread.
  const offset=fold(field).indexOf(q);
  const chars=[...field],start=Math.max(0,[...field.slice(0,offset)].length-36);
  const end=start+Math.max(112,[...q].length+64);
  return (start?'…':'')+chars.slice(start,end).join('')+(end<chars.length?'…':'');
}
function messageOrder(a,b){
  return b.at-a.at||(a.room===b.room?b.seq-a.seq:a.room<b.room?1:-1);
}

export function createInbox(db,{selfId,clock=Date.now,groups=()=>new Map(),friends=()=>new Map(),
  mode=()=>'auto',seen=()=>0,faceName}={}){
  const me=id(selfId);
  ensure(me&&[clock,groups,friends,mode,seen].every(x=>typeof x==='function'));
  const exists=db.prepare('SELECT 1 FROM rooms WHERE room=? AND kind=?');
  const any=db.prepare('SELECT 1'+visible+' LIMIT 1');
  const anyFrom=db.prepare('SELECT 1'+visible+' AND e.mine=0 AND e.sender=:sender LIMIT 1');
  const identity=db.prepare('SELECT label,friend FROM people WHERE person=?');
  const aliases=db.prepare("SELECT alias FROM names n WHERE n.room=? AND n.person=? AND n.alias<>'' AND "+
    "(n.seen IS NULL OR n.seen<=?) AND NOT EXISTS(SELECT 1 FROM exclusions x WHERE n.seen>x.after_ms AND n.seen<=x.through_ms) "+
    "ORDER BY n.seen DESC,n.rowid DESC LIMIT 8");
  const deleted=db.prepare("SELECT person FROM people WHERE CASE WHEN json_valid(profile) THEN coalesce(json_extract(profile,'$.deleted'),0)<>0 ELSE 1 END");
  function read(fn){
    const begin=!db.isTransaction;
    if(begin)db.exec('BEGIN');
    try{
      writableRuntime(db,me);
      const p=policy(property(db,'policy')),at=clock();
      ensure(positive(at)&&at<8.64e15);
      const denied=new Set([...p.privateDeny,...p.blocked,...deleted.all().map(r=>r.person)]);
      const exclude=JSON.stringify([...denied]);
      const names=new Map();
      let chats,contacts;
      function roomScope(room){
        const s=scope(room);
        if(!s||!exists.get(room,s.kind))return null;
        if(s.kind==='private'){
          if(s.id===me||denied.has(s.id)||!permitted(p,room,s.id))return null;
        }else if(p.groupDeny.includes(s.id)||!(p.groupAllow.includes(s.id)||p.openGroups&&!p.groupAllow.length))return null;
        const args={room,me,at,peer:s.kind==='private'?s.id:'',denied:exclude};
        return {...s,args};
      }
      function contact(s,sender){
        if(sender===me)return {name:nameOf(p.name,me),friend:false};
        const key=s.key+'#'+sender;
        if(!names.has(key)){
          contacts??=friends();
          const info=identity.get(sender),local=aliases.all(s.key,sender,at).map(r=>r.alias);
          const current=contacts.get(sender);
          const name=s.kind==='group'?nameOf(...local,info?.label,sender):nameOf(current,...local,info?.label,sender);
          names.set(key,{name,friend:contacts.has(sender)||info?.friend===1});
        }
        return names.get(key);
      }
      function roomName(s){
        if(s.kind==='private')return contact(s,s.id).name;
        chats??=groups();
        return nameOf(chats.get(s.id),s.id);
      }
      return fn({at,roomScope,contact,roomName,denied});
    }finally{if(begin)db.exec('ROLLBACK');}
  }
  const counts=db.prepare("SELECT count(*) n,max(e.seq) seq,sum(e.mine) mine,"+
    "sum(e.seq>:seen AND e.mine=0 AND e.legacy=0) unread"+visible);
  const last=db.prepare(columns+visible+latest+' LIMIT 1');
  const histories=db.prepare("SELECT event FROM ledger WHERE room=? AND reason='history'");
  const unseen=db.prepare('SELECT e.kind,e.upstream'+visible+' AND e.seq>:seen AND e.mine=0 AND e.legacy=0');
  const eventKey=(room,row)=>fingerprint(['onebot11',me,room,row.kind,row.upstream]);
  // Backfilled entries have live sequence numbers but were explicitly admitted
  // only as history. Count them in the archive, never in a new-message badge.
  function unread(s,args,count){
    if(!count)return 0;
    const history=new Set(histories.all(s.key).map(r=>r.event));
    if(history.size)for(const row of unseen.iterate(args)){
      if(history.has(eventKey(s.key,row)))count--;
    }
    return count;
  }
  function rooms(){
    return read(({at,roomScope,contact,roomName})=>{
      const result=[];
      for(const {room} of db.prepare('SELECT room FROM rooms ORDER BY room').all()){
        const s=roomScope(room);
        if(!s)continue;
        const row=last.get(s.args);
        if(!row)continue;
        const cursor=seen(room),setting=mode(room);
        ensure(Number.isSafeInteger(cursor)&&cursor>=0&&['auto','mention','paused'].includes(setting));
        const args={...s.args,seen:cursor};
        const count=counts.get(args);
        const sender=row.mine?me:row.sender;
        const prefix=s.kind==='group'||row.mine?contact(s,sender).name+' · ':'';
        result.push({room,type:s.kind,name:roomName(s),number:s.id,at:row.happened,count:count.n,mine:count.mine,
          unread:unread(s,args,count.unread),last:prefix+brief(content(row,faceName),row.kind),mode:setting,seq:count.seq});
      }
      result.sort((a,b)=>b.at-a.at);
      return {rooms:result,at};
    });
  }
  function has(room){
    return read(({roomScope})=>{
      const s=roomScope(room);
      return !!s&&!!any.get(s.args);
    });
  }
  function label(room){
    return read(({roomScope,roomName})=>{
      const s=roomScope(room);
      return s&&any.get(s.args)?roomName(s):'';
    });
  }
  function person(room,sender){
    return read(({roomScope,contact})=>{
      const s=roomScope(room);
      if(!s||!sender||id(sender)!==sender||!anyFrom.get({...s.args,sender}))return '';
      return contact(s,sender).name;
    });
  }
  const participants=db.prepare('SELECT e.sender, count(*) count, max(e.happened) at'+visible+
    ' AND e.mine=0 GROUP BY e.sender ORDER BY at DESC,count DESC,e.sender');
  function members(room){
    return read(({roomScope,contact})=>{
      const s=roomScope(room);
      ensure(s&&any.get(s.args));
      return participants.all(s.args).map(({sender,count,at})=>({person:sender,...contact(s,sender),count,at}));
    });
  }
  function roster(room,rows,{q,kind,page}){
    return read(({roomScope,denied})=>{
      const s=roomScope(room);
      ensure(s?.kind==='group'&&any.get(s.args)&&Array.isArray(rows)&&rows.length<=12000);
      const visibleCounts=new Map(participants.all(s.args).map(m=>[m.sender,m]));
      const members=[],seen=new Set(),needle=fold(q.trim());
      let active=0,managers=0,total=0;
      for(const row of rows){
        const who=row?.person;
        if(!who||id(who)!==who||denied.has(who)||who===me||seen.has(who))continue;
        seen.add(who);
        const {count=0,at=0}=visibleCounts.get(who)??{};
        const role=['owner','admin','member'].includes(row.role)?row.role:'unknown';
        const manager=role==='owner'||role==='admin';
        total++;
        if(manager)managers++;
        if(count)active++;
        if(kind==='leaders'&&!manager||kind==='active'&&!count||kind==='quiet'&&count)continue;
        const card=memberName(row.card),nickname=memberName(row.nickname);
        if(needle&&![card,nickname,who].some(v=>fold(v).includes(needle)))continue;
        members.push({person:who,name:card||nickname||who,card,nickname,role,count,at});
      }
      const rank={owner:0,admin:1,member:2,unknown:3};
      members.sort((a,b)=>rank[a.role]-rank[b.role]||b.at-a.at||rosterNames.compare(a.name,b.name)||a.person.localeCompare(b.person));
      const pages=Math.max(1,Math.ceil(members.length/pageSize)),current=Math.min(page,pages);
      return {total,active,managers,matched:members.length,page:current,pages,
        members:members.slice((current-1)*pageSize,current*pageSize)};
    });
  }

  const anchor=db.prepare(columns+visible+' AND e.seq=:seq');
  const quote=db.prepare(columns+visible+" AND e.upstream=:ref AND (e.happened,e.seq)<(:time,:seq) "+
    'AND (SELECT count(*) FROM entries i WHERE i.room=:room AND i.upstream=:ref)=1');
  const incoming=db.prepare('SELECT event,state,reason,chosen FROM ledger WHERE room=? AND event=?');
  const outgoing=db.prepare("SELECT event,state,reason,chosen FROM ledger WHERE room=? AND output=? AND state='sent' LIMIT 2");
  const unique=db.prepare('SELECT count(*)=1 ok FROM entries WHERE room=? AND upstream=?');
  const source=db.prepare('SELECT e.kind,e.upstream'+visible+' AND e.legacy=0 AND e.mine=0 AND e.upstream=:ref');
  function summary(receipt){
    if(!receipt||!states.has(receipt.state))return;
    const {state,reason,chosen}=receipt;
    const trace=chosen!=='manual'&&readTrace(db,receipt.event);
    return {state,reason:reasons.has(reason)?reason:'other',chosen:['manual','text','audio','sticker'].includes(chosen)?chosen:null,
      ...(trace?{trace}:{})};
  }
  // Map only recent, unambiguous visible messages. Never infer an anchor from
  // timestamps or reveal the transport identifier to a browser.
  const recent=db.prepare('SELECT e.seq,e.kind,e.upstream,e.mine'+visible+
    ' AND e.legacy=0 AND e.upstream IS NOT NULL ORDER BY e.seq DESC LIMIT 1024');
  function receipts(rows){
    return read(({roomScope})=>{
      const indexes=new Map(),items=[];
      for(const row of rows){
        const s=roomScope(row.room);
        if(!s)continue;
        if(!indexes.has(row.room)){
          const lookup=new Map();
          for(const message of recent.iterate(s.args)){
            const key=message.mine?'out:'+message.upstream:eventKey(row.room,message);
            lookup.set(key,message);
          }
          indexes.set(row.room,lookup);
        }
        const manual=row.chosen==='manual';
        const msg=indexes.get(row.room).get(manual?'out:'+row.output:row.event);
        const seq=msg?.upstream&&unique.get(row.room,msg.upstream).ok?msg.seq:null;
        // A missing receipt still needs human review even if the source is
        // no longer visible. Never attach a trigger or jump in that case.
        if(!seq&&row.state!=='held'&&!(manual&&!row.output))continue;
        const detail=summary(row);
        if(!detail)continue;
        if(!seq&&!manual){delete detail.trace;detail.reason='uncertain';}
        items.push({row,seq,detail});
      }
      return items;
    });
  }
  function decision(s,row){
    const room=s.key;
    if(row.legacy||!row.upstream||!unique.get(room,row.upstream).ok)return;
    let receipt;
    if(row.mine){
      const results=outgoing.all(room,row.upstream);
      if(results.length===1)receipt=results[0];
      if(receipt&&receipt.chosen!=='manual'){
        const src=row.reply_to&&source.get({...s.args,ref:row.reply_to});
        if(!src||!unique.get(room,row.reply_to).ok||eventKey(room,src)!==receipt.event)return;
      }
    }else{
      receipt=incoming.get(room,eventKey(room,row));
    }
    return summary(receipt);
  }
  function describe(s,row,contact,data){
    const sender=row.mine?me:row.sender;
    const message={seq:row.seq,at:row.happened,sender,name:contact(s,sender).name,mine:!!row.mine,
      ...data,kind:row.kind,legacy:!!row.legacy};
    if(row.reply_to){
      const r=quote.get({...s.args,ref:row.reply_to,time:row.happened,seq:row.seq});
      if(r)message.reply={seq:r.seq,name:contact(s,r.mine?me:r.sender).name,text:brief(content(r,faceName),r.kind)};
    }
    const item=decision(s,row);
    if(item)message.decision=item;
    return message;
  }
  const byTime=' AND e.happened>=:start AND e.happened<:end AND (:sender=\'\' OR '+
    '(e.mine=0 AND e.sender=:sender) OR (e.mine=1 AND :sender=:me))';
  const older=db.prepare(columns+visible+byTime+' AND (e.happened,e.seq)<(:time,:seq)'+latest);
  const newer=db.prepare(columns+visible+byTime+' AND (e.happened,e.seq)>(:time,:seq) ORDER BY e.happened,e.seq');
  // Read a bounded slice of one authorized room at a time. No open SQLite
  // transaction, statement iterator or message body survives a yield.
  async function search(input,allowed=()=>true){
    ensure(input&&typeof input==='object'&&[null,Object.prototype].includes(Object.getPrototypeOf(input))&&
      Object.hasOwn(input,'q')&&Object.keys(input).every(k=>searchFields.has(k))&&!db.isTransaction);
    const {type='all',beforeRoom,beforeSeq}=input;
    ensure(['all','private','group'].includes(type));
    const cursor=Object.hasOwn(input,'beforeRoom')||Object.hasOwn(input,'beforeSeq');
    ensure(!cursor||scope(beforeRoom)&&positive(beforeSeq));
    const {q,start,kind}=criteria(input);
    ensure(q&&q.length<=256);
    const includes=s=>s&&(type==='all'||type===s.kind);
    const fits=row=>row&&(start===undefined||row.happened>=start&&row.happened<start+DAY);
    const checkCursor=roomScope=>{
      if(!cursor)return null;
      const s=roomScope(beforeRoom);
      const row=includes(s)&&anchor.get({...s.args,seq:beforeSeq});
      if(!fits(row)||!matchingContent(row,kind,q,faceName))
        throw Object.assign(new Error('Message unavailable'),{code:'missing'});
      return row.happened;
    };
    const begin=performance.now();
    const assertLive=()=>{
      if(!allowed()||performance.now()-begin>18000)throw Object.assign(new Error('Search unavailable'),{code:'busy'});
    };
    assertLive();
    const {at,keys,edge}=read(({at,roomScope})=>({
      at,edge:checkCursor(roomScope),keys:db.prepare('SELECT room FROM rooms ORDER BY room DESC').all()
        .map(x=>x.room).filter(room=>includes(roomScope(room)))
    }));
    const refs=[];
    let slice=performance.now(),scanned=0;
    for(const room of keys){
      // Descending (timestamp, canonical room key, room-local sequence).
      // Preserve ties across group and private chats and late history imports.
      let time=cursor?edge:at+1,seq=0,done=false;
      if(cursor&&room===beforeRoom)seq=beforeSeq;
      else if(cursor&&room<beforeRoom)time++;
      while(!done){
        if(scanned>=256||performance.now()-slice>=6){
          await new Promise(resolve=>setImmediate(resolve));
          slice=performance.now();scanned=0;
        }
        assertLive();
        read(({roomScope})=>{
          const s=roomScope(room);
          if(!includes(s)){done=true;return;}
          const args={...s.args,at:Math.min(at,s.args.at),sender:'',start:start??0,end:start===undefined?at+1:start+DAY,time,seq};
          for(const row of older.iterate(args)){
            time=row.happened;seq=row.seq;
            const ref={at:time,room,seq};
            if(refs.length>searchLimit&&messageOrder(ref,refs.at(-1))>=0){done=true;return;}
            if(matchingContent(row,kind,q,faceName)){
              refs.push(ref);refs.sort(messageOrder);
              if(refs.length>searchLimit+1)refs.pop();
            }
            if(++scanned>=256||scanned%16===0&&performance.now()-slice>=6)return;
          }
          done=true;
        });
      }
    }
    assertLive();
    return read(({roomScope,roomName,contact})=>{
      if(checkCursor(roomScope)!==edge)throw Object.assign(new Error('Message unavailable'),{code:'missing'});
      const items=[];
      for(const ref of refs){
        const s=roomScope(ref.room);
        const row=includes(s)&&anchor.get({...s.args,seq:ref.seq});
        const value=fits(row)&&row.happened===ref.at&&matchingContent(row,kind,q,faceName);
        if(!value)throw Object.assign(new Error('Message unavailable'),{code:'missing'});
        const author=contact(s,row.mine?me:row.sender).name;
        items.push({...ref,name:roomName(s),type:s.kind,author,mine:!!row.mine,snippet:excerpt(value,q)});
      }
      const more=items.length>searchLimit;
      if(more)items.pop();
      return {items,more,at};
    });
  }
  function thread(input){
    const {room,person:sender,q,kind,start,before,around}=validate(input);
    return read(({roomScope,contact,at})=>{
      const s=roomScope(room);
      ensure(s&&any.get(s.args));
      const ref=around??before;
      const target=ref===undefined?null:anchor.get({...s.args,seq:ref});
      if(ref!==undefined&&!target)throw Object.assign(new Error('Message unavailable'),{code:'missing'});
      const params={...s.args,sender,start:start??0,end:start===undefined?at+1:start+DAY,
        time:target?.happened??at+1,seq:ref??0};
      const match=row=>matchingContent(row,kind,q,faceName);
      // The cursor is a local sequence number. Resolve its time in this room
      // on every read, then order by (happened,seq), including backfilled rows.
      // Never test a search term against unredacted text or serialized media.
      function take(statement,limit){
        const found=[];
        for(const row of statement.iterate(params)){
          const value=match(row);
          if(value)found.push({row,value});
          if(found.length===limit)break;
        }
        return found;
      }
      const prior=take(older,pageSize+1),messages=[];
      let left=budget,used=0;
      function append({row,value},front){
        const item=describe(s,row,contact,value);
        const bytes=Buffer.byteLength(JSON.stringify(item))+1;
        if(bytes>left)return false;
        left-=bytes;
        if(front)messages.unshift(item);
        else messages.push(item);
        return true;
      }
      if(around){
        const current=match(target);
        ensure(current&&(!sender||sender===(target.mine?me:target.sender))&&
          target.happened>=params.start&&target.happened<params.end);
        ensure(append({row:target,value:current},false));
        const next=take(newer,pageSize-1);
        let after=0;
        while(messages.length<pageSize&&(prior[used]||next[after])){
          const front=!!prior[used]&&(!next[after]||used<=after);
          if(!append(front?prior[used]:next[after],front))break;
          if(front)used++;
          else after++;
        }
      }else{
        while(used<pageSize&&prior[used]&&append(prior[used],true))used++;
      }
      const more=prior.length>used;
      return {room,messages,more,before:more?messages[0].seq:null,at};
    });
  }
  return Object.freeze({rooms,thread,search,has,members,label,person,receipts,roster});
}
