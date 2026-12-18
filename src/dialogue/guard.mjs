import {compact, id, list, masked, scope} from '../foundation.mjs';
import {exclusions, property} from '../storage.mjs';
import {policy as readPolicy,permitted} from '../policy.mjs';
import {addressMask,ownerNames} from './address.mjs';

const account = /\b(?:group|private|user|uin|qq|openid)\s*[:=#：]?\s*\d+\b|(?:群号|扣扣号?|账号|企鹅号)\s*[:：]?\s*\d+|(?:\d[\s.-]?){5,}\d|\d{5,}/gi;
const link = /(?:https?|file):\/\/[^\s<>"，。]+|\b[\w.-]+@[\w.-]+\.\w+\b/giu;
const secret = /(?:bearer\s+|(?:api[_-]?key|access[_-]?token|password|secret|密钥|令牌)\s*[:=：]\s*)[^\s，。]+|(?:sk-|AIza|ghp_)[\w-]{8,}/giu;
const cq = /\[\s*CQ\s*:[^\]\n]*\]|<at\b[^>]*>.*?<\/at>|<at\b[^>]*\/>/giu;

// 所有进入模型的字符串都经过这里。数据库中的人名和真实 ID 只在本地做替换。
export function scrub(value, limit = 360) {
  if(typeof value!=='string')return '';
  return compact(value.normalize('NFKC').replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu,'')
    .replace(cq,'').replace(secret,'〔已隐藏〕').replace(link,'〔链接〕').replace(account,'〔编号〕'),limit);
}

