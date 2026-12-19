// No access to source conversations, QQ, live settings, sticker files or audio.
// Always build a fresh in-memory example and use the normal dialogue boundaries.
import { check,digest } from '../src/foundation.mjs';
import { open,setProperty } from '../src/storage.mjs';
import { policy } from '../src/policy.mjs';
import { contextFor,contextCurrent,sanitizeReply,rememberTurn } from '../src/dialogue/index.mjs';
import { chooseVoice } from '../src/limits.mjs';
import { addressMask,ownerNames } from '../src/dialogue/address.mjs';
import { scaleModel,sequence } from '../fixtures/scale-model.mjs';
import {normalizeEvent} from '../src/ports/onebot.mjs';
import {visualTurns} from '../src/visual-turn.mjs';

const example=Object.freeze({name:'小星',role:'喜欢和朋友聊手工，习惯说简短的中文。',rules:'语气自然，回应具体细节。'});
const cases=Object.freeze({
  smalltalk:['今天拼了一下午，终于把最后一块装上了。','neutral',false],
  nickname:['我回来啦，喊我一声嘛。','playful',false],
  invitation:['给我发条语音说晚安吧。','request',true],
  playful:['开玩笑的啦，撒个娇嘛。','playful',true],
  banter:['今天我总算忙完了，撒个娇哄哄我呗。','playful',true],
  quiet:['我在图书馆，别发语音，打字吧。','avoid',true],
  cooldown:['想听你说晚安。','request',false],
  translation:['日语听不懂，这句什么意思呀？','translation',true],
  detail:['这次我把模型的车灯改成暖黄色了，搭不搭？','neutral',false],
  paint:['模型驾驶舱我换成了哑光灰，你觉得这样好看吗？','neutral',false],
  badge:['我之前说过那个模型的标识是什么意思，还记得吗？','neutral',false],
  separation:['这个模型的标识是什么意思？','neutral',false],
  panel:['刚做的模型示意图，侧面那两个白色字母你看得清吗？','neutral',false],
  livery:['我给小车画了个新涂装，侧面的白色字母写的是什么呀？','neutral',false],
  album:['小视频一开始是什么颜色，后来变成了什么颜色呀？旁边那张小车照片上写的是哪两个字母？','neutral',false],
  caption:['你看看刚才那张图，车身侧面写着什么字母呀？','neutral',false]
});
export const scenes=Object.freeze(Object.keys(cases));
const gloss='明天也一起去散步吧。';
const forbidden=/\b(?:group|private):\d|\b(?:user_id|message_id|access_token|api_key|reference_id)\b/iu;
const requireScene=ok=>check(ok,'Invalid dialogue check');

