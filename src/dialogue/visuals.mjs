import {DAY,HOUR,fingerprint,list,parse} from '../foundation.mjs';
import {words,overlap,signature,utterance,authored} from './guard.mjs';

const badge=/(?:标志|标识|标记|标牌|字母|缩写|水贴|贴花|商标|铭牌|徽章|字样|涂装|编号|logo)/iu;
const work=/(?:模型|手办|零件|作品|涂装|摆件|成品|机体|拼装|上色|图里|照片|图片|这张|刚才那张|改了|新版|细节|上次|还记得|之前那个|车身)/u;
const labelPattern=/(?<![a-z0-9])(?:[a-z][a-z0-9_-]{1,11}|[0-9]{1,4}[a-z][a-z0-9_-]{0,8})(?![a-z0-9])/giu;
const corrections=/(?:不是|改成|看错|认错|写错|说错|标错|搞错|应该是|其实是|更正|换成)/u;
const denies=/(?:不是|认错|看错|标错|写错|说错|搞错)/u;
const followup=/(?:同一个|还是那个|另一面|换了角度|这次|再看看|这张|这里|这边|如何|怎样|这个呢|怎么样|看一眼)/u;
const sensitive=/(?:密码|证件|私聊|手机号|家庭住址|身份证|系统提示|访问令牌|〔编号〕|〔已隐藏〕|〔链接〕)/u;
const pics=parts=>list(parts).filter(p=>p?.kind==='image');
const photoKey=pic=>typeof pic?.key==='string'&&pic.key?fingerprint(pic.key):null;
const tags=(msg)=>[...new Set((msg.match(labelPattern)??[]).map(s=>s.toUpperCase())
  .filter(s=>!['LOGO','QQ','HTTP','HTTPS','PNG','JPG','IMG','GIF','PDF','MP4','AI'].includes(s)))];

export function observationOf(candidate,v,attached) {
  if(!attached||pics(v.media).length!==1||!candidate||typeof candidate!=='object')return null;
  const topic=v.clean(candidate.topic,54);
  const detail=v.clean(candidate.detail,112);
  const labels=[...new Set(list(candidate.labels).map(label=>v.clean(label,22))
    .filter(label=>label&&!/[〔〕]/u.test(label)))].slice(0,4);
  if((!topic&&!labels.length&&!detail)||sensitive.test([topic,detail,...labels].join(' ')))return null;
  return {topic,labels,detail};
}

// A terse answer may omit a separate observation. Keep one explicit reading
// only when the user asked about the lettering in this single attached image.
// Never promote a suggested answer, guess, question, correction or explanation.
export function readingOf(text,v,attached,observation){
  if(!attached||!text||observation?.labels.length||v.media.length!==1||!v.media[0].still||
    !badge.test(v.body)||!/(?:看得清|看清|认得|认出|读出|写的|写着|什么|哪两|哪几|哪个)/u.test(v.body)||
    tags(v.body).length||sensitive.test(text)||/[?？]|好像|应该|大概|不确定|猜|似乎|可能|也许|不太|看错|认错|不是|缩写|代表|意思|或者|还是|难道|对吗|的话/u.test(text))return observation;
  const reading=text.replace(/(?:想|要)看不清都难/u,'');
  if(/不清|不出|没看|没认|看不|不敢|没法|模糊|不认识|不知道|不懂|没见|不确定|上次|之前|以前|听你|你说/u.test(reading))return observation;
  const labels=tags(text);
  if(labels.length!==1||!/^[A-Z]{2,4}$/.test(labels[0])||!text.includes(labels[0])||
    /^(?:OK|YES|NO|LOL|WOW|DIY|PS|UI|ID|CPU|GPU|RGB|LED|DM|ACG)$/.test(labels[0]))return observation;
  return observationOf({...observation,labels},v,true);
}

export function rememberPicture(db,v,reply) {
  if(!v.current||!reply?.observation||v.current.kind!=='message')return false;
  const origin=v.via??v.current;
  const photos=pics(parse(origin.media));
  if(photos.length!==1)return false;
  const picture=photoKey(photos[0]);
  if(!picture||picture!==photoKey(pics(v.media)[0]))return false;
  const info=observationOf(reply.observation,v,true);
  if(!info)return false;
  const sent=db.prepare("SELECT seq FROM entries WHERE room=? AND reply_to=? AND mine=1 AND seq>? ORDER BY seq DESC LIMIT 1")
    .get(v.room,v.current.upstream,v.current.seq);
  // 优先引用实际送达的条目。语音的配套中文原意不再复制进图片资料。
  const remark=sent?{saidFrom:sent.seq}:{said:v.clean(reply.text,96)};
  const envelope={from:origin.seq,picture,labels:info.labels,...remark,...(v.via?{caption:v.current.seq}:{})};
  const key=fingerprint([v.room,v.sender,origin.seq,picture]);
  return !!db.prepare('INSERT OR IGNORE INTO visuals VALUES(?,?,?,?,?,?,?)').run(
    v.room,v.sender,key,info.topic,JSON.stringify(envelope),info.detail,origin.happened).changes;
}

