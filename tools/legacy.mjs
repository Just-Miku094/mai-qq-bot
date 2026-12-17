// 旧格式仅出现在一次性迁移工具中。核心和预览均不加载此模块。
import { readFileSync, existsSync, readdirSync, lstatSync, realpathSync } from 'node:fs';
import { join, relative, isAbsolute } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { check, scope, list, id, masked, compact, parse, digest, fingerprint } from '../src/foundation.mjs';
import { policy } from '../src/policy.mjs';
import { outreachSettings } from '../src/routine/outreach.mjs';
import { readLegacySpeech } from './legacy-speech.mjs';
import { ordinaryImage } from '../src/ports/onebot.mjs';

const databases = {
  chat:'messages.sqlite', living:'living-memory/living-memory.sqlite', identity:'identity-pilot.sqlite',
  relations:'relationship-pilot.sqlite', search:'memory/search.sqlite',
  incidents:'incident-pilot.sqlite', fish:'fish-voice.sqlite'
};
function inside(root,name) {
  const path=join(root,name);
  const part=relative(realpathSync(root),realpathSync(path));
  check(!part.startsWith('..') && !isAbsolute(part) && lstatSync(path).isFile(),'Invalid migration input path');
  return path;
}
export async function freeze(root, temporary) {
  const copies={};
  try {
    for(const [key,name] of Object.entries(databases)) {
      const from=new DatabaseSync(inside(root,name),{readOnly:true,allowExtension:false});
      const dest=join(temporary,key+'.sqlite');
      try {
        from.exec('PRAGMA query_only=ON;PRAGMA busy_timeout=5000');
        await backup(from,dest,{rate:128});
      } finally {from.close();}
      const copy=copies[key]=new DatabaseSync(dest,{readOnly:true,allowExtension:false});
      copy.exec('PRAGMA query_only=ON;PRAGMA trusted_schema=OFF;PRAGMA busy_timeout=5000');
      check(copy.prepare('PRAGMA quick_check').get().quick_check==='ok','Input integrity: '+key);
    }
    return copies;
  } catch(error) {for(const c of Object.values(copies)) c.close();throw error;}
}

