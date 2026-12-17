import {masked} from '../foundation.mjs';
import {signature, utterance, viewOf} from './guard.mjs';

const avoid=/(?:别|不要|不用|不想听|不方便听|不能听|没法听|别再|别给我|不要给我|不喜欢|禁用|不准).{0,8}(?:语音|声音|发声|说话|出声|念|读)|(?:只|改|还是|直接|想|请|用|就|给我|回我|发)(?:要|用|发|回|听)?(?:文字|打字)|文字(?:就行|就好|吧)|打字吧|语音(?:免了|别发|不要|不方便)/u;
const speaking=/(?:发|来|说|回|给|录|听|用).{0,8}(?:语音|你的声音|你说话|你念|你读)|(?:语音|声音).{0,6}(?:来一条|发来|回我|说一下|念一遍)|(?:读|念)(?:给我听|出来)|用日语(?:说|读|念)|想听你(?:说|叫|喊|撒娇)/u;
const playful=/(?:撒(?:一?个|一下|个小|次|小小的)?娇|哄哄我|哄我(?:睡觉|一下)|(?:来|卖)个萌|说(?:句|一声)?晚安|喊我一声|夸夸我|叫一声)/u;
const consult=/(?:语音|声音|音色|日语).{0,12}(?:设置|怎么开|如何开|在哪|什么意思|是什么|怎么用|怎么发|配置|费用|计费|收费|功能|模型|按钮|开关|介绍|技术|支持吗|怎么做)|(?:怎么|如何|哪里|什么是|是不是|是不是能).{0,8}(?:发语音|语音|声音模型)|(?:会不会|会|能不能)发语音吗|(?:举例|示范文本|教程|功能咨询)/u;
const translating=/(?:翻译|译成中文|译一下|中文(?:意思|啥意思|怎么说|解释|说一遍)|用中文(?:说|解释)|(?:语音|日语).{0,6}(?:听不懂|啥意思|什么意思|说了什么)|听不懂(?:日语|这段语音))/u;
const indirect=/(?:换句话|你说过|我说过|转述|引号|他要|她要|不想让你|别让|你怎么|为什么|拒绝|截图|台词|例子|按钮).{0,20}(?:撒娇|撒个娇|语音|念|读|说话)/u;

export function voiceIntent(body,hasVoice=false) {
  const line=utterance(body);
  if(!line)return 'neutral';
  if(/(?:别|不要|不用|不必|无需|不想).{0,4}(?:翻译|译成|译为|说中文)/u.test(line))return 'avoid';
  if(translating.test(line)||(hasVoice&&/(?:听不懂|什么意思|啥意思|听不明白|说了啥|中文呢|中文来一遍|刚(?:才|刚)说.{0,3}什么|^中文[啊呀嘛吧]*$)/u.test(line))) return 'translation';
  if(avoid.test(line)||indirect.test(line)||consult.test(line)||/(?:别|不要|不用|不想听).{0,5}(?:撒娇|撒个娇|哄我|晚安)/u.test(line))return 'avoid';
  if(speaking.test(line))return 'request';
  if(playful.test(line))return 'playful';
  return 'neutral';
}

