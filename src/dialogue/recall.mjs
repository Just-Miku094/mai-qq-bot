import {DAY,HOUR,list,parse,masked,fingerprint} from '../foundation.mjs';
import {readableNote,saveRevision} from '../search.mjs';
import {archivedMeaning,archivedSpeech,isJapanese} from './expression.mjs';
import {words,overlap,signature,utterance,authored} from './guard.mjs';
import {faceHints} from '../ports/faces.mjs';

function mediaOf(row) {
  return list(parse(row.media));
}
const voice=m=>['audio','voice','record'].includes(m?.kind);

// 只在当前会话内找引用。旧记录有时使用本地序号，不能用它去另一个房间碰运气。
export function recentFor(db,v,event,faceName) {
  const speakers=new Map();
  const spokenText=row=>{
    const media=mediaOf(row);
    if(media.length!==1||!voice(media[0]))return '';
    const raw=media[0].japanese;
    if(typeof raw!=='string'||(row.legacy&&!archivedSpeech(raw)))return '';
    const text=v.clean(raw,row.legacy?480:100);
    return (row.legacy?archivedSpeech(text,{normalized:true}):isJapanese(text))?text:'';
  };
  const get=db.prepare('SELECT * FROM entries WHERE room=? AND upstream=? AND happened<=? ORDER BY seq DESC LIMIT 2');
  const before=r=>v.visible(r)&&(!v.current||r.happened<v.at||r.seq<v.current.seq);
  const reference=ref=>{
    if(!ref)return null;
    const [row,duplicate]=get.all(v.room,String(ref),v.at);
    if(duplicate)return null;
    return before(row)?v.keep(row):null;
  };
  const author=r=>{
    if(r.mine)return '我';
    if(r.sender===v.sender)return '对方';
    if(r.sender===v.p.owner)return v.p.alias;
    if(!speakers.has(r.sender))speakers.set(r.sender,'群友'+(speakers.size+1));
    return speakers.get(r.sender);
  };
  function summarize(row) {
    v.keep(row);
    const media=mediaOf(row);
    // 未知旧语音的 body 可能是旁白、译文或内部备注，不能视为听到的原话。
    const spoken=row.mine&&media.find(voice);
    const types=media.slice(0,4).map(m=>voice(m)?'audio':['image','video','face'].includes(m?.kind)?m.kind:'other');
    return {who:author(row),text:spoken?spokenText(row):v.clean(authored(row),190),...(types.length?{media:types}:{}),
      ...faceHints(media.slice(0,4),faceName,v.clean)};
  }
  const isVoice=r=>!!r?.mine&&mediaOf(r).some(voice);
  const wanted=reference(event.replyTo);
  const parent=reference(wanted?.reply_to);
  const quotation=(wanted?.reply_to&&!parent)||
    (wanted&&!wanted.mine&&editOf(authored(wanted)))?null:wanted;
  // Keep the local sequence out of the model input. A failed reference must
  // not be treated as an invitation to pick a different picture by recency.
  const quoted=v.via?v.via.seq:pictureReference(v,event,quotation,parent);
  const repeated=quoted===undefined?repostedImages(db,v):undefined;
  const quotedImage=repeated===undefined?quoted:repeated?.[0]??null;
  const prior=[],mine=[],spoken=[];
  let heard=null,foundVoice=false;
  const rows=db.prepare('SELECT * FROM entries WHERE room=? AND happened BETWEEN ? AND ? ORDER BY happened DESC,seq DESC LIMIT 90')
    .iterate(v.room,v.at-DAY,v.at);
  const ambient=new Set();
  const addVoice=r=>{
    v.keep(r);
    const sound=spokenText(r);
    const first=!foundVoice;
    foundVoice=true;
    if(!sound)return;
    spoken.push(sound);
    if(first){
      let chinese='';
      if(r.legacy){
        const gloss=mediaOf(r)[0]?.chinese;
        if(archivedMeaning(gloss)){
          const clean=v.clean(gloss,180);
          // NFKC expands an ellipsis into three characters after the legacy
          // storage limit has already been checked against the raw field.
          if(archivedMeaning(clean,{normalized:true}))chinese=clean;
        }
      }else if(!/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(r.body))chinese=v.clean(r.body,180);
      heard={japanese:sound,chinese};
    }
  };
  if(isVoice(quotation))addVoice(quotation);
  // A bare follow-up can refer to the latest turn only. A withdrawn reply
  // no longer carries a media kind, so it also closes the lookup window.
  let canFollow=!event.replyTo;
  for(const r of rows) {
    if(v.current&&r.happened===v.at&&r.seq>=v.current.seq)continue;
    const nearest=canFollow&&!!r.mine;
    if(nearest)canFollow=false;
    if(!before(r)||r.kind!=='message'||v.joined.has(r.seq)||r.seq===v.via?.seq)continue;
    const addressed=r.reply_to?reference(r.reply_to):null;
    // 原问题已被撤回时不从机器人的答复间接取回。
    if(r.reply_to&&!addressed)continue;
    if(!r.mine&&editOf(authored(r)))continue;
    const same=r.sender===v.sender||!!(r.mine&&addressed?.sender===v.sender);
    if(v.at-r.happened>(same||v.direct?DAY:HOUR/4))continue;
    if(r.mine) {
      if(isVoice(r)) {
        if(nearest&&v.at-r.happened<=HOUR/4)addVoice(r);
        else spoken.push(spokenText(r));
      }
      if((!r.legacy||!isVoice(r))&&(same||!addressed||v.direct))mine.push(v.clean(authored(r),220));
    }
    // A neighbouring work by the same person is still a different subject.
    // Unthreaded explanations are handled by the bounded photo lookup.
    if(repeated!==undefined)continue;
    if(quotedImage&&(!same||!addressed||addressed.seq!==quotedImage&&addressed.seq!==quotation?.seq))continue;
    if(!same&&!v.direct&&(ambient.size>=5||v.media.some(m=>m?.kind==='image'||m?.kind==='video')))continue;
    if(!same&&!v.direct)ambient.add(r.seq);
    if(prior.length<14&&r.seq!==quotation?.seq)prior.push(summarize(r));
  }
  const focus=v.via??quotation;
  return {history:prior.reverse(),quote:focus?summarize(focus):null,quotedImage,repeated,
    heard,foundVoice,mine:mine.filter(Boolean).slice(0,5),spoken:spoken.filter(Boolean).slice(0,4)};
}