const asTime=v=> Number.isSafeInteger(v) ? v : Date.parse(v)||0;
const text=v=>typeof v==='string'?v:'';
const json=v=>JSON.stringify(v??null);
const items=v=>list(v).map(String);
function plainMedia(raw,mine,body) {
  const parts=JSON.parse(raw||'[]');
  check(Array.isArray(parts),'Malformed media');
  return parts.map(a=>{
    const kind=['record','voice','audio'].includes(a?.kind)?'audio':compact(a?.kind,20);
    const media={kind,summary:compact(a?.summary,300),key:a?.file?digest(String(a.file)):'',face:compact(a?.faceId,15)};
    if(kind==='image'&&mine===0&&parts.length===1&&(a.sub_type===undefined||a.sub_type===0)&&ordinaryImage(a))
      media.still=true;
    if(kind==='audio'&&mine===1&&parts.length===1)Object.assign(media,readLegacySpeech(body));
    return media;
  });
}
function refs(raw) {
  if(!raw)return null;
  const obj=parse(raw);
  const value=obj?.id??obj?.messageId??obj?.mid;
  return /^-?\d+$/.test(String(value))?String(value):null;
}
export function convertConfig(cfg) {
  check(typeof cfg?.persona?.roleText==='string' && cfg.persona.roleText.trim(),'Missing persona');
  const s=cfg.sticker||{};
  const p=policy({
    name:cfg.persona.botName,owner:cfg.admin?.ownerUin,
    wake:cfg.store?.randomPercent, cooldown:cfg.humanize?.actions?.voiceCooldownMs,
    carry:cfg.conversation?.continuationWindowMs,merge:cfg.conversation?.burstMergeEnabled,poke:cfg.conversation?.pokeReplyEnabled,
    groupAllow:cfg.allow?.groups,privateAllow:cfg.allow?.private,groupDeny:cfg.deny?.groups,privateDeny:cfg.deny?.private,
    blocked:Object.keys(cfg.blocklist||{}),openGroups:cfg.allowAllWhenEmpty,openPrivate:cfg.allowAllWhenEmpty,
    speech:cfg.tts?.enabled,speechHour:cfg.tts?.maxPerHour,speechRoom:cfg.tts?.maxPerHourPerChat,
    collect:s.enabled && s.collectEnabled && s.autoCollect,collectHour:s.maxCollectPerHour,
    collectRoom:s.maxCollectPerHourPerChat,collectDay:s.maxCollectPerDay,minSightings:s.autoCollectMinSeen,
    proactive:cfg.proactive?.enabled
  });
  for (const [from,to] of [[cfg.allow?.groups,p.groupAllow],[cfg.allow?.private,p.privateAllow],
    [cfg.deny?.groups,p.groupDeny],[cfg.deny?.private,p.privateDeny]]) {
    check(list(from).every(v=>id(v)&&to.includes(id(v))),'Invalid allow or deny list');
  }
  check(!cfg.admin?.ownerUin || p.owner,'Missing owner binding');
  check(p.wake===cfg.store?.randomPercent && p.cooldown===cfg.humanize?.actions?.voiceCooldownMs,'Policy mismatch');
  check(p.speechHour===cfg.tts?.maxPerHour && p.speechRoom===cfg.tts?.maxPerHourPerChat,'Voice ceiling mismatch');
  return {policy:p,outreach:outreachSettings(cfg.proactive),persona:{role:cfg.persona.roleText,rules:text(cfg.persona.customRules),
    profile:compact(cfg.persona.behaviorProfile,64),participation:compact(cfg.persona.participation,64),
    nickname:text(cfg.persona.selfNickname),updated:asTime(cfg.persona.changedAt)},
    integration:{model:compact(cfg.api?.model,90),fish:compact(cfg.tts?.model,50),format:compact(cfg.tts?.format,12),
      ownerReferencePresent:Boolean(cfg.admin?.ownerUin),timeControl:Boolean(cfg.timeControl?.enabled),
      costGuard:Boolean(cfg.api?.budget?.enabled)}};
}
function prepareMemory(dir,db) {
  const rows=[];
  const people=join(dir,'memory','people');
  check(!lstatSync(people).isSymbolicLink(),'Unexpected memory directory');
  for(const entry of readdirSync(people).filter(f=>f.endsWith('.json')).sort()) {
    const data=JSON.parse(readFileSync(inside(dir,join('memory','people',entry)),'utf8'));
    check(id(data.userId),'Bad person key');
    for(const item of list(data.impressions)){
      const sources=list(item.sourceChatKeys);
      const room=sources.length===1?scope(sources[0])?.key:null;
      rows.push({room:room??'unassigned',person:id(data.userId),body:text(item.content),
        created:asTime(item.createdAt),updated:asTime(item.lastObservedAt)||asTime(item.createdAt)});
    }
  }
  const indexed=db.prepare("SELECT CAST(user_id AS TEXT) AS person,content FROM memory_fts WHERE kind='impression'").all();
  const key=r=>fingerprint([r.person,r.body??r.content]);
  const available=new Map();
  for(const r of indexed)available.set(key(r),(available.get(key(r))||0)+1);
  let matched=0;
  for(const r of rows)if(available.get(key(r))>0) {
    matched++;
    available.set(key(r),available.get(key(r))-1);
  }
  return {rows,searchCount:indexed.length,indexMatches:matched===indexed.length && matched===rows.length,
    drift:Math.max(indexed.length,rows.length)-matched};
}
function isExcluded(r,periods) {
  return r.event_kind==='recalled' || masked(r.ts,periods);
}
function traceSource(r,periods,turns,evidence) {
  const source=parse(r.source_json);
  if(!source || typeof source!=='object' || Array.isArray(source) ||
    ('turnIds' in source && !Array.isArray(source.turnIds)))return 'conflict';
  const ids=list(source.turnIds);
  if(source.turnCount>0&&!ids.length)return 'missing';
  if('turnCount' in source&&(!Number.isSafeInteger(source.turnCount)||source.turnCount!==ids.length))return 'conflict';
  if(new Set(ids.map(String)).size!==ids.length)return 'conflict';
  const sessions=source.sessionIds;
  if('sessionIds' in source&&(!Array.isArray(sessions)||sessions.some(s=>
    !(typeof s==='string'&&s.trim()||Number.isSafeInteger(s)))))return 'conflict';
  if(masked(r.created_at,periods)||masked(r.updated_at,periods)||masked(asTime(source.createdAt),periods))return 'excluded';
  let result='ok';
  for(const id of ids){
    if(!(typeof id==='string'&&id.trim()||Number.isSafeInteger(id)))return 'conflict';
    const key=String(id);
    if(!turns.has(key)&&!evidence.has(key)){result='missing';continue;}
    const primary=turns.has(key);
    const turn=primary?turns.get(key):evidence.get(key);
    if(!turn||!scope(turn.scope_key)||turn.scope_key!==r.scope_key||!Number.isSafeInteger(turn.created_at))return 'conflict';
    if(masked(turn.created_at,periods))return 'excluded';
    if(!primary||sessions&&'session_id' in turn){
      if(!turn.session_id||!list(sessions).map(String).includes(String(turn.session_id))||
         turn.created_at>r.updated_at+300000||turn.created_at<=0)return 'conflict';
      if(!primary&&result==='ok')result='corroborated';
    }
  }
  return result;
}
const numeric = v=>Number.isFinite(v)?v:0;
export function convert(root,life,db,put,at,{evidence=new Map(),fingerprints=[],retention}={}) {
  const read=(p,fallback)=>{
    if(fallback!==undefined && !existsSync(join(root,p))) return fallback;
    return JSON.parse(readFileSync(inside(root,p),'utf8'));
  };
  const rawConfig=read('config.json');
  const config=convertConfig(rawConfig);
  const excluded=read('history-exclusions.json');
  check(Array.isArray(excluded.intervals),'Missing history exclusions');
  const periods=excluded.intervals.map(p=>{
    const pair=[p.afterExclusiveMs,p.throughInclusiveMs];
    check(pair.every(Number.isSafeInteger)&&pair[0]<pair[1],'Bad history exclusion');
    return pair;
  });
  const impressions=prepareMemory(root,db.search);
  const rows=(from,stmt)=>db[from].prepare(stmt).iterate();
  const table=(from,name,cols='*')=>rows(from,'SELECT '+cols+' FROM '+name+' ORDER BY rowid');
  const turns=new Map(),traces=new Map();
  const provenance={missing:0,conflict:0,excluded:0,archivedMissing:0,corroborated:0,archivedMatched:0};
  const sessions=db.living.prepare('PRAGMA table_info(turns)').all().some(c=>c.name==='session_id');
  for(const t of table('living','turns','id,scope_key,created_at'+(sessions?',session_id':''))){
    const key=String(t.id);
    turns.set(key,turns.has(key)?null:t);
  }
  const existing=retention?new Set([...table('chat','chats','chat_key')].map(r=>r.chat_key)):null;
  const fields='id,scope_key,created_at,updated_at,source_json,status'+
    (retention?',type,summary,content,tags_json,importance,expires_at':'');
  for(const r of table('living','memories',fields)){
    const trace=traceSource(r,periods,turns,evidence);
    const result=retention?retention.checkNote({row:r,trace,turns,evidence,policy:config.policy,periods,
      days:rawConfig.livingMemory?.turnRetentionDays,rooms:existing}):trace;
    traces.set(r.id,result);
    if(r.status==='active'&&result!=='ok')provenance[result]++;
    if(r.status!=='active'&&result==='missing')provenance.archivedMissing++;
    if(r.status!=='active'&&result==='corroborated')provenance.archivedMatched++;
  }
  const reference=retention?.reference();
  if(reference){
    check(fingerprints.length<64,'Too many corroboration files');
    fingerprints=[...fingerprints,reference].sort();
  }
  const prefs={
    ...config,at,dbCount:Object.keys(db).length,provenance,referenceDigests:fingerprints,
    indexCount:impressions.searchCount,indexMatches:impressions.indexMatches,indexDrift:impressions.drift,
    window:'Asia/Shanghai', weather:'江之岛',profileVersion:1,speechArchive:1
  };
  const state=life ? JSON.parse(readFileSync(inside(life,'state.json'),'utf8')) : {};
  if(life) prefs.cabin={activity:compact(state.activity,50),energy:numeric(state.energy),mood:numeric(state.mood),
    hunger:numeric(state.hunger),cleanliness:numeric(state.cleanliness),at:asTime(state.updatedAt),
    started:asTime(state.startedAt),ends:asTime(state.endsAt),paused:!!state.paused,events:list(state.events).length};
  const guard=read('acp-access.json',null);
  if(guard) prefs.legacyHold={paused:true,until:numeric(guard.retryAt)};
  const fishRow=db.fish.prepare('SELECT state FROM budget LIMIT 1').get();
  const fish=fishRow?JSON.parse(fishRow.state):{};
  prefs.fishBlockedUntil=numeric(fish.blocked);
  put('stamp',Object.entries(prefs),([k,v])=>[k,json(v)]);
  put('exclusions',periods,p=>p);
  const rooms=new Set();
  put('rooms',table('chat','chats','chat_key'),r=>{
    const s=scope(r.chat_key);check(s,'Unrecognized conversation type');rooms.add(s.key);return [s.key,s.kind];
  });
  put('entries',table('chat','messages'),r=>{
    const hide=isExcluded(r,periods);
    return [r.chat_key,r.id,r.mid==null?null:String(r.mid),r.ts,String(r.sender_id||''),r.self?1:0,
      text(r.event_kind)||'message',hide?'':text(r.text),json(hide?[]:plainMedia(r.media,
        !r.event_kind||r.event_kind==='message'?r.self:0,text(r.text))),
      hide?null:refs(r.reply),+hide,1];
  });
  const relationships=new Map([...table('relations','relationship_states')].map(r=>[String(r.uin),r]));
  const overrides=new Map([...table('identity','identity_asset_overrides')].map(r=>[String(r.uin),r]));
  put('people',table('identity','people'),r=>{
    const person=String(r.uin);
    const a=relationships.get(person);
    const o=overrides.get(person);
    if(o?.deleted)return [person,'',null,null,0,null,null,0,'{"deleted":true}'];
    return [person,text(o?.primary_name||r.primary_name),r.first_seen_at,r.last_seen_at,r.message_count,
      a?.familiarity??null,a?.affinity??null,+(o?.is_friend??r.is_friend??0),text(o?.profile_json||r.profile_json)||'{}'];
  });
  put('memberships',table('identity','identity_sources'),r=>[r.chat_key,String(r.uin),r.message_count,r.last_seen_at]);
  put('names',table('identity','identity_aliases'),r=>[r.chat_key,String(r.uin),
    overrides.get(String(r.uin))?.deleted?'':text(r.alias),r.last_seen_at]);
  function* notes(){
    for(const r of table('living','memories')){
      const state=r.status!=='active'?'archive':!rooms.has(r.scope_key)||!['ok','corroborated'].includes(traces.get(r.id))?'review':'active';
      yield ['m:'+r.id,r.scope_key,'',r.type,text(r.summary),text(r.content),json(items(parse(r.tags_json))),r.created_at,
        r.updated_at,r.expires_at,state,r.importance,'memory'];
    }
    for(const [i,r] of impressions.rows.entries()){
      const active=!overrides.get(r.person)?.deleted && rooms.has(r.room) &&
        (scope(r.room)?.kind!=='private'||scope(r.room).id===r.person) && !masked(r.created,periods)&&!masked(r.updated,periods);
      yield ['i:'+i,r.room,r.person,'impression','',r.body,'[]',r.created,r.updated,null,active?'active':'review',0.5,'impression'];
    }
  }
  put('notes',notes(),r=>r);
  put('revisions',table('living','memory_versions'),r=>['m:'+r.memory_id,r.version,r.created_at,text(r.snapshot_json)]);
  const stickers=read('stickers.json');
  check(Array.isArray(stickers),'Missing sticker catalog');
  const seen=read('sticker-sightings.json',{}).items||{};
  put('stickers',stickers,r=>[String(r.id),text(r.resId),text(r.localNote||r.desc),json(items(r.tags)),
    numeric(r.useCount),+!!r.hidden,numeric(seen[r.srcKey]?.n),asTime(r.createdAt),asTime(r.lastUsedAt)]);
  put('voice_calls',list(fish.times),(r,i)=>['old:'+i,'unknown',Number(r),'imported']);
  put('decisions',list(read('decision-log.json',{}).items),r=>[text(r.chatKey),asTime(r.at),+!!r.shouldRespond,compact(r.tier||r.outcome,64)]);
  // 旧操作仅作归档，绝不导入新版待办、发送队列、插件、登录信息和旧后台脚本。
  function* archive(){
    for(const [from,name,cols] of [
      ['chat','outbox','id,state,created_at'],['chat','runs','id,state,expires_at'],
      ['chat','effects','id,kind,state,created_at,settled_at'],['chat','conversation_threads','chat_key,state,topic,updated_at'],
      ['chat','thread_checkpoints','id,chat_key,version,created_at'],
      ['identity','incoming_friend_requests','id,status,created_at'],['identity','identity_asset_overrides','uin,deleted,updated_at'],
      ['relations','relationship_states','uin,familiarity,affinity,friction,message_count,active_days,last_interaction_at'],
      ['incidents','incidents','id,category,severity,state,count,first_at,last_at'],
      ['living','turns','id,scope_key,created_at']]){
        let i=0;for(const row of table(from,name,cols))yield [name,++i,json(row)];
    }
    let ix=0;
    for(const [key,val] of Object.entries(seen)){
      yield ['sticker_observations',++ix,json({key:digest(key),seen:numeric(val?.n),at:asTime(val?.at)})];
    }
    for(const [file,names] of [['social-topology',['ownMoments','feedPulses','commentThreads','profileLikes']],
        ['qzone-interactions',['feeds','comments','watchedPosts']],['life-feed',['offers','candidates','records']],
        ['sticker-collection-receipts',['records']]]){
      const data=read(file+'.json',{});
      for(const name of names){
        const vals=Object.values(data[name]??{});
        for(const [i,r] of vals.entries())yield [file+'.'+name,i+1,json({
          at:asTime(r?.at||r?.createdAt||r?.updatedAt),status:compact(r?.status,32),fingerprint:fingerprint(r)
        })];
      }
    }
  }
  put('archive',archive(),r=>r);
  return {memory:impressions.rows.length,searchCount:impressions.searchCount,indexMatches:impressions.indexMatches};
}
