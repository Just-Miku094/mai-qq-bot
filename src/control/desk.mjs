import {randomBytes} from 'node:crypto';
import {atomic,check,fingerprint,id,masked,parse,scope} from '../foundation.mjs';
import {exclusions,property,setProperty,size,writableRuntime} from '../storage.mjs';
import {policy} from '../policy.mjs';
import {usageOverview} from '../usage.mjs';
import {stopService,suspended,voiceWindow} from '../limits.mjs';
import {saveEntry} from '../engine.mjs';
import {advanceCabin} from '../life/index.mjs';
import {createInbox} from './inbox.mjs';
import {createCollections} from './collections.mjs';
import {note,put,globalGate,roomGate,replyGate} from './gates.mjs';

const fail=code=>{throw Object.assign(new Error('Control refused'),{code});};
const requireOk=(v,code='invalid')=>{if(!v)fail(code);};
const fields=(o,list='')=>requireOk(o&&Object.keys(o).sort().join(' ')===list);
const integer=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const value=x=>typeof x==='boolean';
const links=new Set(['idle','checking','connecting','confirming','ready','degraded','offline','unstable','retry','blocked','closed','listening']);
function describeLink(status,now,hold,history=false){
  const state=links.has(status.state)?status.state:'idle';
  const link=status.link;
  const code=state==='degraded'&&['offline','unstable'].includes(link?.code)?link.code:state;
  const stamp=t=>integer(t,1,now)?t:0;
  const result={code,hold,heartbeat:stamp(status.heartbeat),since:stamp(link?.since),lastGood:stamp(link?.lastGood)};
  if(history)result.changes=(Array.isArray(link?.changes)?link.changes:[]).slice(0,6)
    .filter(item=>links.has(item?.code)&&stamp(item.at)).map(({code,at})=>({code,at}));
  return result;
}
const hex=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const modes=new Set(['auto','mention','paused']);
const readCollections=new Set(['people','notes','versions','stickers','sticker']);
const editCollections=new Set(['note.edit','note.archive','note.restore','sticker.hide','sticker.show']);
const homeValue=db=>parse(db.prepare("SELECT value FROM service_notes WHERE key='routine:home'").get()?.value)??property(db,'cabin');
const actions=['settings','pause','room.mode','room.settings','room.seen','profile.save','profile.restore','receipt','text.send','life.pause',...editCollections];
const unsafe=/(?:-----BEGIN [^-]+KEY|(?:api[_-]?key|password|bearer|access[_-]?token|authorization|private[_-]?key|口令|密码|令牌|密钥)\s*[:=：]\s*\S+|(?:gh[pousr]_|github_pat_|AIza|sk-)[a-zA-Z0-9_-]{12,}|[A-HJ-NP-Z2-9]{5}(?:-[A-HJ-NP-Z2-9]{5}){4})/iu;
function textValue(v,max){
  requireOk(typeof v==='string'&&v.length<=max&&!/[\p{Cs}\p{Bidi_Control}\u0000-\u0008\u000b-\u001f\u007f]/u.test(v)&&!unsafe.test(v));
  return v.trim();
}
function card(db){
  const p=property(db,'persona');
  return {role:textValue(p.role,6000),rules:textValue(p.rules??'',4200),updated:p.updated??0};
}
const editable=p=>({wake:p.wake,speech:p.speech,cooldown:Math.round(p.cooldown/1000),
  speechHour:p.speechHour,speechRoom:p.speechRoom,poke:p.poke,merge:p.merge,carry:Math.round(p.carry/1000)});