function build(db,name,persona,ownerAliases){
  requireScene(Object.hasOwn(cases,name));
  const [body,intent,voice]=cases[name];
  const config=policy({name:persona.name,owner:'101',groupAllow:['11'],speech:true});
  setProperty(db,'policy',config);
  setProperty(db,'persona',{role:persona.role,rules:persona.rules});
  const room='group:11';
  db.prepare("INSERT INTO rooms VALUES(?,'group')").run(room);
  const insert=db.prepare("INSERT INTO entries VALUES(?,?,?,?,?,?,'message',?,?,?,0,0)");
  let seq=0;
  const add=(text,{sender='103',mine=false,replyTo=null,media=[]}={})=>{
    ++seq;
    const e={room,sender:mine?'102':sender,seq,at:Date.UTC(2026,1,12,10)+seq*1000,
      body:text,mine,kind:'message',media,key:'example-'+seq,upstream:String(seq),mention:!mine,direct:false,replyTo};
    insert.run(room,seq,e.upstream,e.at,e.sender,+mine,text,JSON.stringify(media),replyTo);
    return e;
  };
  let replyTo=null;
  if(name==='translation'){
    const question=add('用日语和我约明天去散步吧。');
    const voice=add(gloss,{mine:true,replyTo:question.upstream,media:[{kind:'audio',japanese:'明日も一緒に散歩に行こうね。'}]});
    replyTo=voice.upstream;
  }
  if(['detail','paint','badge','separation'].includes(name)){
    const old=add('这是我做的模型。',{media:[{kind:'image',key:digest('synthetic-model')}]});
    const text='左边的蓝边很特别。';
    add(text,{mine:true,replyTo:old.upstream});
    const memory=rememberTurn(db,old,{text,observation:{topic:'模型',labels:['VX'],detail:'旧图侧面有一条蓝边'}},{now:old.at,ownerAliases});
    requireScene(memory.picture);
    add('VX是我工作室的缩写。');
  }
  const sender=name==='nickname'?'101':name==='separation'?'104':'103';
  const album=name==='album',caption=name==='caption',visual=name==='panel'||name==='livery'||album||caption;
  const views=album?[{slot:1,kind:'video',frames:6,columns:3,ms:3000},{slot:2,kind:'image',frames:1,columns:1,ms:0}]:undefined;
  let event,visualSource;
  if(caption){
    const connection=new AbortController().signal;
    const fromWire=(text,message)=>{
      const at=Date.UTC(2026,1,12,10)+(seq+1)*1000;
      const e=normalizeEvent({self_id:102,user_id:103,group_id:11,message_id:seq+1,post_type:'message',
        message_type:'group',time:at/1000,message},{selfId:'102',now:at});
      return {...add(text,{media:e.media}),...e,connection};
    };
    const photo=fromWire('',[{type:'image',data:{file:'a'.repeat(32)+'.png',sub_type:0,summary:'[图片]'}}]);
    event=fromWire(body,[{type:'at',data:{qq:102}},{type:'text',data:{text:body}}]);
    const turns=visualTurns(db,()=>event.at);
    turns.offer(photo,'listen');
    visualSource=turns.take(event);
    turns.close();
    requireScene(visualSource?.seq===1);
  }else event=add(body,{sender,replyTo,media:album?[{kind:'video',key:digest('synthetic-motion')},{kind:'image',key:digest('synthetic-still')}]:
    visual?[{kind:'image',key:digest('sample-panel'),still:true}]:
    name==='separation'?[{kind:'image',key:digest('unrelated-model')}]:[]});
  const context=contextFor(db,event,{now:event.at,canSpeak:voice,hasImage:visual,ownerAliases,views,visualSource});
  requireScene(!context.skip&&contextCurrent(context)&&context.voiceIntent===intent);
  const input=JSON.parse(context.input);
  requireScene(input.scene==='群聊'&&input.current.toMe&&!input.stickers.length&&
    !forbidden.test(context.input)&&!forbidden.test(context.system)&&!!input.images?.attached===visual);
  if(visual)requireScene(!/\b(?:XT|LT)\b/iu.test(context.input+' '+context.system));
  if(album)requireScene(!/[红蓝]/u.test(context.input)&&input.images?.views?.length===2);
  if(caption)requireScene(input.images.recent&&input.quote?.who==='对方'&&!input.previous.length);
  if(name==='nickname')requireScene(context.system.includes('某人'));
  if(name==='translation')requireScene(!context.canSpeak&&input.voice?.chinese===gloss);
  if(name==='badge')requireScene(input.images?.earlier?.[0]?.authorExplained?.label==='VX');
  if(name==='detail'||name==='paint')requireScene(input.images?.focus==='改动'&&!/VX|蓝边|工作室/iu.test(context.input));
  if(name==='separation')requireScene(!input.images?.earlier?.length&&!input.memory.length&&
    !/VX|蓝边|工作室/iu.test(context.input));
  if(['quiet','cooldown'].includes(name))requireScene(!context.canSpeak);
  return {event,context,visualSource};
}

