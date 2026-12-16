import {check,DAY,id,masked} from '../foundation.mjs';
import {exclusions} from '../storage.mjs';
import {change,environment,expired,insert,labelFor,loadItem,requireOwner,timeOK,transact,validKey} from './store.mjs';
import {checkCopy,validCopy} from './privacy.mjs';

export {installSocial} from './store.mjs';
export {relationshipFor,relationshipOverview} from './privacy.mjs';

const pending=row=>row.kind==='friend'?'pending':'draft';
const safeState=(row,now)=>expired(row,now)?'expired':row.state;
function present(row,now){
  const item={id:row.id,state:safeState(row,now),at:row.created,revision:row.revision};
  if(row.delivery!=='idle')item.delivery=row.delivery;
  if(row.kind==='friend')return {...item,label:labelFor(row.subject)};
  check(validCopy(row.title,row.body),'Invalid social copy');
  return {...item,title:row.title,text:row.body};
}
function seen(db,key){
  return db.prepare('SELECT i.* FROM social_seen s JOIN social_items i ON i.id=s.item WHERE s.hash=?').get(key);
}
function remember(db,key,row){
  db.prepare('INSERT INTO social_seen VALUES(?,?)').run(key,row.id);
}
function permittedItem(env,row,periods){
  return row.kind==='friend'?!env.blocked.has(row.subject)&&!masked(row.created,periods):validCopy(row.title,row.body);
}

// Record an incoming request only. No request flag, QQ number, sender profile,
// comment, callback or arbitrary payload survives this boundary.
export function receiveFriend(db,{sender,key,at,now=Date.now()}={}){
  check(typeof sender==='string'&&id(sender)&&validKey(key)&&timeOK(at)&&timeOK(now)&&at<=now,'Invalid friend event');
  return transact(db,()=>{
    const env=environment(db,now);
    const subject=env.subject(sender);
    const periods=exclusions(db);
    check(!env.blocked.has(subject)&&!masked(at,periods),'Friend request unavailable');
    const stamp=env.tag('friend-event',key);
    const prior=seen(db,stamp);
    if(prior){
      check(prior.subject===subject&&prior.updated<=now&&permittedItem(env,prior,periods),'Friend request unavailable');
      return present(prior,now);
    }
    const latest=db.prepare("SELECT * FROM social_items WHERE kind='friend' AND subject=? "+
      'ORDER BY created DESC,rowid DESC LIMIT 1').get(subject);
    let item;
    if(latest){
      check(latest.updated<=now,'Invalid social clock');
      // A new key cannot bypass a live decision, a held receipt or a completed
      // acceptance. Late callbacks cannot resurrect an expired request.
      if(at<latest.expires||['reserved','held','confirmed'].includes(latest.delivery)) {
        check(permittedItem(env,latest,periods),'Friend request unavailable');
        item=latest;
      }else if(latest.state!=='expired'&&expired(latest,now)){
        change(db,latest,now,'expired',{state:'expired',role:'system'});
      }
    }
    item??=insert(db,{kind:'friend',subject,at,now,expires:at+7*DAY});
    remember(db,stamp,item);
    return present(item,now);
  });
}

// The caller must already have verified the webhook. Ignore invalidated
// applicants without turning a policy rejection into an upstream retry.
export function acceptFriend(db,event){
  const {at,now,sender}=event;
  return transact(db,()=>{
    const env=environment(db,now);
    if(env.blocked.has(env.subject(sender))||masked(at,exclusions(db)))return false;
    try{receiveFriend(db,event);return true;}
    catch(error){
      if(error?.message==='Friend request unavailable')return false;
      throw error;
    }
  });
}

export function ownerDesk(db,{actor,now=Date.now(),limit}={}){
  requireOwner(environment(db,now,actor));
  return socialOverview(db,{now,limit});
}

export function createDraft(db,{title,text,key,now=Date.now()}={}){
  check(validCopy(title,text)&&(key===undefined||validKey(key)),'Invalid social copy');
  return transact(db,()=>{
    const env=environment(db,now);
    const header=title.trim().normalize('NFC');
    const body=text.trim().normalize('NFC');
    checkCopy(db,header,body);
    const stamp=env.tag('draft-body',body.normalize('NFKC').replace(/\s/gu,''));
    const ticket=key===undefined?null:env.tag('draft-key',key);
    const keyed=ticket&&seen(db,ticket);
    const duplicate=seen(db,stamp);
    if(keyed)check(keyed.id===duplicate?.id,'Draft key already used');
    const item=duplicate??insert(db,{kind:'draft',title:header,body,at:now,now});
    check(item.updated<=now,'Invalid social clock');
    if(!duplicate)remember(db,stamp,item);
    if(ticket&&!keyed)remember(db,ticket,item);
    return present(item,now);
  });
}