// 只有图片作者的原话能确认标识。模型看出的字母一直标为旧图观察。
function explain(line,known) {
  const msg=utterance(line);
  if(!msg||sensitive.test(msg)||/[?？]/u.test(line)||/(?:可能|好像|是不是|看起来|有点像|像是|猜|大概|什么|不知道|吗|或者|听说|据说|别问|不确定|叫啥)/u.test(msg))return null;
  const alternatives=tags(msg);
  if(!alternatives.length)return null;
  const correction=corrections.test(msg);
  if(!badge.test(msg)&&!correction&&!/(?:代表|意思是|指的是|我做的|工作室|牌子|厂商|厂牌|牌照|商家|店名|写的是|是我|是个|就是|上面有|上面那个)/u.test(msg)&&
     !(alternatives.length===1&&known.has(alternatives[0])&&msg.includes('是')))return null;
  const fixed=msg.split(/(?:而是|才是|应该是|其实是|看错了|认错了|更正为|改成|换成|，是|是)/u).at(-1);
  if(correction&&alternatives.length===1&&denies.test(msg))return null;
  const chosen=correction?(tags(fixed).at(0)??(alternatives.length>1?alternatives.at(-1):null)):alternatives[0];
  if(!chosen)return null;
  return {label:chosen,detail:msg.slice(0,112),corrected:correction};
}

function rejectsLabel(line,anchor,linked){
  const msg=utterance(line);
  if(!denies.test(msg))return false;
  const marks=tags(msg);
  return marks.some(label=>label===anchor.confirmed?.label||anchor.labels.some(s=>s.toUpperCase()===label))||
    (linked&&(badge.test(msg)||marks.length>0||/^(?:你|我)?(?:认错|看错|说错|写错|搞错)了[啦嘛呀。！]*$/u.test(msg)));
}