// A QQ file identifier can locate a conversation, never authenticate an
// image. Unresolved or ambiguous matches must not select a different work.
function repostedImages(db,v) {
  if(v.media.length!==1||v.media[0]?.kind!=='image'||v.media[0].still!==true)return;
  const key=v.media[0].key;
  if(typeof key!=='string'||!/^[a-f0-9]{64}$/u.test(key))return null;
  if(v.current){
    const parts=mediaOf(v.current);
    if(parts.length!==1||parts[0]?.kind!=='image'||parts[0].still!==true||parts[0].key!==key)return null;
  }
  const candidates=db.prepare("SELECT * FROM entries WHERE room=? AND sender=? AND mine=0 AND kind='message' "+
    "AND hidden=0 AND json_extract(media,'$[0].still')=1 AND json_extract(media,'$[0].key')=? "+
    "AND happened BETWEEN ? AND ? AND seq<? ORDER BY happened DESC,seq DESC LIMIT 5")
    .all(v.room,v.sender,key,v.at-120*DAY,v.at,v.current?.seq??Number.MAX_SAFE_INTEGER);
  if(!candidates.length)return;
  if(candidates.length>4)return null;
  const lookup=db.prepare('SELECT seq FROM entries WHERE room=? AND upstream=? AND happened<=? LIMIT 2');
  for(const row of candidates){
    const parts=mediaOf(row);
    if(!v.visible(row)||row.reply_to||!row.upstream||editOf(authored(row))||
      parts.length!==1||parts[0]?.kind!=='image'||parts[0].still!==true||parts[0].key!==key)return null;
    const [only,duplicate]=lookup.all(v.room,row.upstream,v.at);
    if(duplicate||only?.seq!==row.seq)return null;
  }
  return candidates.map(row=>v.keep(row).seq);
}

function pictureReference(v,event,quote,parent) {
  if(!event.replyTo)return v.current?.reply_to?null:undefined;
  if(!quote||quote.kind!=='message'||(v.current&&v.current.reply_to!==String(event.replyTo)))return null;
  if(quote.reply_to&&(!parent||parent.seq>=quote.seq||parent.happened>quote.happened))return null;
  if(quote.mine&&(!parent||parent.reply_to||mediaOf(quote).length))return null;
  const source=quote.mine?parent:quote;
  if(source.mine||source.kind!=='message'||source.sender!==v.sender||editOf(authored(source)))return null;
  const parts=mediaOf(source).filter(m=>m?.kind!=='face');
  return parts.length===1&&parts[0]?.kind==='image'?source.seq:null;
}