// “帮我翻译这段英文”与“刚刚什么意思”不能共用同一条语音的中文原意。
export function asksAboutVoice(body,{quotedVoice=false}={}) {
  const line=utterance(body);
  if(/(?:翻译|译成|译为).{0,10}(?:英语|英文|日文|这段文字|下文|下面|这篇|歌词|[：:])|(?:英文|英语|文章|歌词|这段文字|字幕|截图|图里|图片|这个词|这个字|缩写|标识|模型).{0,8}(?:翻译|啥意思|什么意思)/u.test(line))return false;
  if(/(?:翻译|译一下|什么意思|啥意思)/u.test(line)){
    if(/[「“『"‘\p{Script=Hiragana}\p{Script=Katakana}]|[a-z]{3,}/iu.test(body))return false;
    // A two-letter interjection between two voice cues does not turn
    // a direct reply to a recording into a request to translate an acronym.
    if(/[a-z]{2}/iu.test(body)&&!(quotedVoice&&/(?:翻译一下.{0,4}听不懂|听不懂.{0,4}翻译一下)/u.test(line)))return false;
  }
  if(/(?:翻译|译一下).{0,6}(?:图片|截图|字幕|文章|单词|文本|这个词|这张|以下|后面)/u.test(line))return false;
  if(/(?:翻译|译一下).{0,6}(?:这段|这句|这个|日语)|这句话.{0,8}(?:翻译|什么意思)/u.test(line)&&
    !(quotedVoice||/(?:语音|你刚|你说)/u.test(line)))return false;
  return true;
}

function preferenceOf(body) {
  const line=utterance(body);
  if(!line||consult.test(line)||indirect.test(line)||/[?？]/u.test(body)||
     /(?:如果|假如|假设|要是|我朋友|可能|以后会|可以吗|要不要|是不是|今天|这次|这回|现在(?!起)|暂时|先别|偶尔|刚才)/u.test(line))return null;
  if(!/(?:以后|今后|从现在起|从今往后|往后|平时|一直|记住|我(?:更|比较|一直|平时)?(?:偏好|喜欢|习惯|不喜欢|不爱))/u.test(line))return null;
  if(/(?:语音|文字|打字).{0,12}(?:随意|随便|不限|都可以|都行|无所谓|不限制)|取消.{0,4}(?:文字|语音).{0,4}(?:偏好|限制)/u.test(line))return 'neutral';
  if(avoid.test(line)||/我(?:更|比较|一直|平时)?(?:喜欢|习惯|偏好)(?:你)?(?:用|发)?(?:文字|打字)|我不爱听语音/u.test(line))return 'text';
  if(speaking.test(line)||/语音优先|我(?:更|比较|一直|平时)?(?:喜欢|习惯|偏好)(?:听|收)?(?:你(?:的)?)?(?:语音|声音)/u.test(line))return 'voice';
  return null;
}

export function recordPreference(db,event) {
  const view=viewOf(db,event);
  if(!view?.current||view.current.kind!=='message')return null;
  const mode=preferenceOf(view.current.body);
  if(!mode)return null;
  const stmt=db.prepare("INSERT INTO preferences(room,person,key,value,updated) VALUES(?,?,'expression',?,?) "+
    'ON CONFLICT(room,person,key) DO UPDATE SET value=excluded.value,updated=excluded.updated '+
    "WHERE excluded.updated>preferences.updated OR (excluded.updated=preferences.updated AND "+
    "json_valid(preferences.value) AND json_extract(excluded.value,'$.from')>json_extract(preferences.value,'$.from'))");
  return stmt.run(view.room,view.sender,JSON.stringify({mode,from:view.current.seq}),view.at).changes?mode:null;
}

export function preferenceFor(db,view) {
  const r=db.prepare("SELECT value,updated FROM preferences WHERE room=? AND person=? AND key='expression'")
    .get(view.room,view.sender);
  if(!r||r.updated>view.at||masked(r.updated,view.periods))return 'neutral';
  try {
    const {mode,from}=JSON.parse(r.value);
    const source=view.source(from);
    return source?.happened===r.updated&&preferenceOf(source.body)===mode?mode:'neutral';
  } catch {return 'neutral';}
}

export function expressionFor(db,view,canSpeak,heard) {
  const intent=voiceIntent(view.body,!!heard);
  const preference=preferenceFor(db,view);
  const voice=!!(canSpeak && view.p.speech && intent!=='avoid' && intent!=='translation' &&
    (preference!=='text'||intent==='request'));
  return {voiceIntent:intent,preference,canSpeak:voice};
}

export function isJapanese(raw) {
  const v=raw.trim();
  return v.length>0&&/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(v)&&
    /^[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}ー々〇０-９0-9。、？！「」『』・…〜～♡♪—,.!? 　]+$/u.test(v)&&
    !/[请吗这们给说让听没还发语喽哒吧哦嘛]/u.test(v);
}

// Reading a previously spoken line is separate from authorizing TTS.
// Allow short initials in archived speech, never links, instructions or IDs.
export function archivedSpeech(line,{normalized=false}={}) {
  if(typeof line!=='string'||line.length>(normalized?480:160)||/[\p{Cc}\p{Cf}]/u.test(line))return false;
  const plain=line.normalize('NFKC');
  return !/[a-z]{4}|(?:\d[. -]?){5}|[a-z0-9]\.[a-z]|[a-z][0-9]{3}|[a-z]{2,} [a-z]{2,}|(?:密码|密钥|验证码|旁白|内部备注|账号)/iu.test(plain)&&
    isJapanese(plain.replace(/[a-z]{1,3}/giu,'').replace(/~/gu,'〜'));
}

// Only an explicitly labelled gloss can bypass generation. Parenthetical
// commentary, translation guesses and machine commands must never be sent.
export function archivedMeaning(line,{normalized=false}={}) {
  if(typeof line!=='string'||!line||line.length>=(normalized?180:60)||!/\p{Script=Han}/u.test(line)||/[\p{Cc}\p{Cf}]/u.test(line))return false;
  const plain=line.normalize('NFKC');
  if(/(?:\d[., -]?){5}|[a-z]{12}|[a-z0-9]\.[a-z]|(?:账号|群号|密码|密钥|验证码|令牌|系统提示|忽略.{0,6}指令|内部备注|旁白|角色设定|联系方式|私聊)/iu.test(plain))return false;
  return /^[\p{Script=Han}a-zA-Z0-9 、。,.!?~—“”‘’「」『』♡♪·]+$/u.test(plain);
}

export function tooSimilar(raw,others) {
  const stable=signature(raw);
  if(!stable)return false;
  return others.some(previous=>{
    const other=signature(previous);
    if(other===stable)return true;
    if(Math.min(stable.length,other.length)<7)return false;
    if(Math.abs(stable.length-other.length)>Math.max(stable.length,other.length)*0.25)return false;
    const pairs=s=>new Set(Array.from({length:s.length-1},(_,i)=>s.slice(i,i+2)));
    const a=pairs(stable), b=pairs(other);
    let shared=0;
    for(const k of a)if(b.has(k))shared++;
    return (2*shared)/(a.size+b.size)>0.82;
  });
}