function revision(db){
  const n=note(db,'revision',0);
  requireOk(integer(n,0,Number.MAX_SAFE_INTEGER-1));
  return n;
}
function audit(db,op,room,at,status='ok',advance=true){
  requireOk(db.isTransaction&&actions.includes(op));
  const next=revision(db)+(advance?1:0);
  const log=note(db,'audit',[]);
  requireOk(Array.isArray(log)&&log.length<=100);
  log.unshift({op,room:room||'',at,status,revision:next});
  put(db,'audit',log.slice(0,100));
  if(advance)put(db,'revision',next);
  return next;
}
function profileHistory(db){
  return note(db,'cards',[]).map(p=>{
    const copy={role:textValue(p.role,6000),rules:textValue(p.rules,4200),updated:p.updated};
    return {...copy,key:fingerprint(copy)};
  });
}
function recordCard(db,op,params,now){
  const current=card(db),log=profileHistory(db);
  let next;
  if(op==='profile.save'){
    fields(params,'role rules');
    next={role:textValue(params.role,6000),rules:textValue(params.rules,4200)};
  }else{
    fields(params,'key');
    const found=log.find(r=>r.key===params.key);
    requireOk(found,'stale');
    next={role:found.role,rules:found.rules};
  }
  requireOk(next.role&&(next.role!==current.role||next.rules!==current.rules));
  put(db,'cards',[current,...log.filter(row=>row.key!==fingerprint(current))].slice(0,6));
  setProperty(db,'persona',{...property(db,'persona'),...next,updated:now});
}
function saveSettings(db,x,hasSpeech){
  fields(x,'carry cooldown merge poke speech speechHour speechRoom wake');
  requireOk(integer(x.wake,0,100)&&integer(x.cooldown,90,3600)&&integer(x.speechHour,1,80)&&
    integer(x.speechRoom,1,Math.min(24,x.speechHour))&&integer(x.carry,0,3600)&&
    [x.poke,x.speech,x.merge].every(value)&&(!x.speech||hasSpeech));
  const prev=property(db,'policy');
  requireOk(Object.entries(editable(policy(prev))).some(([k,v])=>x[k]!==v));
  setProperty(db,'policy',{...prev,...x,carry:x.carry*1000,cooldown:x.cooldown*1000});
}