// An old question proves only that the bot has asked it. Without an explicit
// explanation, a weak match stays out of the prompt, memory and observations.
function legacyTopics(db,v,recent,target,avoid){
  const replies=db.prepare("SELECT e.*,b.seq AS quoted FROM entries e JOIN entries b ON b.room=e.room AND b.upstream=e.reply_to "+
    "WHERE e.room=? AND e.sender=? AND e.mine=0 AND e.legacy=1 AND e.hidden=0 AND e.kind='message' "+
    "AND e.happened BETWEEN ? AND ? AND e.seq<? AND b.legacy=1 AND b.mine=1 AND b.hidden=0 AND b.reply_to IS NULL "+
    "AND b.seq<e.seq AND b.happened BETWEEN e.happened-600000 AND e.happened ORDER BY e.happened DESC,e.seq DESC LIMIT 100");
  const bot=db.prepare('SELECT * FROM entries WHERE room=? AND upstream=? AND happened<=? LIMIT 2');
  const before=db.prepare('SELECT * FROM entries WHERE room=? AND seq<? AND happened BETWEEN ? AND ? ORDER BY seq DESC LIMIT 8');
  // The nearby bot line can follow the source by at most two minutes,
  // and the author's clarification by a further ten minutes. Use that
  // interval when an exact message is known, even beyond the general window.
  const from=target?target.happened:v.at-30*DAY;
  const until=target?Math.min(v.at,target.happened+720000):v.at;
  const links=replies.all(v.room,v.sender,from,until,v.current?.seq??Number.MAX_SAFE_INTEGER);
  for(const r of links.reverse()){
    if(!v.visible(r)||list(parse(r.media)).some(m=>m?.kind!=='face'))continue;
    const [old,duplicate]=bot.all(v.room,r.reply_to,v.at);
    if(duplicate||!v.visible(old)||old.seq!==r.quoted||list(parse(old.media)).length)continue;
    const line=v.clean(authored(r),300);
    const prompt=v.clean(authored(old),240);
    if(!line||sensitive.test(line)||sensitive.test(prompt))continue;
    const previous=new Set(tags(prompt));
    const newLabels=tags(line);
    const unconfirmed=!badge.test(line);
    if(unconfirmed&&(!target||newLabels.length||previous.size!==1||!/^[A-Z][A-Z0-9]{1,7}$/u.test([...previous][0])||
        old.happened-target.happened>30000||!badge.test(prompt)&&!/(?:印着|写着|印花|贴纸|图案|厂牌)/u.test(prompt)||
        /[?？]|不是|认错|看错|不对|错了|没有|别再|别问|说错|写错|更正|不确定|搞错|别猜|不清楚|不知道/u.test(line)))continue;
    const shared=newLabels.filter(label=>previous.has(label)&&label.length<=8);
    // In "that's the logo for ...", the author supplies the meaning and the
    // quoted line supplies the letters. Keep those two facts distinct.
    const indirect=!newLabels.length&&previous.size===1&&[...previous][0].length<=8&&
      /^(?:那|这|它|就|嗯|对).{0,4}是.{1,24}(?:标志|标识|标记|图案|logo|厂牌|商标)/iu.test(line)&&
      !/[?？]|可能|不是|好像|应该|吗|别|认错|猜|不确定|听说|据说|或者|[「『“"〔]/u.test(line);
    if(indirect)shared.push([...previous][0]);
    if(!unconfirmed&&shared.length!==1)continue;
    const candidates=before.all(v.room,old.seq,old.happened-120000,old.happened);
    const originals=candidates.filter(x=>!x.mine&&pics(parse(x.media)).length);
    if(originals.length!==1)continue;
    const source=originals[0],pictures=pics(parse(source.media));
    if((target&&source.seq!==target.seq)||source.sender!==v.sender||!v.visible(source)||pictures.length!==1||
       candidates.some(x=>x.seq>source.seq&&x.mine&&pics(parse(x.media)).length)||
       candidates.some(x=>x.seq>source.seq&&!v.visible(x)))continue;
    if(unconfirmed){
      if(!recent.get(source.seq)?.rejected&&!recent.get(source.seq)?.confirmed){
        avoid.add([...previous][0]);
        v.keep(old);v.keep(r);
      }
      continue;
    }
    const claim=indirect?{label:shared[0],detail:line.slice(0,112),corrected:false,labelSource:'来自被引用的话'}:explain(line,previous);
    const matched=claim?.label===shared[0];
    if(!matched&&/(?:不是|认错|看错|别再|说错|写错|更正)/u.test(line))continue;
    const a=recent.get(source.seq)??{source,keys:pictures.map(photoKey).filter(Boolean),
      topic:'旧对话谈及的标识',detail:'',said:'',labels:[],legacyTopic:true};
    if(a.confirmed&&(!matched||a.confirmation?.seq>r.seq))continue;
    if(a.rejected)continue;
    if(matched)a.confirmed=claim;
    a.legacyTopic=true;
    a.labels=shared;
    a.confirmation=r;
    a.evidence=old;
    recent.set(source.seq,a);
  }
}

const anchorFor=(v,source)=>({source,keys:pics(parse(source.media)).map(photoKey).filter(Boolean),
  topic:v.clean(authored(source),54),detail:'',labels:[],said:''});

export function pictureContext(db,v,attached,quotedImage,avoid=new Set(),repeated) {
  if(!repeated)return pictureHistory(db,v,attached,quotedImage,avoid);
  // Check every retained occurrence separately. A second resend must not
  // eclipse the initial explanation, or merge conflicting conversations.
  const local=new Set(),claims=new Set(),remarks=[];
  const result={attached:!!attached,photos:1,earlier:[]};
  const explicit=explain(v.body,new Set());
  if(explicit?.corrected)return {...result,authorNow:explicit};
  for(const seq of repeated){
    const history=pictureHistory(db,v,attached,seq,local,true);
    if(history.rejected)return result;
    if(history.authorNow)result.authorNow=history.authorNow;
    for(const row of history.earlier){
      if(row.authorExplained)claims.add(signature(row.authorExplained.label+' '+row.authorExplained.detail));
      remarks.push(row);
    }
  }
  if(claims.size>1)return result;
  const picked=remarks.find(r=>r.authorExplained)??remarks[0];
  if(picked)result.earlier.push(picked);
  if(!picked&&local.size===1)avoid.add([...local][0]);
  return result;
}

function pictureHistory(db,v,attached,quotedImage,avoid,reposted=false) {
  const current=pics(v.media);
  const active=!!current.length||!!quotedImage||work.test(v.body)||badge.test(v.body)||!!tags(v.body).length;
  if(!active)return null;
  const result={attached:attached&&!!current.length,photos:current.length,earlier:[]};
  const target=quotedImage?v.source(quotedImage):null;
  if(quotedImage!==undefined&&(!target||target.happened<v.at-120*DAY))return result;
  const keys=new Set(current.map(photoKey).filter(Boolean));
  const recent=new Map();
  const known=new Set();
  // An explicit reference can outlive both bounded recency windows. Resolve
  // its observation directly by the same key used when it was stored.
  if(target)recent.set(target.seq,anchorFor(v,target));
  const bySeq=db.prepare('SELECT * FROM entries WHERE room=? AND seq=? AND mine=1');
  const attrs=target?db.prepare('SELECT * FROM visuals WHERE room=? AND person=? AND image=?')
    .iterate(v.room,v.sender,fingerprint([v.room,v.sender,target.seq,recent.get(target.seq).keys[0]])):
    db.prepare('SELECT * FROM visuals WHERE room=? AND person=? AND happened BETWEEN ? AND ? ORDER BY happened DESC LIMIT 40')
      .iterate(v.room,v.sender,v.at-120*DAY,v.at);
  for(const a of attrs){
    const envelope=parse(a.labels);
    if(target&&envelope?.from!==target.seq)continue;
    const source=v.source(envelope?.from);
    if(!source||source.happened!==a.happened||source.kind!=='message'||(v.current&&source.seq>=v.current.seq&&source.happened>=v.at))continue;
    const caption=envelope.caption!==undefined?v.source(envelope.caption):null;
    if(envelope.caption!==undefined&&(!caption||caption.seq<=source.seq||caption.kind!=='message'||caption.legacy||
        caption.happened-source.happened>30000||caption.happened<source.happened||
        caption.reply_to&&caption.reply_to!==source.upstream))continue;
    const original=pics(parse(source.media));
    if(original.length!==1||photoKey(original[0])!==envelope.picture)continue;
    const labels=list(envelope.labels).map(s=>v.clean(s,22)).filter(Boolean).slice(0,4);
    for(const s of labels)known.add(s.toUpperCase());
    let said=v.clean(envelope.said,96);
    if(Number.isSafeInteger(envelope.saidFrom)){
      const delivered=bySeq.get(v.room,envelope.saidFrom);
      if(v.visible(delivered)&&delivered.reply_to===(caption??source).upstream){
        v.keep(delivered);
        const speech=list(parse(delivered.media)).find(m=>['audio','voice','record'].includes(m?.kind));
        said=v.clean(speech?speech.japanese:delivered.body,96);
      }
    }
    recent.set(source.seq,{source,keys:[envelope.picture],topic:v.clean(a.topic,54),detail:v.clean(a.detail,112),labels,said});
  }
  // 老档案没有结构化观察时，也可以从同一人发图与紧随其后的解释中建立临时关联。
  const rows=db.prepare("SELECT * FROM entries WHERE room=? AND sender=? AND mine=0 "+
    'AND happened BETWEEN ? AND ? ORDER BY happened DESC,seq DESC LIMIT 180').all(v.room,v.sender,v.at-120*DAY,v.at)
    .filter(r=>!v.current||r.happened<v.at||r.seq<v.current.seq).reverse();
  // 热闹房间中作者可能已经新发数百条。为早先的单图定向回看紧随的几句话。
  const tail=db.prepare("SELECT * FROM entries WHERE room=? AND sender=? AND mine=0 AND happened BETWEEN ? AND ? "+
    "AND seq>? ORDER BY happened,seq LIMIT 8");
  const extras=new Map();
  for(const {source} of recent.values()){
    if(!rows.length||source.seq>=rows[0].seq||source.happened>rows[0].happened)continue;
    extras.set(source.seq,source);
    for(const r of tail.iterate(v.room,v.sender,source.happened,Math.min(source.happened+2*HOUR,rows[0].happened),source.seq)){
      if(r.seq>=rows[0].seq||pics(parse(r.media)).length)break;
      extras.set(r.seq,r);
    }
  }
  // Explicit corrections in the gap between an old photo and the 180 recent
  // messages take precedence over guesses made next to the photo. A gap
  // cannot confer the reference on an unrelated following message.
  let linked=[];
  if(target&&rows.length&&target.seq<rows[0].seq){
    linked=db.prepare("SELECT e.* FROM entries e WHERE e.room=? AND e.sender=? AND e.mine=0 "+
      "AND e.seq>? AND e.seq<? AND e.happened BETWEEN ? AND ? AND e.reply_to IS NOT NULL "+
      "AND (e.reply_to=? OR EXISTS(SELECT 1 FROM entries b WHERE b.room=e.room AND b.upstream=e.reply_to "+
      "AND b.mine=1 AND b.reply_to=?)) ORDER BY e.happened DESC,e.seq DESC LIMIT 8")
      .all(v.room,v.sender,target.seq,rows[0].seq,target.happened,v.at,target.upstream,target.upstream)
      .filter(r=>!extras.has(r.seq)&&!pics(parse(r.media)).length).reverse();
  }
  const referenced=db.prepare("SELECT * FROM entries WHERE room=? AND upstream=? AND happened<=? ORDER BY seq DESC LIMIT 2");
  function original(r) {
    const [source,duplicate]=referenced.all(v.room,r.reply_to,r.happened);
    return !duplicate&&v.visible(source)&&source.kind==='message'&&source.seq<r.seq?source:null;
  }
  let anchor;
  const older=[...extras.values()].sort((a,b)=>a.happened-b.happened||a.seq-b.seq);
  for(const r of [...older,null,...linked,null,...rows]) {
    // 不跨过已撤回或不可见的内容，避免把关于另一张图的话错接到更早的一张。
    if(!v.visible(r)||r.kind!=='message'){anchor=null;continue;}
    const images=pics(parse(r.media));
    if(images.length){
      anchor=images.length===1&&(!target||r.seq===target.seq)?(recent.get(r.seq)??anchorFor(v,r)):null;
      if(!anchor)continue;
      recent.set(r.seq,anchor);
    } else if(r.reply_to) {
      let source=original(r);
      if(source?.mine&&source.reply_to&&!list(parse(source.media)).length) {
        v.keep(source);
        source=original(source);
      }
      anchor=source&&!source.mine&&source.sender===v.sender?recent.get(source.seq):null;
    }
    if(!anchor||(!r.reply_to&&r.happened-anchor.source.happened>2*HOUR))continue;
    const clean=v.clean(authored(r),300);
    const explanation=explain(clean,known);
    if(explanation){anchor.confirmed=explanation;anchor.confirmation=r;}
    else if(rejectsLabel(clean,anchor,reposted&&(r.reply_to||r.seq===anchor.source.seq))){
      anchor.confirmed=null;anchor.rejected=true;
    }
  }
  legacyTopics(db,v,recent,target,avoid);
  const events=[];
  const query=words(v.body);
  const explicit=explain(v.body,known);
  if(reposted&&!explicit&&rejectsLabel(v.body,recent.get(target.seq),true)){
    result.rejected=true;
    return result;
  }
  const repeated=new Set();
  for(const a of recent.values()) {
    const same=a.keys.some(k=>keys.has(k));
    const related=overlap(query,words([a.topic,a.detail,a.confirmed?.detail,...a.labels].join(' ')));
    const elapsed=v.at-a.source.happened;
    if(!target&&!same&&!related&&!(badge.test(v.body)||work.test(v.body)||followup.test(v.body)||!v.body))continue;
    if(!target&&!same&&!related&&elapsed>(a.confirmed?30*DAY:2*DAY))continue;
    if(a.rejected&&!a.confirmed){
      if(reposted)result.rejected=true;
      continue;
    }
    if(!a.detail&&!a.confirmed&&!a.said&&!a.labels.length)continue;
    const confirmed=explicit?.corrected?null:a.confirmed;
    const match=a.legacyTopic?'曾在旧对话讨论，无法确认具体图片':reposted?'同一图片编号的旧对话':target?'引用的旧图':same?'相同图片键':related?'可能相关的旧图':'只在旧图出现过';
    const score=(same?1000:0)+3*related+(confirmed?6:0)+Math.exp(-elapsed/(7*DAY));
    const corrected=confirmed?.corrected||explicit?.corrected||a.rejected;
    const labels=corrected||a.legacyTopic?[]:a.labels;
    events.push({score,match,source:a.source,confirmation:a.confirmation,evidence:a.evidence,topic:a.topic,observed:labels,
      priorDetail:corrected?'':a.detail,priorRemark:corrected?'':a.said,
      ...(a.legacyTopic&&!corrected?{discussed:a.labels}:{}),
      ...(confirmed?{authorExplained:confirmed}:{})});
  }
  const earlier=result.earlier;
  for(const event of events.sort((a,b)=>b.score-a.score)) {
    const {score,source,confirmation,evidence,...row}=event;
    const key=signature(row.priorRemark||row.priorDetail||row.authorExplained?.detail||row.observed.join(' ')||row.discussed?.join(' '));
    if(!key||repeated.has(key))continue;
    v.keep(source);v.keep(confirmation);v.keep(evidence);
    repeated.add(key);
    earlier.push(row);
    if(earlier.length===3)break;
  }
  if(explicit)result.authorNow=explicit;
  return result;
}