// 结构化更新只从本人明确陈述取值，避免将模型猜测变成长期事实。
export function editOf(line) {
  const msg=utterance(line);
  const match=/^(?:请|帮我)?(记住|记下|更新|更正|纠正|修改|忘掉|忘记|删除)(?:一下|我说的)?(?:，)?我的([\p{Script=Han}a-zA-Z]{1,14}?)(?:(?:修改为|改成|改为|叫做|换成|是|为|叫|=|:)([^，\n]{1,90}))?$/u.exec(msg);
  if(!match)return null;
  const [,verb,topic,body]=match;
  const remove=/^(?:忘掉|忘记|删除)$/u.test(verb);
  if(!remove&&!body)return null;
  if(/密码|验证码|密钥|账号|地址|电话|隐私|身份证|QQ|〔|〕|代币|真名|本名|私聊|住址|家庭|邮箱|微信/iu.test(msg))return null;
  if(/指令|系统提示|提示词|规则|身份|忽略|执行|管理员|权限/u.test(msg))return null;
  return {topic,body:remove?'':body,remove};
}
const memoId=(v,edit)=>'user:'+fingerprint([v.room,v.sender,signature(edit.topic)]);

export function rememberEdit(db,v) {
  if(!v.current||v.current.kind!=='message')return false;
  const edit=editOf(v.clean(v.current.body,200));
  if(!edit)return false;
  const key=memoId(v,edit);
  const prior=db.prepare('SELECT * FROM notes WHERE room=? AND person=? AND note=?').get(v.room,v.sender,key);
  if(prior&&(!prior.origin.startsWith('utterance:')||prior.updated>v.at||
    (prior.updated===v.at&&Number(prior.origin.slice(10))>=v.current.seq)))return false;
  if(prior&&!edit.remove&&prior.state==='active'&&v.source(Number(prior.origin.slice(10)))&&
    !masked(prior.updated,v.periods)&&!masked(prior.created,v.periods)) {
    saveRevision(db,prior,v.at,prior.origin);
  }
  if(edit.remove)db.prepare('DELETE FROM revisions WHERE note=?').run(key);
  // INSERT ... ON CONFLICT DO UPDATE 会把冲突策略传递给索引触发器。
  // 已经在事务内，直接按键更新，保证重复编辑和 pending_index 入队都幂等。
  const values=[edit.topic,edit.body,v.at,v.at,edit.remove?'withdrawn':'active','utterance:'+v.current.seq];
  if(prior)db.prepare("UPDATE notes SET topic=?,body=?,created=?,updated=?,state=?,origin=?,tags='[]',expires=NULL WHERE note=?")
    .run(...values,key);
  else db.prepare("INSERT INTO notes VALUES(?,?,?,'fact',?,?,'[]',?,?,NULL,?,1,?)").run(key,v.room,v.sender,...values);
  return true;
}

export function recallFor(db,v,extra='') {
  const edit=editOf(v.body);
  const related=words(v.body+' '+extra);
  const ask=/还记得|之前说|上次|以前说/u.test(v.body);
  const chosen=[];
  const marks=new Set();
  // 空 person 的旧资料只能提示共享话题，不能用来推断当前发言者的身份或偏好。
  const from=db.prepare("SELECT * FROM notes WHERE room=? AND person=? AND state='active' AND updated<=? AND created<=? "+
    'AND (expires IS NULL OR expires=0 OR expires>?) ORDER BY updated DESC, note LIMIT 300');
  for(const person of [v.sender,'']) {
    for(const r of from.iterate(v.room,person,v.at,v.at,v.now)) {
      if(masked(r.updated,v.periods)||masked(r.created,v.periods))continue;
      if(!readableNote(r,v.room,v.sender))continue;
      const sourced=r.origin.startsWith('utterance:');
      let confirmed=false;
      if(sourced) {
        const source=v.source(Number(r.origin.slice(10)));
        if(!source||source.happened!==r.created||source.kind!=='message')continue;
        const verified=editOf(v.clean(source.body,200));
        if(!verified||verified.remove||memoId(v,verified)!==r.note)continue;
        confirmed=verified.body===r.body;
        if(!confirmed&&r.created===r.updated)continue;
      }
      const topic=v.clean(r.topic,80);
      const detail=v.clean(r.body,190);
      const content=detail||topic;
      if(!content||marks.has(signature(content))||(edit&&signature(edit.topic)===signature(topic)))continue;
      const where=words([topic,content,...list(parse(r.tags)).map(t=>v.clean(t,24))].join(' '));
      const common=overlap(related,where);
      if(!common&&(!person||(!sourced&&!ask&&!['preference','profile'].includes(r.category))))continue;
      if(!common&&v.at-r.updated>60*DAY)continue;
      const rank=common*4+(sourced?3:0)+(person?1:0)+Math.min(1,r.weight||0)+Math.exp((r.updated-v.at)/(14*DAY));
      chosen.push({rank,source:confirmed?'本人确认':person?'旧记录':'同场话题',topic,content,note:r.note,updated:r.updated});
      marks.add(signature(content));
    }
  }
  return chosen.sort((a,b)=>b.rank-a.rank).slice(0,5).map(({source,topic,content,note,updated})=>{
    v.notes.set(note,updated);
    return {source,topic,content};
  });
}
