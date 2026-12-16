import {check,id,masked,scope,DAY,CHINA} from '../foundation.mjs';
import {permitted,policy} from '../policy.mjs';
import {property,exclusions} from '../storage.mjs';
import {environment,labelFor,requireOwner,timeOK} from './store.mjs';

// Only short, newly authored copy may be reviewed. Application comments,
// identifiers and attachments are not part of the social input format.
const suspicious=/(?:https?|file|data):|www\.|[\w.-]+@[\w.-]+|[<>\[\]{}\\]|(?:\d[\s.·_-]*){5}|[零〇一二三四五六七八九幺]{6,}|(?:QQ|UIN|微信|群号|手机|电话|住址|身份证|私信|私聊|真名|本名|账号|密码|密钥|口令|令牌|验证码|凭据|转述|原话|聊天记录|转发自)|(?:bearer|authorization|api[ _-]?key|access[ _-]?token|password|secret|token\s*[:=]|sk[-_]|AIza|ghp_|BEGIN [A-Z]+ KEY)|[a-z0-9_+/=-]{22,}/iu;

function plain(text,limit) {
  if(typeof text!=='string'||text.length>limit*2||!text.trim()||[...text].length>limit||
     /[\p{Cc}\p{Cs}\p{Cf}]/u.test(text))return false;
  const folded=text.normalize('NFKC');
  return !suspicious.test(folded)&&!suspicious.test(folded.replace(/\s/gu,''));
}
export function validCopy(title,body){
  return plain(title,48)&&plain(body,300)&&plain(title+' '+body,349);
}
export function checkCopy(db,title,body){
  check(validCopy(title,body),'Invalid social copy');
  const value=(title+' '+body).normalize('NFKC').toLowerCase();
  // Compare in the database. Never hydrate or return another person's history.
  const quoted=db.prepare("SELECT 1 FROM entries WHERE hidden=0 AND body<>'' AND "+
    "(trim(body)=? OR trim(body)=? OR (length(trim(body))>=6 AND instr(?,trim(body))>0) "+
    "OR (length(?)>=6 AND instr(body,?)>0)) LIMIT 1").get(title,body,title+' '+body,body,body);
  const named=db.prepare("SELECT 1 FROM (SELECT label AS name FROM people UNION ALL SELECT alias AS name FROM names) "+
    "WHERE length(trim(name))>=2 AND instr(?,lower(trim(name)))>0 LIMIT 1").get(value);
  check(!quoted&&!named,'Invalid social copy');
}

// Derive activity from live entries. Recalls and exclusions take effect immediately.
function activity(db,now,filter=null){
  const start=Math.floor((now+CHINA)/DAY)*DAY-CHINA-6*DAY;
  const query="SELECT e.room,e.sender,sum(CASE WHEN e.happened>=? THEN 1 ELSE 0 END) AS recent,"+
    "sum(CASE WHEN e.happened<? THEN 1 ELSE 0 END) AS prior,"+
    "count(DISTINCT CASE WHEN e.happened>=? THEN cast((e.happened+?)/? AS INTEGER) END) AS days "+
    "FROM entries e WHERE e.mine=0 AND e.kind='message' AND e.hidden=0 "+
    "AND e.happened BETWEEN ? AND ? "+
    "AND NOT EXISTS(SELECT 1 FROM retractions t WHERE t.room=e.room AND t.upstream=e.upstream) "+
    "AND NOT EXISTS(SELECT 1 FROM exclusions x WHERE e.happened>x.after_ms AND e.happened<=x.through_ms) "+
    (filter?"AND e.room=? AND e.sender=? ":"")+
    "GROUP BY e.room,e.sender ORDER BY recent DESC,prior DESC,e.room,e.sender";
  const base=[start,start,start,CHINA,DAY,start-7*DAY,now];
  return filter?db.prepare(query).get(...base,filter.room,filter.person):db.prepare(query).iterate(...base);
}
function trendFor(counts){
  const recent=counts?.recent??0;
  const prior=counts?.prior??0;
  const trend=recent+prior<3?'unknown':recent>prior?'up':recent<prior?'down':'steady';
  return {recent,prior,activeDays:counts?.days??0,trend};
}

// A sealed snapshot cannot have the social tables installed. Aggregate only,
// using the same admission and comparison windows as the private desk.
export function activityBuckets(db,now){
  check(timeOK(now),'Invalid social clock');
  const p=policy(property(db,'policy'));
  const totals={up:0,down:0,steady:0,unknown:0};
  for(const row of activity(db,now)){
    if(permitted(p,row.room,row.sender))totals[trendFor(row).trend]++;
  }
  return totals;
}

// The same speaker in another room is deliberately given an unrelated label.
export function relationshipOverview(db,{actor,now=Date.now(),limit=24}={}){
  check(Number.isInteger(limit)&&limit>0&&limit<=100,'Invalid social limit');
  const env=environment(db,now,actor);
  requireOwner(env);
  const rows=[];
  for(const r of activity(db,now)){
    if(!permitted(env.p,r.room,r.sender))continue;
    const label=labelFor(env.tag('activity',r.room,r.sender));
    rows.push({label,...trendFor(r)});
    if(rows.length===limit)break;
  }
  return rows;
}

// Identity is available only to the speaker in an explicitly authorized DM.
export function relationshipFor(db,{room,person,viewer,now=Date.now()}={}){
  check(timeOK(now),'Invalid social clock');
  const p=policy(property(db,'policy'));
  const s=scope(room);
  if(!s||typeof person!=='string'||!id(person)||viewer!==person||!permitted(p,room,person))return null;
  const result=trendFor(activity(db,now,{room,person}));
  if(s.kind!=='private'||(p.owner!==person&&!p.privateAllow.includes(person)))return result;
  const profile=db.prepare("SELECT CASE WHEN json_valid(profile) THEN json_extract(profile,'$.deleted') ELSE 1 END AS removed "+
    "FROM people WHERE person=?").get(person);
  if(profile?.removed)return result;
  const alias=db.prepare("SELECT alias,seen FROM names WHERE room=? AND person=? AND seen<=? ORDER BY seen DESC,rowid DESC LIMIT 1")
    .get(room,person,now);
  if(alias&&!masked(alias.seen,exclusions(db))&&plain(alias.alias,24))result.display=alias.alias.trim();
  return result;
}
