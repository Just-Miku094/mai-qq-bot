// OneBot gap evidence. Never fetch history here or submit past messages to the live engine.
import { randomBytes } from 'node:crypto';
import { atomic,check,fingerprint,id,masked,parse,scope,sign } from './foundation.mjs';
import { exclusions,property,writableRuntime } from './storage.mjs';
import { policy,permitted } from './policy.mjs';
import { MAX_WEBHOOK_BYTES,messageId,normalizeEvent } from './ports/onebot.mjs';
import { editOf } from './dialogue/recall.mjs';

const name='runtime:stream-history';
const windowMs=30*60_000;
const second=t=>Math.floor(t/1000)*1000;
const valid=t=>Number.isSafeInteger(t)&&t>0;
const requireHistory=ok=>check(ok,'Invalid history evidence');
const bound=(db,me)=>id(parse(db.prepare("SELECT value FROM service_notes WHERE key='runtime:account'").get()?.value)?.account)===me;

function load(db) {
  const row=db.prepare('SELECT value FROM service_notes WHERE key=?').get(name);
  if(!row){
    const captured=property(db,'at');
    requireHistory(captured==null||valid(captured));
    return {last:captured,gaps:[],expired:0};
  }
  const state=parse(row.value);
  requireHistory(valid(state?.last)&&Array.isArray(state.gaps)&&state.gaps.length<=12&&
    Number.isSafeInteger(state.expired)&&state.expired>=0);
  let latest=0;
  for(const gap of state.gaps) {
    requireHistory(valid(gap?.from)&&valid(gap.until)&&gap.from>=latest&&gap.until>gap.from&&
      gap.until<=Math.ceil(state.last/1000)*1000&&gap.from%1000===0&&gap.until%1000===0&&
      gap.partial===(gap.until-gap.from>windowMs));
    latest=gap.until;
  }
  return state;
}

// A checkpoint only records a stream observation. It is not a delivery receipt.
// Repeat the last observed second to catch messages lost before disconnect detection.
export function historyMonitor(db,{selfId,clock=Date.now}){
  const me=id(selfId);
  requireHistory(me&&bound(db,me));
  writableRuntime(db,me);
  let pending=load(db);
  const save=db.prepare('INSERT OR REPLACE INTO service_notes VALUES(?,?)');
  let floor=0,unhealthy=false,session=randomBytes(32);
  function observe(reconnected=false,healthy=true){
    const now=clock();
    requireHistory(valid(now));
    // While offline, receipt of a heartbeat does not prove delivery of chat.
    // Keep the last healthy observation until the first healthy beat returns.
    if(!healthy&&unhealthy&&!reconnected)return;
    const recovered=unhealthy&&healthy;
    if(reconnected||recovered)session=randomBytes(32);
    if(pending.last!==null){
      requireHistory(now>=pending.last-1000);
      if(healthy&&!reconnected&&!recovered&&now-pending.last<10_000)return;
    }
    // A whole-second timestamp cannot say which side of a fractional-second
    // reconnection a message belongs to. Include that second in the review.
    const until=Math.ceil(Math.max(now,pending.last??0)/1000)*1000;
    const next={...pending,gaps:pending.gaps.map(g=>({...g}))};
    if(reconnected||recovered)floor=until;
    unhealthy=!healthy;
    if(!healthy&&pending.last!==null)return;
    if((reconnected||recovered)&&pending.last!==null){
      const from=second(pending.last);
      if(until>from){
        const gap={from,until,partial:until-from>windowMs};
        const last=next.gaps.at(-1);
        if(last&&last.until>=from){
          last.until=until;
          last.partial=until-last.from>windowMs;
        }else next.gaps.push(gap);
        if(next.gaps.length>12){next.gaps.shift();next.expired++;}
      }
    }
    next.last=Math.max(pending.last??0,now);
    save.run(name,JSON.stringify(next));
    pending=next;
  }
  function status(){
    return {last:pending.last,expired:pending.expired,gaps:pending.gaps.map(g=>({...g}))};
  }
  function review(input,approval){
    requireHistory(!unhealthy&&!db.isTransaction&&bound(db,me));
    writableRuntime(db,me);
    const run=()=>{
      const gap=load(db).gaps.find(g=>g.from===input?.from&&g.until===input?.until);
      requireHistory(gap);
      return compare(db,{...input,selfId:me,now:clock()},approval,session);
    };
    return approval===undefined?run():atomic(db,run);
  }
  return Object.freeze({observe,status,review,late:time=>Number.isSafeInteger(time)&&time*1000<floor});
}

// Offline audit uses a read-only snapshot. There is no write argument on this export.
export function inspectHistory(db,input) {
  return compare(db,input);
}