// The receiver owns the database. The web process is never given an open
// handle, a SQL bridge, an arbitrary OneBot action or a transport credential.
export function createDesk(db,{selfId,approved=new Set(),clock=Date.now,rt,directory,hasSpeech=false,
  canSend=false,permit=()=>true}){
  check(selfId&&id(selfId)===selfId&&rt&&typeof clock==='function','Invalid receiver');
  const bound=()=>parse(db.prepare("SELECT value FROM service_notes WHERE key='runtime:account'").get()?.value)?.account===selfId;
  check(bound(),'Unbound control receiver');
  writableRuntime(db,selfId);
  const tickets=new Map(),searching=new Set();
  let book={groups:new Map(),friends:new Map()},pending,refreshAt=0,sending=false;
  const inbox=createInbox(db,{selfId,clock,groups:()=>book.groups,friends:()=>book.friends,faceName:rt?.faceName,
    mode:room=>roomGate(db,room).mode,seen:room=>note(db,'seen:'+room,0)});
  const collections=createCollections(db,{selfId,clock,inbox,approved});
  function alive(){return permit()&&!rt.status().closing&&bound();}
  async function names(){
    if(!directory||suspended(db,'onebot',clock()))return;
    if(pending)return pending;
    if(clock()<refreshAt)return;
    refreshAt=clock()+60000;
    const eligible=new Set(inbox.rooms().rooms.map(r=>r.room));
    pending=Promise.resolve().then(()=>directory(eligible)).then(result=>{
      if(!alive()||!(result?.groups instanceof Map)||!(result?.friends instanceof Map))return;
      book=result;
      refreshAt=clock()+15*60_000;
    },()=>{}).finally(()=>{pending=null;});
    return pending;
  }
  const ready=()=>rt.connection().state==='ready'&&!suspended(db,'onebot',clock());
  // A roster is separate from the sender history. Never create a contact,
  // message, permission or memory for a newly seen member.
  const rosters=new Map();
  let loading=0;
  // This check uses live permission and an existing cache only. It never
  // creates a roster, prolongs a snapshot or invokes a protocol endpoint.
  function roomStatus(room){
    requireOk(inbox.has(room));
    const at=clock(),link=describeLink(rt.connection(),at,!!suspended(db,'onebot',at));
    const connection=rt.connectionSignal?.();
    const result={at,link,ready:link.code==='ready'&&!link.hold&&!connection?.aborted};
    if(scope(room)?.kind!=='group')return result;
    const slot=rosters.get(room);
    let roster='available',retryAt=0,snapshot=0;
    if(!result.ready)roster='waiting';
    else if(typeof directory?.roster!=='function')roster='unsupported';
    else if(slot&&slot.connection===connection&&at>=slot.start&&at<slot.until){
      if(slot.pending)roster='reading';
      else if(slot.rows)snapshot=slot.at;
      else{roster='cooldown';retryAt=slot.until;}
    }
    return {...result,roster,retryAt,snapshot};
  }
  async function roster(params){
    const cached=Object.hasOwn(params,'snapshot');
    fields(params,cached?'kind page q room snapshot':'kind page q room');
    const {room,q,kind,page,snapshot}=params;
    if(cached)requireOk(integer(snapshot,1,Number.MAX_SAFE_INTEGER));
    requireOk(scope(room)?.kind==='group'&&typeof q==='string'&&q.length<=100&&!/[\p{Cc}\p{Cs}]/u.test(q)&&
      ['all','leaders','active','quiet'].includes(kind)&&integer(page,1,300)&&inbox.has(room));
    const connection=rt.connectionSignal?.();
    const permitRoom=()=>alive()&&ready()&&!connection?.aborted&&rt.connectionSignal?.()===connection&&inbox.has(room);
    if(typeof directory?.roster!=='function'||!permitRoom()){rosters.delete(room);fail('offline');}
    const now=clock();
    let slot=rosters.get(room);
    if(slot&&(slot.connection!==connection||now<slot.start||now>=slot.until)){
      rosters.delete(room);slot=null;
    }
    // Paging and a returning tab may only consult the original snapshot.
    // A changed link, expired cache or restart requires a new explicit lookup.
    if(cached)requireOk(slot?.rows&&slot.at===snapshot,'expired');
    if(!slot){
      requireOk(loading<2,'busy');
      if(rosters.size>=8){
        const idle=[...rosters].find(([,entry])=>!entry.pending&&now>=entry.until);
        requireOk(idle,'busy');
        rosters.delete(idle[0]);
      }
      loading++;
      slot={start:now,until:now+60000,connection};
      rosters.set(room,slot);
      const current=()=>rosters.get(room)===slot&&permitRoom();
      const expire=ms=>setTimeout(()=>{if(rosters.get(room)===slot)rosters.delete(room);},ms).unref();
      slot.pending=Promise.resolve().then(()=>directory.roster(room,current,connection)).then(rows=>{
        requireOk(current()&&Array.isArray(rows)&&rows.length<=12000,'offline');
        slot.rows=rows;
        slot.at=clock();slot.until=slot.at+180000;
        expire(180000);
      }).catch(()=>{
        slot.until=clock()+60000;
        expire(60000);
      }).finally(()=>{loading--;slot.pending=null;});
    }
    if(slot.pending)await slot.pending;
    const remaining=slot.until-clock();
    requireOk(slot.rows&&rosters.get(room)===slot&&permitRoom()&&remaining>0&&remaining<=180000,'offline');
    return {...inbox.roster(room,slot.rows,{q,kind,page}),at:slot.at,expires:slot.until,remaining,revision:revision(db)};
  }
  function summary(){
    const at=clock(),p=policy(property(db,'policy')),state=rt.connection(),stats=rt.status();
    const counts=db.prepare("SELECT count(*) FILTER(WHERE chosen IS NOT 'manual') received,"+
      "count(*) FILTER(WHERE chosen='manual' AND state='sent') manual,"+
      "count(*) FILTER(WHERE state='sent') sent,count(*) FILTER(WHERE state='held') held,"+
      "count(*) FILTER(WHERE chosen='audio' AND state='sent') voice FROM ledger").get();
    const usage=usageOverview(db,{now:at});
    const home=homeValue(db);
    const link=describeLink(state,at,!!suspended(db,'onebot',at),true);
    return {at,ready:ready(),paused:globalGate(db).paused,connection:links.has(state.state)?state.state:'idle',heartbeat:link.heartbeat,link,
      queue:{active:stats.active,waiting:stats.waiting},name:p.name,counts,settings:editable(p),hasSpeech,
      usage,home:home?{paused:home.paused===true,activity:home.activity,at:home.at,
        energy:home.energy,mood:home.mood,weather:home.weather?.status??'unknown'}:null};
  }
  const recordId=row=>fingerprint([row.event,row.room,row.updated,row.state,row.chosen]);
  function events(){
    const rooms=new Map(inbox.rooms().rooms.map(r=>[r.room,r.name]));
    const name=room=>rooms.get(room)??'';
    const log=note(db,'audit',[]).filter(e=>actions.includes(e.op)&&(!e.room||rooms.has(e.room)))
      .map(e=>({op:e.op,at:e.at,revision:e.revision,room:e.room,name:name(e.room),status:e.status}));
    const items=[];
    const query="SELECT event,room,received,updated,state,chosen,reason,output FROM ledger ORDER BY (state='held') DESC,updated DESC,rowid DESC LIMIT 120";
    const periods=exclusions(db);
    const rows=db.prepare(query).all().filter(row=>rooms.has(row.room)&&!masked(row.received,periods));
    for(const {row,seq,detail} of inbox.receipts(rows)){
      items.push({room:row.room,name:name(row.room),at:row.updated,received:row.received,...detail,
        ...(seq?{seq}:{}),key:row.state==='held'?recordId(row):''});
    }
    return {items,log,at:clock()};
  }
  function read(op,params){
    if(readCollections.has(op))return collections.read(op,params);
    if(op==='thread')return inbox.thread(params);
    if(op==='members'||op==='room.status'){
      fields(params,'room');
      const status=roomStatus(params.room);
      if(op==='room.status')return status;
      return {members:inbox.members(params.room),status};
    }
    if(op==='voice.status'){
      fields(params,'room');
      const {room}=params;
      requireOk(inbox.has(room));
      const at=clock(),p=policy(property(db,'policy')),gate=replyGate(db,room);
      const window=voiceWindow(db,p,room,at);
      const reason=gate.global?'global':gate.mode==='paused'?'room':gate.textOnly?'room-text':
        !p.speech?'off':!hasSpeech?'unavailable':!ready()?'connection':
        suspended(db,'gemini',at)?'gemini':window.restriction;
      return {at,window,reason,cooldown:p.cooldown,link:describeLink(rt.connection(),at,!!suspended(db,'onebot',at))};
    }
    fields(params);
    if(op==='rooms'){
      const data=inbox.rooms(),p=policy(property(db,'policy'));
      const held=new Set(db.prepare("SELECT DISTINCT room FROM ledger WHERE state='held'").all().map(x=>x.room));
      for(const r of data.rooms){
        const {wake,textOnly}=roomGate(db,r.room);
        Object.assign(r,{wake,textOnly,held:held.has(r.room)});
      }
      return {...data,paused:globalGate(db).paused,ready:ready(),send:canSend,wake:p.wake,speech:p.speech&&hasSpeech,
        link:describeLink(rt.connection(),data.at,!!suspended(db,'onebot',data.at))};
    }
    if(op==='summary')return summary();
    if(op==='events')return events();
    if(op==='profile')return {...card(db),history:profileHistory(db)};
    fail('invalid');
  }
  function mutate(op,params,now){
    const g=globalGate(db);
    const bump=()=>put(db,'global',{...g,epoch:g.epoch+1});
    if(editCollections.has(op)){
      collections.write(op,params);
      bump();
    }else if(op==='room.mode'){
      fields(params,'mode room');
      const {room,mode}=params;
      requireOk(inbox.has(room)&&modes.has(mode)&&(mode!=='mention'||scope(room).kind==='group'));
      const current=roomGate(db,room);
      requireOk(mode!==current.mode,'stale');
      put(db,'room:'+room,{...current,mode,epoch:current.epoch+1});
    }else if(op==='room.settings'){
      fields(params,'room textOnly wake');
      const {room,wake,textOnly}=params;
      requireOk(inbox.has(room)&&value(textOnly)&&(wake===-1||scope(room).kind==='group'&&integer(wake,0,100)));
      const current=roomGate(db,room);
      requireOk(wake!==current.wake||textOnly!==current.textOnly,'stale');
      put(db,'room:'+room,{...current,wake,textOnly,epoch:current.epoch+1});
    }else if(op==='pause'){
      fields(params,'paused');
      requireOk(value(params.paused)&&params.paused!==g.paused,'stale');
      put(db,'global',{paused:params.paused,epoch:g.epoch+1});
    }else if(op==='life.pause'){
      fields(params,'paused');
      const current=homeValue(db);
      requireOk(value(params.paused)&&current&&params.paused!==current.paused,'stale');
      const next=advanceCabin(current,{now}).state;
      next.paused=params.paused;
      db.prepare("INSERT OR REPLACE INTO service_notes VALUES('routine:home',?)").run(JSON.stringify(next));
    }else if(op==='settings'){
      saveSettings(db,params,hasSpeech);bump();
    }else if(op==='profile.save'||op==='profile.restore'){
      recordCard(db,op,params,now);bump();
    }else if(op==='receipt'){
      fields(params,'key result room');
      const {room,key,result}=params;
      requireOk(inbox.has(room)&&hex(key)&&['sent','failed'].includes(result));
      const item=db.prepare("SELECT * FROM ledger WHERE state='held' AND room=?").all(room).find(x=>recordId(x)===key);
      requireOk(item&&!masked(item.received,exclusions(db)),'stale');
      const done=db.prepare("UPDATE ledger SET state=?,reason='reviewed',updated=? WHERE event=? AND state='held'").run(result,now,item.event);
      requireOk(done.changes===1,'stale');
    }else fail('invalid');
  }
  function sendable(room){
    return alive()&&canSend&&ready()&&inbox.has(room)&&replyGate(db,room).mode!=='paused'&&
      !masked(clock(),exclusions(db))&&!db.prepare("SELECT 1 FROM ledger WHERE room=? AND state IN ('held','dispatching') LIMIT 1").get(room);
  }
  function preview(actor,params){
    fields(params,'room text');
    const {room}=params;
    const text=textValue(params.text,500);
    requireOk(text&&!/\[\s*CQ\s*[:：]|<at\b|[\u200b-\u200f\ufeff]/iu.test(text.normalize('NFKC')));
    requireOk(sendable(room),'offline');
    const now=clock();
    for(const [ticket,row] of tickets)if(row.actor===actor||row.expires<=now)tickets.delete(ticket);
    requireOk(tickets.size<32,'busy');
    const ticket=randomBytes(32).toString('hex'),expires=now+60000;
    const name=inbox.label(room);
    requireOk(name);
    tickets.set(ticket,{actor,room,name,text,created:now,expires,revision:revision(db)});
    return {ticket,expires,name,number:scope(room).id,text};
  }
  async function send(actor,params){
    fields(params,'ticket');
    const {ticket}=params;
    const row=hex(ticket)?tickets.get(ticket):null;
    requireOk(row&&row.actor===actor,'expired');
    tickets.delete(ticket);
    const {room,text}=row;
    const now=clock();
    requireOk(!sending,'busy');
    const fresh=()=>row.created<=clock()&&row.expires>clock()&&revision(db)===row.revision&&row.name===inbox.label(room);
    requireOk(fresh(),'expired');
    const key=fingerprint(['manual',actor,ticket]);
    atomic(db,()=>{
      requireOk(sendable(room),'offline');
      const q=db.prepare("SELECT count(*) n,max(received) last FROM ledger WHERE chosen='manual' AND received>?");
      const limit=q.get(now-60000);
      requireOk(limit.n<6&&(limit.last===null||now-limit.last>=3000),'limited');
      db.prepare("INSERT INTO ledger VALUES(?,?,?,'dispatching','manual','manual',NULL,?)").run(key,room,now,now);
    });
    sending=true;
    let state='held',output=null;
    const eligible=()=>alive()&&ready()&&fresh()&&inbox.has(room)&&replyGate(db,room).mode!=='paused'&&
      !masked(clock(),exclusions(db));
    try{
      try{
        const result=await rt.sendConfirmed({room,text,authorize:eligible});
        if(result===null)state='stopped';
        else if(typeof result?.id==='string'&&/^-?\d{1,20}$/.test(result.id)&&result.id!=='0'){
          output=result.id;state='sent';
        }
      }catch(e){
        if(['offline','identity','verification','denied','limited'].includes(e?.code))state='stopped';
        if(['verification','denied','limited','ambiguous'].includes(e?.code))stopService(db,'onebot',e,clock());
      }
      try{
        return atomic(db,()=>{
          const at=clock();
          if(state==='sent'){
            const exists=db.prepare('SELECT 1 FROM entries WHERE room=? AND upstream=?').get(room,output);
            if(exists){state='held';output=null;}
            else if(!masked(at,exclusions(db))&&!db.prepare('SELECT 1 FROM retractions WHERE room=? AND upstream=?').get(room,output))
              saveEntry(db,{room,upstream:output,at,sender:selfId,mine:true,kind:'message',body:text,media:[]});
          }
          requireOk(db.prepare("UPDATE ledger SET state=?,reason=?,output=?,updated=? WHERE event=? AND state='dispatching'")
            .run(state,state==='held'?'uncertain':'manual',output,at,key).changes===1);
          audit(db,'text.send',room,at,state,false);
          return {state};
        });
      }catch{
        db.prepare("UPDATE ledger SET state='held',reason='uncertain',updated=? WHERE event=? AND state='dispatching'").run(clock(),key);
        fail('uncertain');
      }
    }finally{sending=false;}
  }
  return async function dispatch({actor,op,params}){
    requireOk(hex(actor)&&params&&typeof params==='object'&&!Array.isArray(params));
    requireOk(alive(),'offline');
    if(op==='messages.search'){
      requireOk(searching.size<2&&!searching.has(actor),'busy');
      searching.add(actor);
      try{
        const result=await inbox.search(params,alive);
        requireOk(alive(),'offline');
        return result;
      }finally{searching.delete(actor);}
    }
    if(op==='roster')return roster(params);
    if(['rooms','notes','people','events'].includes(op))await names();
    requireOk(alive(),'offline');
    if(op==='text.preview')return preview(actor,params);
    if(op==='text.send')return send(actor,params);
    if(op==='room.seen'){
      fields(params,'room seq');
      const {room,seq}=params;
      return atomic(db,()=>{
        requireOk(integer(seq,1,Number.MAX_SAFE_INTEGER)&&inbox.has(room));
        const top=inbox.rooms().rooms.find(r=>r.room===room)?.seq;
        requireOk(seq<=top);
        const prior=note(db,'seen:'+room,0);
        if(seq>prior){
          put(db,'seen:'+room,seq);audit(db,op,room,clock(),'ok',false);
        }
        return {ok:true};
      });
    }
    if(actions.includes(op)){
      const {revision:expected,...data}=params;
      return atomic(db,()=>{
        requireOk(revision(db)===expected,'stale');
        const now=clock();
        requireOk(!masked(now,exclusions(db)));
        mutate(op,data,now);
        return {ok:true,revision:audit(db,op,data.room,now,data.result??'ok')};
      });
    }
    db.exec('BEGIN');
    try{return {...read(op,params),revision:revision(db)};}
    finally{db.exec('ROLLBACK');}
  };
}