// Read-only. Expiration is projected without requiring a timer or housekeeping.
export function socialOverview(db,{now=Date.now(),limit=64}={}){
  check(Number.isInteger(limit)&&limit>=1&&limit<=200,'Invalid social limit');
  const env=environment(db,now);
  const periods=exclusions(db);
  const friends=[],drafts=[];
  const totals={pending:0,draft:0,approved:0,ignored:0,expired:0,held:0};
  for(const row of db.prepare("SELECT * FROM social_items WHERE updated<=? ORDER BY CASE "+
    "WHEN delivery IN('held','reserved') THEN 0 WHEN state='draft' OR (state='pending' AND expires>?) THEN 1 ELSE 2 END,"+
    'updated DESC,rowid DESC').iterate(now,now)){
    if(!permittedItem(env,row,periods))continue;
    const item=present(row,now);
    totals[item.state]++;
    if(row.delivery==='held'||row.delivery==='reserved')totals.held++;
    const target=row.kind==='friend'?friends:drafts;
    if(target.length<limit)target.push(item);
  }
  return {friends,drafts,totals};
}

export function reviewSocial(db,{id,revision,op,actor,now=Date.now()}={}){
  check(['approve','ignore','undo'].includes(op),'Invalid social operation');
  return transact(db,()=>{
    const env=environment(db,now,actor);
    requireOwner(env);
    const row=loadItem(db,id,revision,now);
    check(!expired(row,now)&&row.delivery==='idle','Review unavailable');
    let state;
    if(op==='undo'){
      check(['approved','ignored'].includes(row.state),'Review unavailable');
      state=pending(row);
    }else{
      check(row.state===pending(row),'Review unavailable');
      if(op==='approve')check(permittedItem(env,row,exclusions(db)),'Review unavailable');
      state=op==='approve'?'approved':'ignored';
    }
    return present(change(db,row,now,op,{state}),now);
  });
}

// Local bookkeeping only. Nothing in this module can perform an external action.
// A manual reservation is independent of approval and never exposes the target.
export function reserveSocial(db,{id,revision,actor,confirmed,now=Date.now()}={}){
  return transact(db,()=>{
    const env=environment(db,now,actor);
    requireOwner(env);
    const row=loadItem(db,id,revision,now);
    check(confirmed===true&&row.state==='approved'&&row.delivery==='idle'&&!expired(row,now)&&
      permittedItem(env,row,exclusions(db)),'Reservation unavailable');
    return present(change(db,row,now,'reserve',{delivery:'reserved'}),now);
  });
}

export function settleSocial(db,{id,revision,actor,outcome,now=Date.now()}={}){
  return transact(db,()=>{
    const env=environment(db,now,actor);
    requireOwner(env);
    const row=loadItem(db,id,revision,now);
    check(row.delivery==='reserved','No outstanding reservation');
    const delivery=outcome==='confirmed'||outcome==='failed'?outcome:'held';
    return present(change(db,row,now,delivery,{delivery}),now);
  });
}

// A crash is ambiguous. Only an explicit human reconciliation can settle it.
// Neither failure nor reconciliation puts the item back in the dispatch queue.
export function recoverSocial(db,{now=Date.now()}={}){
  check(timeOK(now),'Invalid social clock');
  return transact(db,()=>{
    const rows=db.prepare("SELECT * FROM social_items WHERE delivery='reserved' AND updated<=?").all(now);
    for(const row of rows)change(db,row,now,'recover',{delivery:'held',role:'system'});
    return rows.length;
  });
}
export function resolveSocial(db,{id,revision,actor,confirmed,outcome,now=Date.now()}={}){
  return transact(db,()=>{
    const env=environment(db,now,actor);
    requireOwner(env);
    const row=loadItem(db,id,revision,now);
    check(confirmed===true&&row.delivery==='held'&&['confirmed','failed'].includes(outcome),'Resolution unavailable');
    return present(change(db,row,now,'resolve',{delivery:outcome}),now);
  });
}

export function socialHistory(db,{id,revision,actor,now=Date.now()}={}){
  const env=environment(db,now,actor);
  requireOwner(env);
  const row=loadItem(db,id,revision,now);
  return db.prepare('SELECT revision,at,op,role,state,delivery FROM social_events WHERE item=? ORDER BY revision')
    .all(row.id).map(e=>({...e}));
}