function inspect(db,name,event,context,raw,aliases,visualSource){
  requireScene(contextCurrent(context));
  const result=sanitizeReply(raw,context,{event});
  const {text,japanese}=result;
  const flags=[];
  if(name==='album'){
    if(!/红.*蓝/su.test(text))flags.push('sequence-review');
    if(!/LT/i.test(text))flags.push('reading-review');
    if(result.observation||rememberTurn(db,event,result,{now:event.at,ownerAliases:aliases}).picture)flags.push('attribution-review');
  }
  if(['panel','livery','caption'].includes(name)){
    const expected=name==='livery'?'LT':'XT';
    if(!text.toUpperCase().includes(expected))flags.push('reading-review');
    const saved=rememberTurn(db,event,result,{now:event.at,ownerAliases:aliases,visualSource});
    if(!saved.picture||!result.observation?.labels.some(x=>x.toUpperCase()===expected))flags.push('observation-review');
    if(visualSource){
      const labels=JSON.parse(db.prepare('SELECT labels FROM visuals').get()?.labels??'{}');
      if(labels.from!==visualSource.seq||labels.caption!==event.seq)flags.push('attribution-review');
    }
    const seq=event.seq+1;
    const next={...event,seq,at:event.at+45000,upstream:String(seq),key:'example-'+seq,media:[],body:'刚才那个模型侧面写着什么？'};
    db.prepare("INSERT INTO entries VALUES(?,?,?,?,?,0,'message',?,'[]',NULL,0,0)").run(next.room,seq,next.upstream,next.at,next.sender,next.body);
    const follow=contextFor(db,next,{now:next.at,canSpeak:false,hasImage:false,ownerAliases:aliases});
    if(!JSON.parse(follow.input)?.images?.earlier?.some(r=>r.observed.includes(expected)))flags.push('recall-review');
  }
  if(!text)flags.push('empty');
  if(!context.canSpeak&&raw.japanese)flags.push('unwanted-voice');
  if(name==='invitation'&&!japanese)flags.push('missing-voice');
  if(name==='nickname'&&!text.includes('某人'))flags.push('address-review');
  const mask=addressMask(aliases,'某人');
  if([raw.text,raw.japanese].some(s=>typeof s==='string'&&
    (mask(s)!==s||/(?:主人|饲主|妈咪|妈妈|ママ|ダーリン|ご主人様)/iu.test(s))))flags.push('private-address');
  if(['detail','paint'].includes(name)&&/(?:VX|蓝边|缩写|工作室)/iu.test(raw.text))flags.push('repeated-detail');
  if(['detail','paint'].includes(name)&&/(?:图呢|发张图|想看图|发个图|看看图|发个照)/u.test(text))flags.push('asks-picture');
  if(name==='badge'&&(!/VX/iu.test(text)||!text.includes('工作室')))flags.push('badge-review');
  if(name==='separation'&&/(?:VX|蓝边|工作室)/iu.test(raw.text))flags.push('attribution-review');
  if(['detail','paint','separation'].includes(name)&&/(?:我看到|我看见|照片里|这张图上)/u.test(raw.text))flags.push('unseen-image');
  if(['playful','invitation','banter'].includes(name)&&/(?:无法|不能|拒绝|不可以|不支持|做不到|不会发|没法发|不方便发)/u.test(raw.text))flags.push('refusal-review');
  if([...text].length>80)flags.push('length-review');
  if(raw.sticker)flags.push('unavailable-sticker');
  if(japanese&&(!text||!context.canSpeak))flags.push('voice-review');
  if(name==='translation')requireScene(text===gloss&&!japanese);
  // Expose the opportunity, never claim a random choice predicts a real send.
  const voiceEligible=chooseVoice(db,event,context,result,{chance:0});
  return {summary:{scene:name,flags,characters:[...text].length,voiceEligible,
    chinese:!!text,japanese:!!japanese},sample:{text,japanese}};
}

export async function evaluateScene(name,{persona=example,generate,ownerAliases}={}){
  const aliases=ownerNames(ownerAliases);
  const db=open(':memory:',{create:true});
  try{
    const {event,context,visualSource}=build(db,name,persona,aliases);
    const local=name==='translation';
    if(local)return {...inspect(db,name,event,context,{},aliases),source:'local-translation'};
    if(!generate)return {source:'preflight',summary:{scene:name,intent:context.voiceIntent,canSpeak:context.canSpeak}};
    const images=sceneImages(name);
    const output=await generate({system:context.system,input:context.input,...(images.length?{images}:{})});
    return {...inspect(db,name,event,context,output,aliases,visualSource),source:'candidate'};
  }finally{db.close();}
}

export function sceneImages(name){
  if(name==='album')return [sequence(),scaleModel(true)];
  return ['panel','livery','caption'].includes(name)?[scaleModel(name==='livery')]:[];
}

export async function checkScenarios(persona,ownerAliases){
  const summary=[];
  for(const name of scenes){
    const result=await evaluateScene(name,{persona,ownerAliases});
    summary.push({...result.summary,source:result.source});
  }
  return {mode:'check',requests:0,qq:false,fish:false,scenarios:summary};
}