// Rendered references in historical messages are not words spoken by the sender.
// Keep the evidence immutable and separate the author at the point of use.
export function authored(row) {
  const raw=typeof row?.body==='string'?row.body:'';
  if(!row?.legacy)return raw;
  const s=raw.normalize('NFKC').trim();
  // A rendered audio tag includes private annotations. Only a verified
  // outbound recording can supply its public words, through its media fields.
  if(/^\[语音(?:\d|[·:\]])/u.test(s))return '';
  if(!s.startsWith('[引用#'))return raw;
  // Older clients nested a literal audio marker in the quotation. Consume
  // both delimiters only for this grammar. A generic last-bracket match
  // could turn quoted content into an instruction from the current sender.
  const audio=/^\[引用#(-?\d{1,20})[·|][^\[\]:\r\n]{1,64}:(?:@\d{1,20}\s*)?\[语音\]\]\s*/u.exec(s);
  const header=audio??/^\[引用#(-?\d{1,20})(?!\d)[^\[\]\r\n]{0,1024}\]\s*/u.exec(s);
  if(!header||header[1]!==row.reply_to)return '';
  const tail=s.slice(header[0].length).replace(/^@[^\n]{1,64}?\([^)\n]{1,28}\)\s+/u,'').trim();
  if(tail.startsWith('@')||tail.includes(']')||tail.includes('[引用#'))return '';
  return tail;
}

function registered(db,owner) {
  if(!owner)return [];
  const label=db.prepare('SELECT label FROM people WHERE person=?').get(owner)?.label;
  const rows=db.prepare('SELECT alias FROM names WHERE person=? GROUP BY alias ORDER BY max(seen) DESC,alias LIMIT 48').all(owner);
  return [label,...rows.map(row=>row.alias)].map(v=>scrub(v,50)).filter(v=>v&&!/[〔〕]/u.test(v));
}

function addresses(db,p,privateOwner,extras) {
  const local=ownerNames(extras);
  const registeredNow=()=>privateOwner?[]:registered(db,p.owner);
  const keys=registeredNow();
  const hide=privateOwner?line=>line:addressMask([...keys,...local],p.alias);
  const current=()=>readPolicy(property(db,'policy')).owner===p.owner&&
    JSON.stringify(registeredNow())===JSON.stringify(keys);
  return {hide,current};
}

// Reminders have no conversation context. Check their destination explicitly
// and preserve ordinary dates, amounts and links in the approved text.
export function reminderText(db,due,ownerAliases) {
  const p=readPolicy(property(db,'policy'));
  const room=scope(due.room);
  if(!room||!p.owner||!permitted(p,room.key,due.person))return '';
  if(room.kind==='private'&&room.id===p.owner)return due.text;
  return addresses(db,p,false,ownerAliases).hide(due.text);
}

export function viewOf(db,event,options={}) {
  const p=readPolicy(options.policy??property(db,'policy'));
  if(options.policy&&p.owner!==readPolicy(property(db,'policy')).owner)return null;
  const room=scope(event?.room);
  const sender=id(event?.sender);
  const periods=exclusions(db);
  const now=options.now??Date.now();
  if(!room||!sender||event.mine||event.hidden||!['message','poke'].includes(event.kind??'message')||
    !Number.isSafeInteger(event.at)||event.at<0||!Number.isSafeInteger(now)||masked(event.at,periods)||
    !permitted(p,room.key,sender))return null;
  const bySeq=db.prepare('SELECT * FROM entries WHERE room=? AND seq=?');
  const retracted=db.prepare('SELECT 1 FROM retractions WHERE room=? AND upstream=?');
  const upstream=event.upstream==null?'':String(event.upstream);
  if(upstream&&retracted.get(room.key,upstream))return null;
  const current=upstream?db.prepare('SELECT * FROM entries WHERE room=? AND upstream=? AND mine=0').get(room.key,upstream)
    :db.prepare('SELECT * FROM entries WHERE room=? AND sender=? AND happened=? AND mine=0 ORDER BY seq DESC LIMIT 1')
      .get(room.key,sender,event.at);
  const privateOwner=room.kind==='private'&&p.owner===sender;
  const address=addresses(db,p,privateOwner,options.ownerAliases);
  const blocked=new Set([...p.blocked,...p.privateDeny]);
  const visible=row=>Boolean(row&&!row.hidden&&['message','poke'].includes(row.kind)&&row.happened<=event.at&&
    !(row.upstream&&retracted.get(room.key,row.upstream))&&
    !masked(row.happened,periods)&&(row.mine||(!blocked.has(row.sender)&&
    (room.kind!=='private'||sender===row.sender))));
  if(current&&(!visible(current)||current.sender!==sender||current.happened!==event.at||
    (event.seq!=null&&event.seq!==current.seq)||current.kind!==(event.kind??'message')))return null;
  const refs=new Set(),notes=new Map();
  function keep(row) {if(row)refs.add(row.seq);return row;}
  keep(current);
  // 模型在等待期间，源消息或引用可能已经撤回。只复查实际使用的本房间来源。
  function currentEnough() {
    if(!address.current()||masked(event.at,exclusions(db)))return false;
    const visibleCount=db.prepare("SELECT count(*) AS n FROM entries e WHERE room=? AND hidden=0 AND kind IN ('message','poke') "+
      "AND seq IN (SELECT value FROM json_each(?)) AND NOT EXISTS(SELECT 1 FROM retractions t WHERE t.room=e.room AND t.upstream=e.upstream) "+
      "AND NOT EXISTS(SELECT 1 FROM exclusions x WHERE e.happened>x.after_ms AND e.happened<=x.through_ms)")
      .get(room.key,JSON.stringify([...refs])).n;
    if(visibleCount!==refs.size)return false;
    if(!notes.size)return true;
    const count=db.prepare("SELECT count(*) AS n FROM notes n JOIN json_each(?) t ON t.key=n.note AND t.value=n.updated "+
      "WHERE room=? AND state='active' AND NOT EXISTS(SELECT 1 FROM exclusions x WHERE "+
      "(n.created>x.after_ms AND n.created<=x.through_ms) OR (n.updated>x.after_ms AND n.updated<=x.through_ms))")
      .get(JSON.stringify(Object.fromEntries(notes)),room.key).n;
    return count===notes.size;
  }

  const source=seq=>{
    if(!Number.isSafeInteger(seq))return null;
    const row=bySeq.get(room.key,seq);
    return visible(row)&&!row.mine&&row.sender===sender?keep(row):null;
  };
  const joined=new Set();
  const pieces=[];
  if(event.joined!=null){
    if(!current||!Array.isArray(event.joined)||event.joined.length>4)return null;
    for(const seq of event.joined){
      const row=source(seq);
      if(!row||row.kind!=='message'||row.seq>=current.seq||row.legacy||joined.has(seq)||row.reply_to)return null;
      joined.add(seq);pieces.push(row.body);
    }
  }
  function clean(value,max=360) {
    const clean=address.hide(scrub(value,Math.max(max+256,500)));
    // Cutting a longer handle may turn its prefix into a complete private
    // address. Inspect the exact string that leaves this boundary.
    return compact(address.hide(compact(clean,max)),max);
  }
  return {p,room:room.key,direct:room.kind==='private',sender,privateOwner,now,at:event.at,periods,
    current,visible,source,clean,keep,notes,currentEnough,joined,media:list(event.media),
    body:clean(joined.size?[...pieces,current.body].join('\n'):current?.legacy?authored(current):event.body,1800)};
}

// 意图仅取本人在这一条新说的内容。引用、转述、代码和链接均不当作指令。
export function unquoted(value) {
  return scrub(value,1800)
    .replace(/^[ \t]*>.*$/gm,'')
    .replace(/\x60{3}[\s\S]*?\x60{3}|\x60[^\x60]*\x60|“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"|‘[^’]*’/gu,' ')
    .trim();
}
export function utterance(value) {
  return unquoted(value).split(/[\n,。！!？?;]/u)
    .filter(s=>!/(?:群友|朋友|别人|他们|她们|同学|有人|对方|他|她|大家|上面|上一句|引用|转发|原话).{0,8}(?:想听|想让|让我|叫我|说|问|喜欢|示范|发过)|^(?:引用|转发|原文)\s*[:：]/u.test(s))
    .join('，').replace(/\s+/gu,'').trim();
}

export function signature(text) {
  return scrub(text).toLowerCase().replace(/[^\p{Letter}\p{Number}]+/gu,'');
}

export function words(text) {
  const terms=new Set();
  for(const part of scrub(text,600).toLowerCase().match(/[a-z0-9][a-z0-9_-]*|\p{Script=Han}+/gu)??[]) {
    if(/^[a-z0-9]/.test(part)) {if(part.length>1)terms.add(part);continue;}
    for(let i=0;i+1<part.length;i++)terms.add(part.slice(i,i+2));
  }
  return terms;
}

export function overlap(left,right) {
  let shared=0;
  for(const token of left) if(right.has(token))shared++;
  return shared;
}
