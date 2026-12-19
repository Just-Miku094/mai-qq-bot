// A very short, connection-local proof that the receiver really saw an
// attachment. No text, files, image bytes or download URLs in the index.
import {fingerprint,parse} from './foundation.mjs';
import {captionShape,visualShape} from './ports/onebot.mjs';

const windowMs=30000;
const visual=m=>m.kind==='image'||m.kind==='video';
const identity=e=>fingerprint([e.room,e.seq,e.sender,e.at,e.upstream,e.body,e.media,e.replyTo??null]);
export const priorVisual=Symbol('same author visual turn');
export function canLead(e){
  return !!(e[visualShape]&&e.kind==='message'&&!e.mine&&!e.hidden&&!e.replyTo&&
    e.connection&&!e.connection.aborted&&e.media.some(visual));
}

function caption(e,gap,quoted){
  if(!e[captionShape]||e.media.length||e.joined||e.kind!=='message'||e.body.length>240)return false;
  const text=e.body.normalize('NFKC').replace(/[\s\p{Cf}]/gu,'');
  if(!text||/^[/.!#]|https?:|\[CQ:|记住|记得|上次|以前|之前|忘掉|忘记|删除|撤回|更正|纠正|改口|别看|不要看|不用看|别读|不要读|别发|不看|密码|密钥|验证码|令牌|口令|语音|声音|听到|听懂|提醒|取消|设置|指令|调用|生成|帮我发|转发|别人发|他发|她发|你发|昨天|前天|上周|上一张|前一张|「|」|“|”/iu.test(text))return false;
  const asks=/(?:[?？]|看看|看下|看一眼|看清|看得|看不|能看|看到|看见|识别|认出|认得|有啥|什么|怎么|咋样|如何|评价|点评|说说|描述|读出|好看|喜欢|哪[个里张两种]|多少|发生|帮我看|能读|写[着的]|看出|看懂|翻译|能不能)/u.test(text);
  const points=/(?:刚[才刚]?发的?(?:图片?|照片|视频|表情)|这[张幅台辆]|那[张幅]|图[里中上片像]|动图|照片|这图|那图|截图|表情包|视频|短片|画面|镜头|(?<!语言|大)模型|标识|标志|字母|涂装|配色|logo|侧面|(?:上面|左边|右边|背景)(?:有|的字|写|是|那|这)|细节)/iu.test(text);
  // A demonstrative alone can refer to the date, a person or a new topic.
  if(!points&&/(?:这[个段]|上面|刚[刚才]?发).*(?:月|周|星期|时间|天气|时候|问题|人|消息|新闻|链接|怎么用|怎么做|几点|哪天|工作|程序|版本|模型)/u.test(text))return false;
  if(quoted)return asks||/^(?:这[个张段]|图里|这里|右边|左边|这个呢)[呢嘛呀啊?!.。]*$/u.test(text);
  if(asks&&points)return gap<=20000;
  return gap<=8000&&/^(?:你|帮我|帮忙|再|来|能|能不能|你能|你觉得|请|快|来帮我){0,3}(?:这[个段]|刚才发的)?(?:看(?:一眼|下|看|到了?|见了?|得见|得清|清了?|懂了?)(?:这个)?|觉得怎么样|怎么样|咋样|好看|好不好看|评价一下|点评一下|能看到|这个|喜欢|看得出来|这是什么|这是啥|认得出来)[啊呀呢嘛吗么不没了吧?!~。]*$/u.test(text);
}
export function pairVisual(e,source){
  const gap=e.at-source.at;
  return canLead(source)&&!source.body&&e.seq===source.seq+1&&e.room===source.room&&e.sender===source.sender&&
    e.connection===source.connection&&e.gateEpoch===source.gateEpoch&&gap>=0&&gap<=1800&&
    (!e.replyTo||e.replyTo===source.upstream)&&caption(e,gap,!!e.replyTo);
}

export function visualTurns(db,clock){
  const slots=new Map();
  const key=e=>e.room+'/'+e.upstream;
  const lookup=db.prepare('SELECT * FROM entries WHERE room=? AND seq=?');
  const intervening=db.prepare('SELECT mine,hidden,reply_to FROM entries WHERE room=? AND seq>? AND seq<? ORDER BY seq LIMIT 2');
  function forget(k){
    const item=slots.get(k);
    if(item){clearTimeout(item.timer);slots.delete(k);}
  }
  function offer(e,status){
    const left=e.at+windowMs-clock();
    if(left<=0||left>windowMs||!canLead(e)||!['listen','mention-only','image','gif','album','video','reaction','partial'].includes(status))return;
    const k=key(e);
    forget(k);
    if(slots.size>=64)forget(slots.keys().next().value);
    const timer=setTimeout(()=>forget(k),left);
    timer.unref();
    slots.set(k,{timer,connection:e.connection,gate:e.gateEpoch,at:e.at,room:e.room,seq:e.seq,sender:e.sender,
      upstream:e.upstream,mention:e.mention,eventKey:e.key,shape:e[visualShape],proof:identity(e)});
  }
  function take(e){
    if(!slots.size||!e[captionShape]||!e.connection||e.connection.aborted||e.media.length||e.joined)return;
    const wanted=e.replyTo?slots.get(e.room+'/'+e.replyTo):[...slots.values()].reverse().find(x=>
      x.room===e.room&&x.sender===e.sender&&x.seq<e.seq);
    if(!wanted||wanted.room!==e.room||wanted.sender!==e.sender||wanted.seq>=e.seq||
      wanted.gate!==e.gateEpoch||wanted.connection!==e.connection)return;
    const gap=e.at-wanted.at;
    if(gap<0||gap>windowMs||clock()<wanted.at||clock()-wanted.at>windowMs||!caption(e,gap,!!e.replyTo))return;
    if(!e.replyTo){
      const rows=intervening.all(e.room,wanted.seq,e.seq);
      if(rows.length>1||rows.some(r=>r.hidden||!r.mine||r.reply_to!==wanted.upstream))return;
    }
    forget(key(wanted));
    const row=lookup.get(e.room,wanted.seq);
    if(!row||row.legacy||row.mine||row.hidden||row.kind!=='message'||row.reply_to)return;
    const source={key:wanted.eventKey,room:row.room,upstream:row.upstream,at:row.happened,seq:row.seq,sender:row.sender,
      body:row.body,kind:'message',direct:e.direct,media:parse(row.media),mention:wanted.mention,replyTo:null,
      gateEpoch:wanted.gate,connection:e.connection,[visualShape]:wanted.shape};
    if(identity(source)===wanted.proof&&canLead(source))return source;
  }
  return {offer,take,retract:e=>forget(key(e)),close(){for(const k of slots.keys())forget(k);}};
}
