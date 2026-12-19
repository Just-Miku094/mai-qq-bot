import { atomic, check, compact, id, list, masked, parse, scope } from './foundation.mjs';
import { property, exclusions, size, writableRuntime } from './storage.mjs';
import { policy, permitted, decide } from './policy.mjs';
import { availableVoice, reserveVoice, settleVoice, voicePlan, voiceResult, stopService, suspended } from './limits.mjs';
import { stickerFor, noteSticker, forgetMedia,collect,saveImage } from './library.mjs';
import { contextFor, contextCurrent, assessReply, rememberTurn, recordPreference,forgetRequested } from './dialogue/index.mjs';
import { refreshSearch } from './search.mjs';
import { canMerge,combine } from './sequence.mjs';
import { ownerNames } from './dialogue/address.mjs';
import { editOf } from './dialogue/recall.mjs';
import { replyGate } from './control/gates.mjs';
import { recordTrace } from './control/trace.mjs';
import { visualLayout } from './ports/current-image.mjs';
import { visualShape,MAX_VISUALS } from './ports/onebot.mjs';
import {canLead,pairVisual,priorVisual,visualTurns} from './visual-turn.mjs';

const done=(state,reason,kind=null)=>({state,reason,kind});
const safeFailure=err=>['limited','timeout','invalid','denied','verification','unavailable','ambiguous'].includes(err?.code)?err.code:'unavailable';
function change(db,key,state,reason,now,kind=null,output=null){
  db.prepare('UPDATE ledger SET state=?,reason=?,chosen=?,output=?,updated=? WHERE event=?').run(state,reason,kind,output,now,key);
  return done(state,reason,kind);
}
export function saveEntry(db,e) {
  const room=scope(e.room);
  db.prepare('INSERT OR IGNORE INTO rooms VALUES(?,?)').run(e.room,room.kind);
  const seq=size(db,'SELECT coalesce(max(seq),0)+1 FROM entries WHERE room=?',e.room);
  db.prepare('INSERT INTO entries VALUES(?,?,?,?,?,?,?,?,?,?,0,0)').run(e.room,seq,e.upstream,e.at,e.sender,
    e.mine?1:0,e.kind,e.body,JSON.stringify(e.media),e.replyTo??null);
  return seq;
}
function included(db,e) {
  return !masked(e.at,exclusions(db)) && !!db.prepare('SELECT 1 FROM entries WHERE room=? AND seq=? AND hidden=0').get(e.room,e.seq);
}
function retracted(db,e){
  return db.prepare('SELECT 1 FROM retractions WHERE room=? AND upstream=?').get(e.room,e.upstream);
}
function retract(db,e,selfId){
  const source=db.prepare('SELECT seq,sender,media,mine FROM entries WHERE room=? AND upstream=? AND hidden=0').get(e.room,e.upstream);
  if(source && (source.mine?id(selfId):id(source.sender))!==id(e.sender))return done('ignored','recall-mismatch');
  db.prepare('INSERT OR IGNORE INTO retractions VALUES(?,?,?)').run(e.room,e.upstream,e.at);
  if(source){
    forgetMedia(db,{room:e.room,sender:source.sender,upstream:e.upstream,media:list(parse(source.media))});
    db.prepare("DELETE FROM preferences WHERE room=? AND json_valid(value) AND json_extract(value,'$.from')=?").run(e.room,source.seq);
    db.prepare("DELETE FROM visuals WHERE room=? AND json_valid(labels) AND "+
      "(json_extract(labels,'$.from')=? OR json_extract(labels,'$.caption')=?)").run(e.room,source.seq,source.seq);
    const origin='utterance:'+source.seq;
    db.prepare("DELETE FROM revisions WHERE note IN (SELECT note FROM notes WHERE room=? AND origin=?) OR "+
      "(note IN (SELECT note FROM notes WHERE room=?) AND CASE WHEN json_valid(snapshot) THEN "+
      "coalesce(json_extract(snapshot,'$.origin'),json_extract(snapshot,'$.source'))=? ELSE 0 END)").run(e.room,origin,e.room,origin);
    db.prepare("UPDATE notes SET state='withdrawn',body='',topic='',tags='[]' WHERE room=? AND origin=?").run(e.room,'utterance:'+source.seq);
    db.prepare("UPDATE entries SET hidden=1,kind='recalled',body='',media='[]',reply_to=NULL WHERE room=? AND seq=?").run(e.room,source.seq);
    refreshSearch(db);
  }
  return done('ignored','recalled');
}
function previousTurn(db,event) {
  const last=db.prepare('SELECT src.sender AS person,mine.room AS room,mine.happened AS at FROM entries mine '+
    'JOIN entries src ON src.room=mine.room AND src.upstream=mine.reply_to '+
    'WHERE mine.room=? AND mine.mine=1 AND src.mine=0 AND mine.hidden=0 AND src.hidden=0 AND mine.happened<=? '+
    'ORDER BY mine.happened DESC,mine.seq DESC LIMIT 1').get(event.room,event.at);
  return last??null;
}
function history(db,event,p,now,selfId,ownerAliases) {
  const key=event.key;
  const s=scope(event.room);
  if(!s||!key||!event.upstream||!id(event.sender)||!Number.isSafeInteger(event.at))return done('ignored','invalid');
  if(event.kind==='recall')return retract(db,event,selfId);
  if(!['message','poke'].includes(event.kind))return done('ignored','invalid');
  if(event.mine)return done('ignored','self');
  if(!permitted(p,event.room,event.sender))return done('ignored','access');
  if(masked(event.at,exclusions(db))||event.hidden||retracted(db,event))return done('ignored','excluded');
  const duplicate=db.prepare('SELECT 1 FROM ledger WHERE event=?').get(key) ||
    db.prepare('SELECT 1 FROM entries WHERE room=? AND upstream=?').get(event.room,event.upstream);
  if(duplicate)return done('ignored','duplicate');
  const e={...event,direct:s.kind==='private',body:compact(event.body,8192),media:list(event.media),
    repliesToMe:!!event.replyTo && !!db.prepare("SELECT 1 FROM entries WHERE room=? AND upstream=? AND hidden=0 AND mine=1").get(event.room,event.replyTo)};
  const gate=replyGate(db,e.room);
  e.gateEpoch=gate.epoch;
  e.seq=saveEntry(db,e);
  db.prepare("INSERT INTO ledger VALUES(?,?,?,'received','saved',NULL,NULL,?)").run(key,e.room,now,now);
  db.prepare("INSERT INTO people VALUES(?,'',?,?,1,NULL,NULL,0,'{}') ON CONFLICT(person) DO UPDATE SET "+
    "seen=max(coalesce(seen,0),excluded.seen),contacts=coalesce(contacts,0)+1").run(e.sender,e.at,e.at);
  db.prepare('INSERT INTO memberships VALUES(?,?,1,?) ON CONFLICT(room,person) DO UPDATE SET '+
    'visits=coalesce(visits,0)+1,seen=max(coalesce(seen,0),excluded.seen)').run(e.room,e.sender,e.at);
  if(e.contactName&&!e.connection?.aborted&&e.sender!==p.owner){
    const known=db.prepare('SELECT alias,seen FROM names WHERE room=? AND person=? ORDER BY seen DESC LIMIT 1').get(e.room,e.sender);
    if(known?.alias!==e.contactName&&(!known?.seen||known.seen<=e.at)&&
      !db.prepare("SELECT 1 FROM people WHERE person=? AND CASE WHEN json_valid(profile) THEN json_extract(profile,'$.deleted') ELSE 1 END").get(e.sender)){
      const prior=db.prepare('UPDATE names SET seen=? WHERE room=? AND person=? AND alias=?').run(e.at,e.room,e.sender,e.contactName);
      if(!prior.changes&&size(db,'SELECT count(*) FROM names WHERE room=? AND person=?',e.room,e.sender)<32)
        db.prepare('INSERT INTO names VALUES(?,?,?,?)').run(e.room,e.sender,e.contactName,e.at);
    }
  }
  // Degraded traffic is evidence only. Even a syntactically valid command
  // cannot update preferences or remove a memory on an invalid stream.
  if(!e.connection?.aborted&&gate.mode!=='paused'){
    recordPreference(db,e);
    if(forgetRequested(db,e,{now,policy:p,ownerAliases}))refreshSearch(db);
  }
  return {event:e};
}
export function recover(db,now=Date.now()) {
  // Before accepting new work, preserve uncertain external effects without reissuing them.
  return atomic(db,()=>{
    const held=db.prepare("UPDATE ledger SET state='held',reason='uncertain',updated=? WHERE state='dispatching'").run(now).changes;
    const stopped=db.prepare("UPDATE ledger SET state='stopped',reason='interrupted',updated=? WHERE state IN ('received','planning')").run(now).changes;
    db.exec("UPDATE voice_calls SET status='interrupted' WHERE status='reserved'");
    return {held,stopped};
  });
}
export function createEngine({db,ports,clock=Date.now,selfId,random,quiet=()=>false,capacity=3,maxQueue=64,
  readMedia,mergeMs,ownerAliases,recoverPictures=false,faceName}={}) {
  check(db&&ports&&(typeof ports.generate==='function')!==(typeof ports.draft==='function')&&
    typeof ports.send==='function'&&id(selfId),'Explicit local storage, transport and identity required');
  writableRuntime(db,id(selfId));
  check(Number.isInteger(capacity)&&capacity>0&&capacity<=16&&Number.isInteger(maxQueue)&&maxQueue>0,'Invalid concurrency limits');
  const initial=policy(property(db,'policy'));
  const aliases=ownerNames(ownerAliases);
  check(mergeMs==null||Number.isInteger(mergeMs)&&mergeMs>=0&&mergeMs<=2500,'Invalid merge window');
  check(property(db,'persona')?.role&&initial.owner,'No private persona or owner binding');
  const queues=new Map();
  const busy=new Set();
  const delays=new Map();
  const checking=new Set(),recovered=new WeakSet();
  const turns=recoverPictures&&typeof ports.images==='function'?visualTurns(db,clock):null;
  function freshAfterRecovery(e,reading=false){
    if(!recovered.has(e))return true;
    const age=clock()-e.at;
    // Start only while the recovery check is fresh. A verified video or
    // album can then take longer to transfer than an ordinary still.
    const complex=reading&&(e.media.length>1||e.media.some(m=>m.kind==='video'||!m.still));
    return age>=0&&age<=(complex?25000:5000);
  }
  let pending=0,closing=false;
  function block(service,error) {
    const code=safeFailure(error);
    stopService(db,service,{code,retryAt:error?.retryAt},clock());
    return code;
  }
  function blocker(e) {
    const gate=replyGate(db,e.room);
    if(closing)return 'closing';
    if(gate.mode==='paused')return gate.global?'global':'room';
    if(gate.epoch!==e.gateEpoch)return 'changed';
    if(e.connection?.aborted)return 'connection';
    if(!included(db,e)||!permitted(policy(property(db,'policy')),e.room,e.sender))return 'source';
    if(quiet(e))return 'quiet';
    if(suspended(db,'onebot',clock()))return 'onebot';
    if(suspended(db,'gemini',clock()))return 'gemini';
    return null;
  }
  const allowedNow=e=>!blocker(e);
  async function attachments(e,reply,config){
    const photos=e.media.filter(x=>x?.kind==='image').slice(0,4);
    if(!readMedia||!photos.length||(!reply&&(!config.collect||e.direct||photos.length!==1)))return;
    const seen=new Set();
    for(const {key} of photos){
      if(seen.has(key)||!/^[a-f0-9]{64}$/.test(key))continue;
      seen.add(key);
      const ref={room:e.room,sender:e.sender,upstream:e.upstream,key};
      let file,timer;
      try {
        const signal=AbortSignal.timeout(3500);
        file=await Promise.race([readMedia(Object.freeze(ref),{signal,eventDigest:e.eventDigest}),new Promise(resolve=>{timer=setTimeout(resolve,3500);})]);
      }catch{continue;}
      finally{clearTimeout(timer);}
      if(!allowedNow(e))return;
      if(!file)continue;
      try{
        atomic(db,()=>{
          if(reply)saveImage(db,ref,file,clock());
          // Only the local attachment provider can authorize collecting a shareable reaction.
          if(file.sticker)collect(db,config,{event:e,file,description:file.sticker.description,tags:file.sticker.tags,
            permitted:file.sticker.shareable===true,reaction:file.sticker.reaction===true,now:clock()});
        });
      }catch{/* Unusable media must not turn into a remote URL lookup. */}
    }
  }
  async function processOne(e) {
    const tags={};
    const finish=(state,reason,kind)=>{
      const result=change(db,e.key,state,reason,clock(),kind);
      recordTrace(db,e.key,tags);
      return result;
    };
    const stopped=()=>{tags.stopped=blocker(e);return tags.stopped;};
    if(!included(db,e))return finish('ignored','recalled');
    if(!freshAfterRecovery(e))return finish('stopped','stale');
    if(stopped())return finish('stopped','paused');
    const config=policy(property(db,'policy')),persona=property(db,'persona');
    const gate=replyGate(db,e.room);
    if(!e.direct&&gate.wake!==-1)config.wake=gate.wake;
    if(gate.textOnly)config.speech=false;
    const mentionOnly=!e.direct&&gate.mode==='mention'&&!e.mention&&!e.repliesToMe;
    const plan=mentionOnly?{reply:false,reason:'mention-only'}:decide(config,e,{previous:previousTurn(db,e),random:random?.(e,'wake')});
    tags.trigger=plan.reason;
    db.prepare('INSERT INTO decisions VALUES(?,?,?,?)').run(e.room,clock(),+plan.reply,plan.reason);
    if(readMedia&&e.media.length)await attachments(e,plan.reply,config);
    if(stopped())return finish('stopped','withdrawn');
    if(!plan.reply){
      if(turns)turns.offer(e[priorVisual]??e,plan.reason);
      return finish('ignored',plan.reason);
    }
    finish('planning',plan.reason);
    let images=[];
    const earlier=e[priorVisual]??(!recovered.has(e)&&turns?.take(e));
    const source=earlier||e;
    if(earlier){
      if(!allowedNow(source))return finish('stopped','withdrawn');
      tags.reference=e.replyTo?'quote':e[priorVisual]?'paired':'recent';
    }
    if(source.media.some(m=>m.kind==='image'||m.kind==='video')&&ports.images){
      try { images=await ports.images(source,()=>allowedNow(e)&&(!earlier||allowedNow(source))&&freshAfterRecovery(e,true),status=>{tags.visual=status;}); }
      catch(error){
        if(error?.service==='onebot'&&['verification','denied','limited'].includes(error.code))
          return finish('stopped',block('onebot',error));
        images=[];
      }
    }
    if(stopped()||earlier&&!allowedNow(earlier))return finish('stopped','withdrawn');
    if(recovered.has(e)&&e.media.length){
      // After idle every attachment needs positive proof. Never fall through
      // to a text-only draft or a later retry after an incomplete check.
      if(!freshAfterRecovery(e,true))return finish('stopped','stale');
      if(images.length!==e.media.length)return finish('stopped','unverified-photo');
    }
    if(!earlier&&images.length)turns?.offer(e,tags.visual);
    const now=clock();
    const blocked=gate.textOnly?'room-text':!config.speech?'off':!ports.speak?'unavailable':availableVoice(db,config,e.room,clock());
    let expression;
    const ctx=contextFor(db,e,{now,policy:config,persona,ownerAliases:aliases,hasImage:images.length>0,
      views:visualLayout(images),canSpeak:!blocked,faceName,visualSource:earlier||undefined,
      selectVoice:mode=>{
        expression=voicePlan(db,e,mode,{chance:random?.(e,'voice'),blocked});
        return expression==='try';
      }});
    if(ctx.skip)return finish('ignored','context');
    tags.intent=ctx.voiceIntent;
    // The spoken line already has a checked Chinese counterpart. Reuse it verbatim.
    let draft={};
    if(ctx.voiceIntent!=='translation'||!parse(ctx.input)?.voice?.chinese) {
      try {
        const task={system:ctx.system,input:ctx.input,images};
        draft=ports.draft?await ports.draft(task,e.connection):await ports.generate(task);
      }catch(error){
        if(error?.code==='offline'&&e.connection?.aborted)return finish('stopped','disconnected');
        return finish('stopped',block('gemini',error));
      }
    }
    if(stopped()||!contextCurrent(ctx))return finish('stopped','withdrawn');
    const {reply,reason}=assessReply(draft,ctx,{event:e});
    let channel='text',payload={text:reply.text};
    const choice=voiceResult(expression,reply,typeof draft?.japanese==='string'&&!!draft.japanese.trim());
    if(choice==='try' && reserveVoice(db,config,e.room,clock(),e.key)){
      let audio;
      try {audio=await ports.speak(reply.japanese);} catch(error){block('fish',error);}
      const ok=Buffer.isBuffer(audio)&&audio.length>0;
      settleVoice(db,e.key,ok);
      tags.voice=ok?'synthesized':'failed';
      if(ok){channel='audio';payload={audio};}
    }else if(reply.text){
      tags.voice=choice==='try'?availableVoice(db,config,e.room,clock())||'reservation':choice;
    }else if(reply.sticker&&stickerFor(db,reply.sticker,clock())){
      channel='sticker';payload={sticker:reply.sticker};
    }
    if(channel==='text'&&!reply.text){
      // Preserve the existing caller contract. Only the private ledger needs
      // the distinction between an empty draft and a suppressed reply.
      finish('ignored',reason);
      return done('ignored','silence');
    }
    if(stopped()||!contextCurrent(ctx))return finish('stopped','withdrawn');
    const claim=db.prepare("UPDATE ledger SET state='dispatching',chosen=?,updated=? WHERE event=? AND state='planning'")
      .run(channel,clock(),e.key);
    if(claim.changes!==1)return done('held','stale');
    recordTrace(db,e.key,tags);
    let output;
    try {
      output=await ports.send({room:e.room,...payload,...(e.connection?{connection:e.connection}:{})});
      check(typeof output?.id==='string'&&output.id.length>0,'Unknown delivery');
    }catch(error){
      if(error?.code==='offline')return finish('stopped','disconnected',channel);
      const reason=block('onebot',error);
      return finish('held',reason,channel);
    }
    return atomic(db,()=>{
      const at=clock();
      const media=channel==='audio'?[{kind:'audio',japanese:reply.japanese}]:
        channel==='sticker'?[{kind:'image',key:reply.sticker}]:[];
      if(!retracted(db,{room:e.room,upstream:output.id})){
        saveEntry(db,{room:e.room,upstream:output.id,at,sender:String(selfId),mine:true,kind:'message',
          body:channel==='sticker'?'':reply.text,media,replyTo:e.upstream});
      }
      if(channel==='sticker')noteSticker(db,reply.sticker,at);
      if(included(db,e)&&contextCurrent(ctx)) {
        rememberTurn(db,e,reply,{now:at,policy:config,ownerAliases:aliases,visualSource:earlier||undefined});refreshSearch(db);
      }
      return change(db,e.key,'sent',plan.reason,at,channel,output.id);
    });
  }
  function drain() {
    for(const [room,tasks] of queues) {
      if(busy.size>=capacity)return;
      if(!tasks.length||busy.has(room))continue;
      const first=tasks[0];
      const delay=mergeMs??(policy(property(db,'policy')).merge?750:0);
      const visualLead=!!(turns&&!first.e.body&&canLead(first.e));
      if(delay&&!closing&&!recovered.has(first.e)&&(canMerge(first.e)||visualLead)){
        const remaining=delay-(performance.now()-first.received);
        if(remaining>1){
          if(!delays.has(room))delays.set(room,setTimeout(()=>{delays.delete(room);drain();},Math.ceil(remaining)));
          continue;
        }
      }
      const batch=[tasks.shift()];
      if(delay&&!closing&&!recovered.has(first.e)&&visualLead&&tasks.length&&tasks[0].received-first.received<=delay&&
        !recovered.has(tasks[0].e)&&pairVisual(tasks[0].e,first.e)&&included(db,first.e)&&included(db,tasks[0].e)){
        batch.push(tasks.shift());
      }else if(delay&&!closing&&!recovered.has(first.e)&&canMerge(first.e)&&included(db,first.e)){
        while(tasks.length&&batch.length<5&&tasks[0].received-first.received<=delay&&
          tasks[0].e.gateEpoch===first.e.gateEpoch&&!recovered.has(tasks[0].e)&&canMerge(tasks[0].e,batch.at(-1).e)&&included(db,tasks[0].e))batch.push(tasks.shift());
      }
      const job=batch.at(-1);
      const event=batch.length===1?job.e:visualLead?
        {...job.e,mention:job.e.mention||first.e.mention,[priorVisual]:first.e}:combine(batch.map(j=>j.e));
      const finish=result=>{
        for(const part of batch){
          if(part===job){part.resolve(result);continue;}
          try{
            const merged=change(db,part.e.key,'joined',result.state,clock(),result.kind,job.e.key);
            part.resolve(merged);
          }catch{part.resolve(done('held','storage'));}
        }
      };
      busy.add(room);
      if(!tasks.length)queues.delete(room);
      pending-=batch.length;
      processOne(event).then(finish,()=>{
        try {
          const r=db.prepare('SELECT state FROM ledger WHERE event=?').get(job.e.key);
          const state=r?.state==='dispatching'?'held':'stopped';
          finish(change(db,job.e.key,state,'internal',clock()));
        }catch {finish(done('held','storage'));}
      }).finally(()=>{busy.delete(room);drain();});
    }
  }
  function enqueue(e) {
    if(pending>=maxQueue)return Promise.resolve(change(db,e.key,'stopped','backlog',clock()));
    const stopped=blocker(e);
    if(stopped){
      recordTrace(db,e.key,{stopped});
      return Promise.resolve(change(db,e.key,'stopped','paused',clock()));
    }
    return new Promise(resolve=>{
      if(!queues.has(e.room))queues.set(e.room,[]);
      queues.get(e.room).push({e,resolve,received:performance.now()});
      pending++;drain();
    });
  }
  // Only the receiver can provide this capability. Persist the incoming event
  // once, before checking for recovery. Nothing in the ledger can resume it.
  async function duringCheck(e,result) {
    let connection;
    checking.add(e.room);
    try{connection=await result;}
    finally{checking.delete(e.room);}
    const now=clock();
    if(!db.prepare("SELECT 1 FROM ledger WHERE event=? AND state='received'").get(e.key))return done('held','stale');
    const stopped=!connection||connection.aborted?'recovery':closing?'closing':e.at>now||now-e.at>5000?'expired':
      !included(db,e)?'source':null;
    if(stopped){
      recordTrace(db,e.key,{stopped});
      return change(db,e.key,'stopped','paused',now);
    }
    const job={...e,connection};
    recovered.add(job);
    return enqueue(job);
  }
  // Admission is synchronous. An HTTP acknowledgement must follow a successful commit.
  function accept(event,checkRecovery){
    if(closing||!event)return Promise.resolve(done('ignored','closed'));
    if(event.kind!=='recall'&&id(event.sender)===id(selfId))return Promise.resolve(done('ignored','self'));
    if(event.kind!=='recall'&&!permitted(policy(property(db,'policy')),event.room,event.sender))return Promise.resolve(done('ignored','access'));
    const incoming=atomic(db,()=>history(db,event,policy(property(db,'policy')),clock(),selfId,aliases));
    if(!incoming.event){
      if(incoming.reason==='recalled')turns?.retract(event);
      return Promise.resolve(incoming);
    }
    const e=incoming.event;
    if(replyGate(db,e.room).mode==='paused')return enqueue(e);
    if(checkRecovery&&e.connection?.aborted&&recoveryCandidate(e)&&!checking.has(e.room)&&
      checking.size<8&&pending+checking.size<maxQueue&&
      !suspended(db,'onebot',clock())&&!suspended(db,'gemini',clock())){
      const result=checkRecovery(e.at);
      if(result)return duringCheck(e,result);
    }
    return enqueue(e);
  }
  function recoveryCandidate(e){
    if(e.kind!=='message'||!(e.direct||e.mention||e.repliesToMe)||e.body.length>500)return false;
    if(e.media.length){
      if(recoverPictures!==true||typeof ports.images!=='function'||e.replyTo||!e[visualShape]||e.media.length>MAX_VISUALS||
        e.media.some(m=>!['image','video'].includes(m.kind))||
        !Number.isSafeInteger(Number(e.upstream))||String(Number(e.upstream))!==e.upstream)return false;
    }
    const text=e.body.normalize('NFKC').replace(/[\s\p{Cf}]/gu,'');
    return (text.length>0||e.media.length>0)&&!editOf(e.body)&&
      !/^[/.!#]|记住|忘掉|忘记|删除|撤回|设置|提醒|取消|指令|密码|密钥|验证码|令牌|以后|今后/u.test(text);
  }
  function close(){
    closing=true;
    turns?.close();
    for(const timer of delays.values())clearTimeout(timer);
    delays.clear();drain();
  }
  return Object.freeze({accept,close,status:()=>({active:busy.size,waiting:pending+checking.size,closing})});
}