function compare(db,{selfId,room,from,until,now,checkedAt,items},approval,session){
  const me=id(selfId),s=scope(room);
  requireHistory(me&&s?.kind==='group'&&valid(from)&&valid(until)&&from<until&&from%1000===0&&
    until%1000===0&&valid(now)&&valid(checkedAt)&&until<=checkedAt&&checkedAt<=now&&now-checkedAt<=120_000);
  const p=policy(property(db,'policy'));
  requireHistory(p.groupAllow.includes(s.id)&&!p.groupDeny.includes(s.id));
  requireHistory(Array.isArray(items)&&items.length<=100);
  const periods=exclusions(db);
  const since=Math.max(from,until-windowMs);
  const seen=new Map(),candidates=[];
  const rows=db.prepare('SELECT sender,mine,hidden,happened FROM entries WHERE room=? AND upstream=? LIMIT 2');
  const withdrawn=db.prepare('SELECT 1 FROM retractions WHERE room=? AND upstream=?');
  const handled=db.prepare('SELECT 1 FROM ledger WHERE event=?');
  const report={total:items.length,existing:0,duplicate:0,skipped:0,eligible:0,conflicts:0,imported:0,
    partial:from<since||items.length===100};
  let bytes=0;
  for(const item of items){
    const raw=item?.event;
    requireHistory(raw&&typeof raw==='object'&&!Array.isArray(raw)&&id(raw.self_id)===me&&
      raw.message_type==='group'&&id(raw.group_id)===s.id&&typeof item.visible==='boolean');
    const encoded=JSON.stringify(raw);
    const n=Buffer.byteLength(encoded);
    bytes+=n;
    requireHistory(n<=MAX_WEBHOOK_BYTES&&bytes<=4*MAX_WEBHOOK_BYTES);
    // A deleted, empty, outgoing or otherwise unusable copy with the same
    // upstream ID must invalidate approval of a visible copy on this page.
    const key=messageId(raw.message_id);
    if(key){
      const mark=fingerprint([encoded,item.visible]);
      if(seen.has(key)){
        if(seen.get(key)===mark)report.duplicate++;
        else report.conflicts++;
        continue;
      }
      seen.set(key,mark);
    }
    if(raw.post_type==='message_sent'||id(raw.user_id)===me){report.skipped++;continue;}
    const e=normalizeEvent(raw,{now:until,selfId:me,maxAgeMs:windowMs});
    if(!e||e.kind!=='message'||e.room!==room||e.at<since||e.at>=until){
      report.skipped++;continue;
    }
    if(raw.sender?.user_id!==undefined&&id(raw.sender.user_id)!==e.sender){report.conflicts++;continue;}
    if(!item.visible||raw.recalled||raw.deleted||raw.hidden||masked(e.at,periods)||
      !permitted(p,room,e.sender)||withdrawn.get(room,e.upstream)){report.skipped++;continue;}
    const [row,extra]=rows.all(room,e.upstream);
    if(row){
      if(extra||row.mine||row.sender!==e.sender||Math.abs(row.happened-e.at)>5000)report.conflicts++;
      else if(row.hidden)report.skipped++;
      else report.existing++;
      continue;
    }
    if(handled.get(e.key)||!e.body||e.mention||e.replyTo||e.media.length||editOf(e.body)||
       !Array.isArray(raw.message)||!raw.message.every(x=>x?.type==='text')||
       (raw.sub_type!==undefined&&raw.sub_type!=='normal')||
       /^[\/.!#]|\[CQ:|记住|忘掉|忘记|删除|撤回|设置|提醒|取消|指令|密码|密钥|验证码|令牌|以后|今后/imu.test(e.body.normalize('NFKC').replace(/\p{Cf}|[^\S\n]/gu,''))){
      report.skipped++;continue;
    }
    candidates.push(e);
  }
  report.eligible=candidates.length;
  candidates.sort((a,b)=>a.at-b.at);
  // Bind approval to this account, snapshot of permissions, time window and entire page.
  if(!session)return report;
  const proof=sign(session,fingerprint([me,room,from,until,checkedAt,p,periods,items,report,candidates.map(e=>e.key)]));
  if(approval===undefined)return {...report,proof};
  requireHistory(approval?.confirmed===true&&approval.proof===proof&&!report.conflicts&&!report.partial&&report.eligible>0&&
    now-until<=windowMs&&db.isTransaction);
  let seq=db.prepare('SELECT coalesce(max(seq),0) AS n FROM entries WHERE room=?').get(room).n;
  db.prepare("INSERT OR IGNORE INTO rooms VALUES(?,'group')").run(room);
  const entry=db.prepare("INSERT INTO entries VALUES(?,?,?,?,?,0,'message',?,'[]',NULL,0,0)");
  const record=db.prepare("INSERT INTO ledger VALUES(?,?,?,'ignored','history',NULL,NULL,?)");
  for(const e of candidates){
    entry.run(room,++seq,e.upstream,e.at,e.sender,e.body);
    record.run(e.key,room,now,now);
    report.imported++;
  }
  return report;
}
