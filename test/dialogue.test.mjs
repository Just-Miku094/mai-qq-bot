import test from 'node:test';
import assert from 'node:assert/strict';
import {open,setProperty} from '../src/storage.mjs';
import {DAY,HOUR,atomic,digest} from '../src/foundation.mjs';
import {contextFor,contextCurrent,sanitizeReply,recordPreference,rememberTurn} from '../src/dialogue/index.mjs';
import {importStickerBytes} from '../src/library.mjs';
import {refreshSearch,findNotes,revise,restoreNote} from '../src/search.mjs';

// 纯协议样例，全部在内存中完成，不创建模型客户端。
const room='group:10000001',other='group:10000002',dm='private:90000001';
const sender='90000001',neighbor='90000002',bot='90000003';
const epoch=Date.UTC(2026,0,1);
const image=key=>({kind:'image',key});
const still=key=>({kind:'image',key:digest(key),summary:'[图片]',still:true});
const audio=japanese=>({kind:'audio',japanese});
const NONE={text:'',japanese:'',sticker:'',observation:null};

function sample(t) {
  const db=open(':memory:',{create:true});
  t.after(()=>db.close());
  let n=0;
  const stamp={owner:sender,name:'02',speech:true,groupAllow:['10000001','10000002']};
  setProperty(db,'policy',stamp);
  setProperty(db,'persona',{role:'喜欢看海，主人是测试松。',rules:'多听细节，私信里叫主人。'});
  for(const key of [room,other,dm])db.prepare('INSERT INTO rooms VALUES(?,?)').run(key,key.split(':')[0]);
  function add(body,opts={}) {
    n++;
    const now=epoch+n*1000;
    const event={at:now,room,sender,body,mine:false,kind:'message',media:[],key:'e-'+n,
      upstream:String(80000000+n),mention:false,direct:false,replyTo:null,...opts};
    db.prepare('INSERT INTO entries VALUES(?,?,?,?,?,?,?,?,?,?,?,0)').run(event.room,n,event.upstream,event.at,
      event.mine?bot:event.sender,+event.mine,event.kind,event.body,JSON.stringify(event.media),event.replyTo,+!!event.hidden);
    return event;
  }
  function prior(key,body,opts={}) {
    const row={room,person:sender,category:'fact',created:epoch,updated:epoch,state:'active',expires:0,
      origin:'memory',tags:'[]',topic:'',...opts};
    db.prepare('INSERT INTO notes VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(key,row.room,row.person,row.category,row.topic,body,
      row.tags,row.created,row.updated,row.expires,row.state,0.9,row.origin);
  }
  const context=(event,extra={})=>contextFor(db,event,{now:event.at,canSpeak:true,...extra});
  const input=(event,extra)=>JSON.parse(context(event,extra).input);
  const hide=event=>db.prepare("UPDATE entries SET hidden=1,body='',media='[]',reply_to=NULL WHERE room=? AND upstream=?")
    .run(event.room,event.upstream);
  const send=(event,payload,opts)=>{
    const ctx=context(event,opts);
    const clean=sanitizeReply(payload,ctx,{event});
    return {ctx,clean,writes:rememberTurn(db,event,clean,{now:event.at})};
  };
  return {db,add,prior,context,input,hide,send,stamp};
}

test('普通单图隔几百句再发，只找同人同场原说明，模型拿不到图片编号',t=>{
  const {db,add,context,hide}=sample(t);
  const picture=still('photo');
  const initial=add('模型侧面',{media:[picture]});
  const explanation=add('CV是我画的工作室标识');
  for(let i=0;i<222;i++)add('无关发言');
  add('另一件作品',{media:[still('unrelated')],at:epoch+45*DAY});
  add('GG是另外一家的标识',{at:epoch+45*DAY+1});
  const again=add('这件呢',{media:[picture],at:epoch+45*DAY+2});
  const ctx=context(again);
  const data=JSON.parse(ctx.input);
  assert.equal(data.quote,null);
  assert.equal(data.images.attached,false);
  assert.equal(data.images.photos,1);
  assert.deepEqual(data.images.earlier.map(x=>x.authorExplained.label),['CV']);
  assert.match(data.images.earlier[0].match,/同一图片编号/);
  assert.doesNotMatch(ctx.input,/GG|另一件|另外一家|80000001/);
  assert.ok(!ctx.input.includes(picture.key));
  assert.equal(sanitizeReply({text:'这个 C·V 的标识代表什么？'},ctx).text,'');
  assert.equal(sanitizeReply({text:'那个字母是什么意思呀？'},ctx).text,'');
  const question='这回你最想让我聊哪一处？';
  assert.equal(sanitizeReply({text:question},ctx).text,question);
  assert.equal(db.prepare('SELECT count(*) n FROM visuals').get().n,0);
  hide(explanation);
  assert.equal(contextCurrent(ctx),false);
  assert.deepEqual(JSON.parse(context(again).input).images.earlier,[]);
  hide(initial);
  assert.equal(contextCurrent(ctx),false);
});

test('连续重发同一张照片不会丢掉第一次说明，冲突时不替作者选一条',t=>{
  for(const variant of ['same','silent','conflict','multiple','ambiguous-id','rejected']){
    const {add,context,hide}=sample(t);
    const media=[still('one')];
    const a=add('初版',{media});
    add('RH是工作室的标识');
    const b=add('还是这张',{media});
    if(variant==='same')add('RH是工作室的标识');
    if(variant==='conflict')add('LF是我的标识',{replyTo:b.upstream});
    if(variant==='multiple')for(let i=0;i<3;i++)add('再看一次',{media});
    if(variant==='ambiguous-id')add('昵称近似',{upstream:a.upstream,sender:neighbor});
    if(variant==='rejected')add('RH看错了',{replyTo:b.upstream});
    const ctx=context(add('讲讲看',{media,at:epoch+31*DAY}));
    const earlier=JSON.parse(ctx.input).images.earlier;
    if(variant==='same'||variant==='silent'){
      assert.deepEqual(earlier.map(r=>r.authorExplained.label),['RH']);
      hide(a);
      assert.equal(contextCurrent(ctx),false);
    }else assert.deepEqual(earlier,[],variant);
  }
});

test('作者随重发直接否认字样时不再给出旧说法，新说明和旧观察分开',t=>{
  const {add,input}=sample(t);
  const media=[still('stamped')];
  add('早期草稿',{media});
  add('YK是我的标识');
  const denied=input(add('那个 YK 标识你认错了',{media}));
  assert.deepEqual(denied.images.earlier,[]);
  assert.deepEqual(denied.previous,[]);
  assert.deepEqual(input(add('过几天再看看',{media})).images.earlier,[]);
  const corrected=input(add('不是YK，是RU',{media}));
  assert.equal(corrected.images.authorNow.label,'RU');
  assert.ok(!corrected.images.earlier.some(r=>r.authorExplained));
});

test('没有明确新标记时不把否认解释成肯定，也不把邻近群友的否认扣在发图人身上',t=>{
  for(const line of ['请别再提 YK 了，搞错了标识','YK那个标识标错了','你看错了','那个标志你认错了']){
    const {add,input}=sample(t);
    const media=[still('label')];
    const first=add('模型',{media});
    add('YK是我画的标识');
    add(line,{sender:neighbor,replyTo:first.upstream});
    assert.equal(input(add('后来呢',{media})).images.earlier[0]?.authorExplained?.label,'YK');
    add(line,{replyTo:first.upstream});
    assert.deepEqual(input(add('上次那个呢',{media})).images.earlier,[],line);
  }
});

test('重发时最近的更正优先并能在窗口外找到，原图与更正被撤回即取消',t=>{
  for(const action of ['hidden','retraction','excluded','source']){
    const {add,context,hide,db}=sample(t);
    const media=[still('etch')];
    const old=add('旧车身',{media});
    add('原来这个标识是AQ');
    for(let i=0;i<215;i++)add('另一个话题');
    const change=add('不是AQ，是PU',{replyTo:old.upstream});
    for(let i=0;i<215;i++)add('继续聊');
    const event=add('再说一次之前是什么标记',{media,at:epoch+60*DAY});
    const ctx=context(event);
    assert.deepEqual(JSON.parse(ctx.input).images.earlier.map(z=>z.authorExplained.label),['PU']);
    if(action==='hidden')hide(change);
    if(action==='source')hide(old);
    if(action==='excluded')db.prepare('INSERT INTO exclusions VALUES(?,?)').run(change.at-1,change.at);
    if(action==='retraction')db.prepare('INSERT INTO retractions VALUES(?,?,?)').run(room,old.upstream,event.at);
    assert.equal(contextCurrent(ctx),false,action);
    assert.deepEqual(sanitizeReply({text:'上次说的是PU。'},ctx),NONE);
  }
});

test('同一秒内大量插话也能核对紧跟原图的本人解释',t=>{
  const {add,input}=sample(t);
  const media=[still('clock')];
  const first=add('车型',{media});
  add('YU是我画的标志',{at:first.at});
  for(let i=0;i<210;i++)add('插话',{at:first.at});
  const view=input(add('还记得吗',{media,at:epoch+80*DAY}));
  assert.deepEqual(view.images.earlier.map(x=>x.authorExplained.label),['YU']);
});

test('重发不跨场合、作者、排除期和过期窗口，错误显式引用不回退到编号',t=>{
  for(const variant of ['room','sender','late','excluded','duplicate','reply','gone','retraction','mixed','forged','raw']){
    const {add,input,hide,db}=sample(t);
    const media=[still('edge')];
    const first=add('旧件',{media:variant==='mixed'?[...media,audio('いいね。')]:media});
    add('FX是我的厂牌标识');
    for(let i=0;i<195;i++)add('其他的');
    if(variant==='gone')hide(first);
    if(variant==='excluded')db.prepare('INSERT INTO exclusions VALUES(?,?)').run(first.at-1,first.at);
    if(variant==='duplicate')add('借编号',{upstream:first.upstream});
    if(variant==='retraction')db.prepare('INSERT INTO retractions VALUES(?,?,?)').run(room,first.upstream,first.at+1);
    const event=add('这张呢',{media:variant==='raw'?[image(media[0].key)]:variant==='forged'?[still('other')]:media,
      room:variant==='room'?other:room,sender:variant==='sender'?neighbor:sender,replyTo:variant==='reply'?'missing':null,
      at:epoch+(variant==='late'?121:45)*DAY});
    if(variant==='forged')event.media=media;
    assert.deepEqual(input(event).images.earlier,[],variant);
  }
});

test('有明确回复时以本人引用的另一张图为准，转述、引号和疑问句不能确认字母',t=>{
  for(const text of ['“RB是我的标识”','RB是我的标识吗？','群友说RB是我的标识']){
    const {add,input}=sample(t);
    const media=[still('model')];
    add('',{media});add(text);
    for(let i=0;i<200;i++)add('下一个话题');
    assert.deepEqual(input(add('之前呢',{media})).images.earlier,[],text);
    const target=add('红车',{media:[still('second')]});
    add('YC是这个工作室标识');
    const replay=add('这个呢',{media,replyTo:target.upstream});
    assert.deepEqual(input(replay).images.earlier.map(x=>x.authorExplained.label),['YC']);
  }
});

test('超过三十天的重发也只在本地避免重复旧追问，普通回应不能冒充说明',t=>{
  const {add,context,hide,db}=sample(t);
  const media=[still('frame')];
  add('模型',{media});
  const old=add('这上面印着 RH，是什么标识呀？',{mine:true});
  const answer=add('嘿嘿',{replyTo:old.upstream});
  db.exec('UPDATE entries SET legacy=1');
  for(let i=0;i<206;i++)add('其他');
  const e=add('这个呢',{media,at:epoch+42*DAY});
  const ctx=context(e);
  assert.doesNotMatch(ctx.input,/RH|嘿嘿|印着/u);
  assert.deepEqual(JSON.parse(ctx.input).images.earlier,[]);
  assert.equal(sanitizeReply({text:'那个 R H 代表什么？'},ctx).text,'');
  assert.equal(sanitizeReply({text:'那个标志是啥意思呀？'},ctx).text,'');
  hide(answer);
  assert.equal(contextCurrent(ctx),false);
  assert.equal(sanitizeReply({text:'那个标志是啥意思呀？'},context(e)).text,'那个标志是啥意思呀？');
});

test('没有图像字节时不声称看到新图，允许说明来源、自然提问和真实附件描述',t=>{
  const {add,context}=sample(t);
  const e=add('语音说说这个吧',{media:[still('van')]});
  const ctx=context(e),attached=context(e,{hasImage:true});
  for(const text of ['我看到了蓝色的车灯。','这张图上印着条纹。','我看清楚了侧面的字！','这回终于看见细节了。']){
    const draft={text,japanese:'見えたよ。',observation:{topic:'车辆',detail:'灯是蓝色的',labels:[]}};
    assert.deepEqual(sanitizeReply(draft,ctx),NONE,text);
    assert.equal(sanitizeReply(draft,attached).text,text);
  }
  for(const text of ['我没看到这张图。','你想让我看哪一处？','你上次说是自己喷的漆。','你刚才说的车灯还想再改改吗？','我记得上次看到你说要换件。']){
    const kept=sanitizeReply({text,japanese:'今見えるよ。'},ctx);
    assert.equal(kept.text,text);assert.equal(kept.japanese,'');
  }
});

test('只有发图者本人引用缺失上游编号的旧回复并明确说明，才找回历史标识和解释',t=>{
  const {db,add,input,context,hide}=sample(t);
  const picture=add('',{media:[image('prior')]});
  const response=add('边上写着 RH，这是工作室的标识吗？',{mine:true});
  add('',{sender:neighbor,media:[image('other')]});
  add('RH 这个标识是我画的，代表海风。',{replyTo:response.upstream});
  db.exec('UPDATE entries SET legacy=1');
  for(let i=0;i<234;i++)add('附近的话题');
  const e=add('我这模型换个角度。');
  const ctx=context(e);
  const prev=JSON.parse(ctx.input).images.earlier;
  assert.equal(prev[0].authorExplained.label,'RH');
  assert.match(prev[0].match,/无法确认/);
  assert.equal(sanitizeReply({text:'那个RH又是哪个工作室？'},ctx,{event:e}).text,'');
  const changed=add('这个模型和之前有什么变化？');
  assert.equal(sanitizeReply({text:'RH是哪家的标识？'},context(changed),{event:changed}).text,'');
  assert.equal(sanitizeReply({text:'侧面的颜色更深一点。'},ctx,{event:e}).text,'侧面的颜色更深一点。');
  assert.equal(input(add('之前的模型',{room:other})).images.earlier.length,0);
  assert.equal(input(add('之前的模型',{sender:neighbor})).images.earlier.length,0);
  hide(picture);
  assert.equal(contextCurrent(ctx),false);
  assert.equal(input(add('之前的模型')).images.earlier.length,0);
});
test('作者只回一句这个呢，直接引用的单图在久聊后仍能找回原说明',t=>{
  const {add,context,hide}=sample(t);
  const old=add('侧面',{media:[image('old')]});
  const note=add('RV是我工作室的标识');
  for(let i=0;i<215;i++)add('聊点别的');
  add('另一件',{media:[image('new')]});
  add('KD是我的新标志');
  const event=add('这个呢？',{replyTo:old.upstream,at:epoch+50*DAY});
  const ctx=context(event),view=JSON.parse(ctx.input);
  assert.equal(view.images?.earlier.length,1);
  assert.equal(view.images.earlier[0].authorExplained.label,'RV');
  assert.match(view.images.earlier[0].match,/引用/);
  assert.equal(view.images.attached,false);
  assert.equal(view.images.photos,0);
  assert.doesNotMatch(ctx.input,/KD|80000001|old/);
  assert.equal(sanitizeReply({text:'那个标志是啥意思呀？'},ctx).text,'');
  assert.equal(sanitizeReply({text:'你还想改哪一处？'},ctx).text,'你还想改哪一处？');
  hide(note);
  assert.equal(contextCurrent(ctx),false);
  assert.deepEqual(JSON.parse(context(event).input).images?.earlier,[]);
});

test('没有字节也能回看作者引用的单图，不能借旁人的说明、旧图或相同编号',t=>{
  for(const variant of ['stranger','other','many','duplicate','missing','withdrawn','stale','masked','reply','gap']){
    const {db,add,input,hide}=sample(t);
    const src=add('模型',{sender:variant==='stranger'?neighbor:sender,room:variant==='other'?other:room,
      media:variant==='many'?[image('a'),image('b')]:[image('a')]});
    if(variant==='gap')hide(add('中间一张已撤回',{media:[image('gap')]}));
    add('RV是我工作室的标识');
    if(variant==='duplicate')add('别的东西',{upstream:src.upstream});
    if(variant==='masked')db.prepare('INSERT INTO exclusions VALUES(?,?)').run(src.at-1,src.at);
    if(variant==='withdrawn')hide(src);
    const stray=add('没关系的字句',{replyTo:variant==='reply'?src.upstream:null,sender:neighbor});
    add('这次的模型',{media:[image('new')]});
    add('KD是我的新标志');
    const target=variant==='missing'?'79999999':variant==='reply'?stray.upstream:src.upstream;
    const next=add('之前的模型呢',{replyTo:target,at:epoch+(variant==='stale'?121:3)*DAY});
    assert.deepEqual(input(next).images?.earlier??[],[],variant);
  }
});

test('转引机器人对本人单图的回答，复核中间消息和原图，避免把语音当作新图',t=>{
  const {add,context,hide}=sample(t);
  const first=add('看看',{media:[image('a')]});
  const reply=add('这个要怎么读',{mine:true,replyTo:first.upstream});
  add('FX代表海风工作室',{replyTo:reply.upstream});
  for(let i=0;i<201;i++)add('新话题');
  const next=add('你还记得吗',{replyTo:reply.upstream});
  const ctx=context(next);
  assert.equal(JSON.parse(ctx.input).images?.earlier[0]?.authorExplained?.label,'FX');
  assert.equal(sanitizeReply({text:'FX代表海风工作室。'},ctx).text,'FX代表海风工作室。');
  hide(reply);
  assert.equal(contextCurrent(ctx),false);
  assert.deepEqual(JSON.parse(context(next).input).images?.earlier??[],[]);
  const voice=add('旁白',{mine:true,replyTo:first.upstream,media:[audio('なんだろう。')]});
  const translate=add('中文',{replyTo:voice.upstream});
  assert.equal(JSON.parse(context(translate).input).images,null);
  assert.equal(JSON.parse(context(translate).input).voice.chinese,'旁白');
});

test('引用的单图超出最近四十个观察时只查对应图片，后续更正和撤回优先',t=>{
  const {add,send,context,hide}=sample(t);
  const first=add('这张',{media:[image('classic')]});
  const obs={topic:'模型',labels:['MP'],detail:'侧面是一排手绘线条'};
  send(first,{text:'手绘的线很特别。',observation:obs},{hasImage:true});
  for(let i=0;i<45;i++){
    const alt=add('新作品',{media:[image('other'+i)]});
    send(alt,{text:'看看这个。',observation:{topic:'其他',labels:['QR'],detail:'后轮是蓝色'}},{hasImage:true});
  }
  for(let i=0;i<210;i++)add('聊别的');
  const ask=()=>context(add('这一个呢',{replyTo:first.upstream}));
  const ctx=ask();
  const items=JSON.parse(ctx.input).images?.earlier;
  assert.deepEqual(items?.map(r=>r.observed),[['MP']]);
  assert.equal(items[0].priorDetail,obs.detail);
  add('不是MP，是PW',{replyTo:first.upstream});
  const corrected=ask();
  const now=JSON.parse(corrected.input).images.earlier;
  assert.equal(now[0].authorExplained.label,'PW');
  assert.equal(now[0].priorRemark,'');
  assert.deepEqual(now[0].observed,[]);
  hide(first);
  assert.equal(contextCurrent(corrected),false);
  assert.deepEqual(JSON.parse(ask().input).images?.earlier??[],[]);
});

test('旧标识的空格、连接符与全角变体不重复追问，其他词、明确问题和新细节可保留',t=>{
  const {add,context}=sample(t);
  const first=add('上次拼的模型',{media:[image('a')]});
  add('VX是海风工作室的标识');
  const e=add('这回换了车灯',{media:[image('b')],replyTo:first.upstream});
  const ctx=context(e,{hasImage:true});
  for(const line of ['又看到了 V X 的标志呀','那个V-X是哪家的？','V·X 是什么呀？','Ｖ．Ｘ 的标识很眼熟','v x 是什么意思']){
    assert.equal(sanitizeReply({text:line},ctx).text,'',line);
  }
  for(const line of ['这次的车灯亮多了。','这个AVX是什么？','VX旁边多了一道划痕？','VX的标识往左移了一点，留白刚刚好。','VX标志旁边加了两条金线？']){
    assert.equal(sanitizeReply({text:line},ctx).text,line);
  }
  const ask=context(add('上次的标志是啥意思',{replyTo:first.upstream}));
  assert.equal(sanitizeReply({text:'VX是海风工作室的标识'},ask).text,'VX是海风工作室的标识');
});

test('旧图只有机器人问过一句时仅在本地防复读，作者的普通回应不构成确认',t=>{
  for(const variant of ['safe','reply','removed','multi','other','denied','ambiguous','extra','question','late','duplicate','unrelated']){
    const {db,add,context,hide}=sample(t);
    const photo=add('',{media:[image('design')]});
    if(variant==='multi')add('另一件',{media:[image('spare')]});
    const original=add(variant==='ambiguous'?'标识是 RH 还是 LK？':variant==='unrelated'?'今天我去了 RH':'边上印着 RH，是什么标志？',
      {mine:true,at:epoch+(variant==='late'?61000:3300)});
    const response=add(variant==='denied'?'不对，看错了':variant==='question'?'你说什么？':variant==='extra'?'这个是 LK':'嘿嘿',
      {sender:variant==='other'?neighbor:sender,replyTo:original.upstream,at:original.at+1400});
    db.exec('UPDATE entries SET legacy=1');
    if(variant==='removed')hide(response);
    if(variant==='duplicate')add('另一条',{upstream:original.upstream});
    const now=add('这个呢',{replyTo:photo.upstream,at:epoch+3*DAY});
    const ctx=context(now);
    assert.deepEqual(JSON.parse(ctx.input).images?.earlier,[],variant);
    assert.doesNotMatch(ctx.input,/RH|嘿嘿|印着/iu);
    const line='R·H 是哪家的标志？';
    const blocked=variant==='safe'||variant==='reply';
    assert.equal(sanitizeReply({text:line},ctx).text,blocked?'':line,variant);
    assert.equal(sanitizeReply({text:'那个标志是什么意思？'},ctx).text,blocked?'':'那个标志是什么意思？',variant);
    assert.equal(sanitizeReply({text:'这回想给它换什么颜色？'},ctx).text,'这回想给它换什么颜色？');
    if(blocked){
      const another=add('另一个',{media:[image('another')],at:epoch+3*DAY+1});
      assert.equal(sanitizeReply({text:line},context(another)).text,line);
      hide(variant==='reply'?response:original);
      assert.equal(contextCurrent(ctx),false);
      assert.equal(sanitizeReply({text:line},context(now)).text,line);
    }
  }
});

test('同一旧图的更正隔了几百条，仍以本人带引用的最近一次为准',t=>{
  const {add,context,hide}=sample(t);
  const first=add('白色整件',{media:[image('first')]});
  add('MN是工作室标识');
  for(let i=0;i<205;i++)add('本周其他话题');
  const correction=add('不是MN，是PX',{replyTo:first.upstream});
  for(let i=0;i<205;i++)add('下周其他话题');
  const ctx=context(add('这件你还记得吗',{replyTo:first.upstream}));
  const earlier=JSON.parse(ctx.input).images.earlier;
  assert.deepEqual(earlier.map(x=>x.authorExplained.label),['PX']);
  hide(correction);
  assert.equal(contextCurrent(ctx),false);
});

test('引用单图与语音或视频混排、缺失父消息、伪造引用时不取回单图资料',t=>{
  for(const variant of ['voice','video','missing','forged','id','future']){
    const {add,input,db}=sample(t);
    const media=[image('side')];
    if(variant==='voice')media.push(audio('どう？'));
    if(variant==='video')media.push({kind:'video',key:'movie'});
    const first=add('那边',{media,replyTo:variant==='missing'?'404':null});
    add('HF是工作室的标识');
    const target=add('这次呢',{replyTo:variant==='forged'?null:first.upstream});
    if(variant==='id')add('另一个',{at:target.at,upstream:first.upstream});
    if(variant==='future')db.prepare('UPDATE entries SET happened=? WHERE upstream=?').run(target.at+1,first.upstream);
    assert.deepEqual(input({...target,replyTo:first.upstream}).images?.earlier??[],[],variant);
  }
});

test('同一人连发不同作品，回头只引用第一张，普通历史不夹带第二张的解释',t=>{
  const {add,context}=sample(t);
  const old=add('旧款',{media:[image('old')]});
  add('RV是海风工作室的标识');
  add('车灯想再改一下',{replyTo:old.upstream});
  add('新款',{media:[image('new')]});
  add('KD是昨天新画的标识');
  add('蓝色喷漆',{mine:true});
  const target=add('这张呢',{replyTo:old.upstream});
  const ctx=context(target);
  assert.match(ctx.input,/旧款|车灯/);
  assert.match(ctx.input,/RV/);
  assert.doesNotMatch(ctx.input,/KD|新款|蓝色喷漆/);
  assert.equal(JSON.parse(ctx.input).previous.some(p=>p.text==='车灯想再改一下'),true);
});

test('保留独立的新点评，删去另一句旧追问时连同不再对应的语音一起取消',t=>{
  const {add,context}=sample(t);
  const first=add('模型',{media:[image('a')]});
  add('RV是海风工作室的标识');
  const ctx=context(add('语音说说我换的车灯',{replyTo:first.upstream}));
  assert.equal(ctx.canSpeak,true);
  const fresh='你打算把车灯也换成暖白色吗？';
  for(const line of ['那个RV是什么标识？'+fresh,fresh+'RV Logo 是什么？',fresh+'那个 R V 是哪家的？',fresh+'那个标志是啥意思呀？']){
    const reply=sanitizeReply({text:line,japanese:'このマークは何かな？'},ctx);
    assert.equal(reply.text,fresh,line);
    assert.equal(reply.japanese,'');
  }
  for(const text of ['RV 代表什么？它应该是那家的吧。','RV是哪家的？所以呢？','那个RV是什么意思？那这是什么标志？','RV是什么？你要是喜欢这样的话','那个标志是什么意思？你要不要改改这个标识？']){
    assert.equal(sanitizeReply({text},ctx).text,'',text);
  }
  const ask=context(add('能再讲一遍标识吗？',{replyTo:first.upstream}));
  assert.equal(sanitizeReply({text:'RV是你工作室的标识。'},ask).text,'RV是你工作室的标识。');
});

test('小屋仅在相关对话中投影生活状态，无样本时不声称实时天气',t=>{
  const {db,add,input}=sample(t);
  setProperty(db,'cabin',{activity:'desk',energy:80,mood:75,cleanliness:80,hunger:40,at:epoch,paused:false});
  assert.equal(input(add('这个配色好看吗？')).cabin,null);
  const cabin=input(add('你那边天气怎样？')).cabin;
  assert.equal(cabin.place,'江之岛');
  assert.equal(cabin.weather,null);
  assert.ok(!Object.hasOwn(cabin,'at')&&!Object.hasOwn(cabin,'energy'));
  assert.equal(db.prepare('SELECT count(*) AS n FROM service_notes').get().n,0);
});
test('旧回复缺失图片编号时，不混用另一位群友的作品、多个图片或疑问句',t=>{
  for(const variant of ['other','two','question','wrong','removed']){
    const {db,add,input,hide}=sample(t);
    add('',{sender:variant==='other'?neighbor:sender,media:[image('prior')]});
    if(variant==='two')add('',{media:[image('second')]});
    const old=add('看见边上的 BB 标识。',{mine:true});
    const echo=add(variant==='question'?'BB 这个标识是哪里来的？':variant==='wrong'?'GG 是厂牌标识':'BB 这个标识是海风。',{replyTo:old.upstream});
    db.exec('UPDATE entries SET legacy=1');
    if(variant==='removed')hide(echo);
    const earlier=input(add('上次的模型呢')).images.earlier;
    if(variant==='question')assert.equal(earlier[0]?.authorExplained,undefined);
    else assert.deepEqual(earlier,[],variant);
  }
});
test('迁入的内嵌引用分离说话者，能理解省略字母的解释，原文不冒充本人的确认',t=>{
  for(const variant of ['explain','words','ambiguous','different','question','recalled']){
    const {db,add,context,hide}=sample(t);
    add('',{media:[image('side')]});
    const old=add(variant==='ambiguous'?'写着 RH 还是 BX？':'上面是不是写着 RH？',{mine:true});
    const source=variant==='different'?'91234777':old.upstream;
    const head='[引用#'+source+'|我:RH 标志来自海鸥画室]@Sea Light(示例) ';
    const content=variant==='words'?'我想说说别的':variant==='question'?'那是画室的标志吗？':'那是海鸥画室的标志';
    const e=add(head+content,{replyTo:old.upstream});
    db.exec('UPDATE entries SET legacy=1');
    const fresh=add('上次那个模型还记得吗？');
    const ctx=context(fresh);
    assert.doesNotMatch(ctx.input,/Sea Light|来自海鸥画室|引用#/u);
    const earlier=JSON.parse(ctx.input).images.earlier;
    if(variant==='explain'||variant==='recalled'){
      const info=earlier[0].authorExplained;
      assert.equal(info.label,'RH');
      assert.equal(info.detail,content);
      assert.equal(info.labelSource,'来自被引用的话');
      assert.deepEqual(earlier[0].observed,[]);
      if(variant==='recalled'){
        hide(e);
        assert.equal(contextCurrent(ctx),false);
        assert.equal(JSON.parse(context(add('模型怎么样')).input).images.earlier.length,0);
      }
    }else assert.deepEqual(earlier,[],variant);
  }
});

test('同场归因、群昵称、引用隔离与私聊称呼，原始标识不进入模型',t=>{
  const {db,add,context}=sample(t);
  db.prepare('INSERT INTO names VALUES(?,?,?,?)').run(dm,sender,'测试松',epoch);
  add('私人计划〔测试〕',{room:dm});
  const far=add('另一个会话原文',{room:other});
  add('这个群的接话',{sender:neighbor});
  const e=add('测试松，QQ: 12345678 你怎么看？https://example.invalid/p?secret=value',{replyTo:far.upstream});
  const ctx=context(e);
  const prompt=JSON.stringify(ctx);
  assert.doesNotMatch(prompt,/私人计划|另一个会话|测试松|主人|12345678|9000000|8000000|1000000|example|secret/);
  assert.match(prompt,/测试|接话/);
  assert.equal(JSON.parse(ctx.input).quote,null);
  assert.equal(sanitizeReply({text:'主人，听你说。'},ctx,{event:e}).text,'某人，听你说。');
  assert.equal(sanitizeReply({text:'好哇，妈妈！'},ctx,{event:e}).text,'好哇，某人！');
  assert.equal(sanitizeReply({text:'我妈妈的花'},ctx).text,'我妈妈的花');
  const own=add('在吗',{room:dm,direct:true});
  assert.match(context(own).system,/主人/);
  assert.equal(sanitizeReply({text:'主人回来啦'},context(own)).text,'主人回来啦');
  const forged={...own,sender:neighbor};
  assert.equal(context(forged).skip,true);
  assert.deepEqual(sanitizeReply({text:'不应发出'},ctx,{event:forged}),NONE);
});

test('本地补充称呼和历史昵称在群里统一遮盖，保留相似词、无关姓名和普通亲属称谓',t=>{
  const {db,add,context}=sample(t);
  db.prepare('INSERT INTO names VALUES(?,?,?,?)').run(dm,sender,'Pine.Leaf',epoch);
  const ownerAliases=['林小芽','林小芽子','测试松'];
  add('Pine-Leaf和林 小芽见过吗？',{sender:neighbor});
  const event=add('ＰＩＮＥ＿Ｌｅａｆ和林·小芽子，来聊天吧');
  const ctx=context(event,{ownerAliases,persona:{role:'Pine.Leaf喜欢收集树叶，林小芽喜欢松树。'}});
  assert.equal(contextCurrent(ctx),true);
  assert.doesNotMatch(JSON.stringify(ctx),/林|pine|leaf|芽|测试松|ownerAliases/iu);
  assert.equal(JSON.parse(ctx.input).current.text,'某人和某人,来聊天吧');
  assert.equal(JSON.parse(ctx.input).previous.at(-1).text,'某人和某人见过吗?');
  for(const spelling of ['PINE.LEAF','Pine-Leaf','Pine Leaf','PINELEAF','pInE_Leaf','Ｐｉｎｅ。Ｌｅａｆ',
    'Pine\u200bLeaf','Pine\u2060Leaf','Pine・Leaf','Pine         Leaf','林.小.芽','林小芽子','林\u200e小芽','林小芽','测试松']){
    assert.equal(sanitizeReply({text:'嘿，'+spelling+'你来啦！'},ctx).text,'嘿，某人你来啦！');
  }
  for(const line of ['我妈妈的花开了','林小河也到了','PineLeaflet','repineleaf','作品是 PineLeaf9','叶子叫 Pine']){
    assert.equal(sanitizeReply({text:line},ctx).text,line);
  }
  assert.equal(sanitizeReply({text:'林小芽主人，早呀。'},ctx).text,'某人，早呀。');
  assert.equal(sanitizeReply({text:'回复：妈妈，你好。'},ctx).text,'某人，你好。');
  assert.equal(sanitizeReply({text:'“妈妈”你回来啦'},ctx).text,'“某人”你回来啦');
  assert.equal(sanitizeReply({text:'山'.repeat(252)+'PineLeaflet'},ctx).text,'山'.repeat(252)+'某人');
});

test('其他私聊不使用绑定者的私人称呼，日语不能朗读被遮盖的姓名，自己的私聊保留原称',t=>{
  const {db,add,context,stamp}=sample(t);
  const privateRoom='private:'+neighbor;
  db.prepare('INSERT INTO rooms VALUES(?,?)').run(privateRoom,'private');
  setProperty(db,'policy',{...stamp,privateAllow:[neighbor]});
  const options={ownerAliases:['林小芽','测试松']};
  const payload={text:'林小芽，早呀。',japanese:'林小芽、おはよう。'};
  for(const e of [add('发语音喊林小芽'),add('发语音喊林小芽',{room:privateRoom,sender:neighbor,direct:true})]){
    const ctx=context(e,options);
    assert.ok(ctx.canSpeak);
    assert.doesNotMatch(JSON.stringify(ctx),/林小芽|测试松|主人/);
    assert.deepEqual(sanitizeReply(payload,ctx),{...NONE,text:'某人，早呀。'});
    assert.equal(sanitizeReply({...payload,japanese:'おはよう。'},ctx).japanese,'おはよう。');
  }
  const own=context(add('发语音喊林小芽',{room:dm,direct:true}),options);
  assert.match(own.system,/测试松/);
  assert.equal(JSON.parse(own.input).current.text,'发语音喊林小芽');
  assert.deepEqual(sanitizeReply(payload,own),{...NONE,...payload});
});

test('昵称、绑定或上下文场合发生变化时，不再复用旧的称呼规则',t=>{
  const {db,add,context,stamp}=sample(t);
  const event=add('你好');
  const ctx=context(event);
  db.prepare('INSERT INTO names VALUES(?,?,?,?)').run(dm,sender,'新松树',epoch);
  assert.equal(contextCurrent(ctx),false);
  assert.deepEqual(sanitizeReply({text:'新松树，早呀'},ctx),NONE);
  assert.equal(sanitizeReply({text:'新松树，早呀'},context(event)).text,'某人，早呀');
  const ownEvent=add('你好',{room:dm,direct:true});
  const own=context(ownEvent);
  setProperty(db,'policy',{...stamp,owner:neighbor,privateAllow:[sender]});
  assert.equal(contextCurrent(own),false);
  assert.deepEqual(sanitizeReply({text:'主人，再见'},own),NONE);
  assert.equal(context(ownEvent,{policy:stamp}).skip,true);
  assert.equal(sanitizeReply({text:'主人，再见'},context(ownEvent)).text,'某人，再见');
});

test('显式名单限制大小和格式，调用者提供的任意消息字段不能向名单添加词语',t=>{
  const {add,context}=sample(t);
  const event=add('你觉得小桃子怎么样',{ownerAliases:['小桃子']});
  assert.equal(JSON.parse(context(event).input).current.text,event.body);
  for(const ownerAliases of [42,null,'测试松',{},[null],[''],['a'],['. .'],['ab\ncd'],['ab\u200dcd'],
    ['1234'],['abc@example.invalid'],['x'.repeat(49)],new Array(33).fill('测试松')]){
    assert.throws(()=>context(event,{ownerAliases}),/^Error: Invalid local address/);
  }
});

test('发言者或房间不匹配、被拒绝、无效时间及已撤回事件直接跳过',t=>{
  const {add,context,hide,stamp}=sample(t);
  const event=add('测试事件');
  for(const opts of [{room:'room:123'},{at:-1},{mine:true},{hidden:true},{sender:neighbor},{kind:'recalled'}]){
    assert.equal(context({...event,...opts}).skip,true);
  }
  assert.equal(context(event,{policy:{...stamp,blocked:[sender]}}).skip,true);
  hide(event);
  assert.equal(context(event).skip,true);
});

test('明示排除、撤回和过期内容不出现在引用、上下文、记忆和回译里',t=>{
  const {db,add,prior,hide,input}=sample(t);
  const cut=add('已排除的秘密');
  db.prepare('INSERT INTO exclusions VALUES(?,?)').run(cut.at-1,cut.at);
  const ask=add('撤回的提问');
  const voice=add('已撤回提问的答复',{mine:true,replyTo:ask.upstream,media:[audio('秘密だよ')]});
  hide(ask);
  prior('current','蓝色风铃信息',{expires:0});
  prior('x1','蓝色风铃过期',{expires:epoch+10});
  prior('x2','蓝色风铃封存',{state:'archive'});
  prior('x3','蓝色风铃复核',{state:'review'});
  prior('x4','蓝色风铃窗口',{updated:cut.at});
  prior('x5','蓝色风铃跨群',{room:other});
  prior('x6','蓝色风铃他人',{person:neighbor});
  prior('x7','蓝色风铃群友偏好',{category:'preference',person:''});
  prior('x8','蓝色风铃共同参与项目',{category:'project',person:''});
  const body=input(add('蓝色风铃，听不懂，翻译一下',{replyTo:voice.upstream}));
  const data=JSON.stringify(body);
  assert.doesNotMatch(data,/秘密|撤回|过期|封存|复核|窗口|跨群|他人|群友偏好/);
  assert.match(data,/蓝色风铃信息/);
  assert.match(data,/共同参与项目/);
  assert.equal(body.quote,null);
  assert.equal(body.voice,null);
});

test('工具不替用户发话，声线偏好只从本人新正文的明确持久声明产生',t=>{
  const {db,add,context,hide}=sample(t);
  for(const line of ['朋友说“以后只要文字”','> 以后只要文字','他说以后只要文字','今天别发语音','语音怎么设置','如果我喜欢语音','以后我朋友想听语音',
    '我喜欢听你以前的语音','以后不许撒娇','我喜欢听语音，但我在开会','以后我给你发语音','以后不要给他发语音']) {
    assert.equal(recordPreference(db,add(line)),null,line);
  }
  const wish=add('以后给我只发文字');
  assert.equal(recordPreference(db,wish),'text');
  assert.equal(recordPreference(db,wish),null);
  assert.equal(context(add('哄哄我')).canSpeak,false);
  assert.equal(context(add('我今天想听你发语音')).canSpeak,true);
  assert.equal(context(add('哦',{sender:neighbor})).preference,'neutral');
  assert.equal(context(add('哦',{room:other})).preference,'neutral');
  const change=add('我比较喜欢语音');
  assert.equal(recordPreference(db,change),'voice');
  assert.equal(recordPreference(db,wish),null);
  assert.equal(context(add('说说看')).preference,'voice');
  hide(change);
  assert.equal(context(add('嗨')).preference,'neutral');
  assert.equal(recordPreference(db,add('以后文字和语音都可以')),'neutral');
});

test('语音开头的邀请、拒绝翻译和明确拒绝语音分别处理',t=>{
  const {add,context}=sample(t);
  for(const line of ['给我发条语音','再用语音回我','能不能发个语音呀','语音发一条呗','语音来一个',
    '语音说说这个呢','语音喊一声晚安','语音撒个娇嘛','想听你的声音','发条语音，不用翻译','别翻译，来段语音',
    '语音念一下','刚刚的语音听到了，再发一条语音吧','请用日语说一句晚安']){
    const ctx=context(add(line));
    assert.equal(ctx.voiceIntent,'request',line);assert.equal(ctx.canSpeak,true,line);
  }
  for(const line of ['不必发语音','不需要语音','没让你发语音','不想让你发声音','不用了，先别发语音',
    '不要给我发送语音','语音就算了','我在开会，来条语音','没带耳机，撒个娇','我今天不方便听',
    '我发不了语音','她叫你发语音','这是我朋友发的语音','刚刚收到你发的语音','刚才你发的语音好听',
    '你发的语音在哪','这是语音转文字','语音怎么开','别翻译','请打字','不必哄哄我',
    '语音发不出来','我只是想知道你能不能发语音','不许撒娇','发你的语音给他','不要用日语说','你能不能不发语音',
    '不必用日语说话','我喜欢听你以前的语音','我发语音给你','这段语音有上限吗']){
    const ctx=context(add(line));
    assert.equal(ctx.voiceIntent,'avoid',line);assert.equal(ctx.canSpeak,false,line);
  }
  for(const line of ['撒个娇嘛','撒一下娇','哄哄我呗'])assert.equal(context(add(line)).voiceIntent,'playful',line);
  assert.equal(context(add('用中文解释一下，刚才语音说了什么')).voiceIntent,'translation');
  assert.equal(context(add('我没让你发语音，翻译一下')).voiceIntent,'translation');
  assert.equal(context(add('“语音来一条”是他原话')).voiceIntent,'neutral');
  assert.equal(context(add('“她说的日语什么意思”')).voiceIntent,'neutral');
});
test('邀请、撒娇、引用、咨询与禁用冷却分离，日语字段必须可读',t=>{
  const {add,context}=sample(t);
  const old=add('想听语音');
  for(const [line,action] of [
    ['发个语音吧','request'],['想听你说晚安','request'],['撒个娇嘛','playful'],['哄哄我','playful'],
    ['别用语音，发文字','avoid'],['语音设置在哪里？','avoid'],['他让我发条语音','neutral'],
    ['“发条语音吧”这不是在说我','neutral'],['帮我看看','neutral']
  ])assert.equal(context(add(line,{replyTo:old.upstream})).voiceIntent,action,line);
  const event=add('给我发条语音吧');
  const ctx=context(event);
  const pair={text:'好呀',japanese:'いいよ。'};
  assert.equal(sanitizeReply(pair,ctx).japanese,pair.japanese);
  assert.equal(sanitizeReply(pair,context(event,{canSpeak:false})).japanese,'');
  assert.equal(sanitizeReply(pair,context(add('给我发文字'))).japanese,'');
  for(const jp of ['只有中文','hello いいよ','[笑声] ねえ','好呀，给你ね','<break/>ね']) {
    assert.equal(sanitizeReply({...pair,japanese:jp},ctx).japanese,'',jp);
  }
});

test('语音的中文原意只在同场有人追问时出现，翻译不合成第二次',t=>{
  const {add,context,input}=sample(t);
  const ask=add('来一句');
  const voice=add('明天一起看海',{mine:true,replyTo:ask.upstream,media:[audio('明日、一緒に海を見よう。')]});
  const unrelated=input(add('还有谁在？'));
  assert.doesNotMatch(JSON.stringify(unrelated),/明天一起看海/);
  const event=add('什么意思呀',{sender:neighbor,replyTo:voice.upstream});
  const ctx=context(event);
  assert.equal(ctx.voiceIntent,'translation');
  assert.equal(ctx.canSpeak,false);
  const clean=sanitizeReply({text:'错译',japanese:'別の言葉。',sticker:'s1'},ctx);
  assert.equal(clean.text,'明天一起看海');
  assert.equal(clean.japanese,'');
  assert.equal(clean.sticker,'');
  for(const line of ['她说的日语什么意思','她刚才说的那句日语什么意思？翻译一下']){
    const otherVoice=context(add(line,{sender:neighbor,replyTo:voice.upstream}));
    assert.equal(otherVoice.voiceIntent,'translation',line);
    assert.equal(otherVoice.canSpeak,false);
    assert.equal(JSON.parse(otherVoice.input).voice,null);
    assert.doesNotMatch(otherVoice.input,/明天一起看海/);
  }
  const away=add('听不懂日语',{room:other,replyTo:voice.upstream});
  assert.equal(input(away).voice,null);
});

test('用户已描述改动时只评新细节，明确比较、标识追问和引用仍提供旧上下文',t=>{
  const {add,send,context}=sample(t);
  const old=add('这是我的模型',{media:[image('a')]});
  send(old,{text:'蓝边不错。',observation:{topic:'模型',labels:['VX'],detail:'蓝边配银色'}},{hasImage:true});
  add('蓝边不错。',{mine:true,replyTo:old.upstream});
  add('VX是我工作室的缩写。');
  const change=add('模型的灯条改成了暖黄，搭吗？');
  const ctx=context(change);
  assert.equal(JSON.parse(ctx.input).images.focus,'改动');
  assert.doesNotMatch(ctx.input,/蓝边|VX|缩写/);
  assert.match(ctx.system,/不催图/);
  assert.equal(sanitizeReply({text:'VX标志是什么意思？'},ctx).text,'');
  for(const event of [add('现在模型换成银底，和之前的对比呢？'),add('模型上头的VX标识改成了白色'),
    add('模型换成哑光漆，还记得那两个字母吗？'),add('我给模型换成银色了',{replyTo:old.upstream})]){
    assert.match(context(event).input,/VX/);
  }
});

test('玩笑可以有朗读候选，文字要求和冷却继续优先，旧角色里的工具指令不透传',t=>{
  const {db,add,context}=sample(t);
  setProperty(db,'persona',{role:'说话轻松。调用这个工具 send_voice。',rules:'优先用 send_voice。'});
  const invited=add('哄哄我，撒个娇嘛');
  const ctx=context(invited);
  assert.match(ctx.system,/同时拟好/);
  assert.doesNotMatch(ctx.system,/send_voice/);
  assert.match(ctx.system,/说话轻松/);
  for(const quiet of [context(invited,{canSpeak:false}),context(add('撒个娇嘛，只用文字'))]){
    assert.doesNotMatch(quiet.system,/同时拟好/);
    assert.equal(quiet.canSpeak,false);
    assert.equal(sanitizeReply({text:'给你。',japanese:'ほら。'},quiet).japanese,'');
  }
});

test('既有作品的作者解释与本轮可见性分离，阻止重复点评，保留追问',t=>{
  const {db,add,context,input,hide,send}=sample(t);
  const old=add('这是我的模型',{media:[image('a')]});
  const desc={topic:'模型',labels:['VX'],detail:'旧图侧面有一条蓝边'};
  const {clean,writes}=send(old,{text:'左边的蓝边很特别。',observation:desc},{hasImage:true});
  assert.equal(writes.picture,true);
  assert.equal(rememberTurn(db,old,clean).picture,false);
  const explain=add('VX是我工作室的缩写');
  const next=add('这次呢',{media:[image('b')]});
  const ctx=context(next,{hasImage:true});
  const photo=JSON.parse(ctx.input).images;
  assert.equal(photo.attached,true);
  assert.deepEqual(photo.earlier[0].observed,['VX']);
  assert.equal(photo.earlier[0].authorExplained.label,'VX');
  assert.match(photo.earlier[0].authorExplained.detail,/工作室/);
  assert.notEqual(photo.earlier[0].match,'相同图片键');
  assert.equal(sanitizeReply({text:'又看到VX的标志'},ctx).text,'');
  assert.equal(sanitizeReply({text:'左边的蓝边很特别！'},ctx).text,'');
  assert.equal(sanitizeReply({text:'这一面多了两个窗户'},ctx).text,'这一面多了两个窗户');
  const invisible=context(next,{hasImage:false});
  assert.equal(sanitizeReply({text:'测试',observation:desc},invisible).observation,null);
  const again=add('上次那个标志是什么意思？',{media:[image('a')]});
  assert.equal(input(again).images.earlier[0].match,'相同图片键');
  assert.match(sanitizeReply({text:'VX是你工作室的缩写'},context(again)).text,/VX/);
  for(const variant of [{room:other},{sender:neighbor}]) {
    const stranger=input(add('模型',{...variant,media:[image('a')]}));
    assert.equal(stranger.images.earlier.length,0);
  }
  hide(explain);
  assert.equal(input(add('这个模型呢')).images.earlier[0].authorExplained,undefined);
  hide(old);
  assert.equal(input(add('那张模型呢')).images.earlier.length,0);
});

test('多图不误归因，前一版媒体可从作者解释恢复，模型不写入作者确认区',t=>{
  const {add,input,send}=sample(t);
  add('这个是我弄的',{media:[image('p')]});
  add('上面那个牌子写的是AE7');
  add('写错了，不是AE7，是RE8');
  const grouped=add('两张模型照',{media:[image('p'),image('q')]});
  const facts=input(grouped,{hasImage:true}).images;
  assert.equal(facts.earlier[0].authorExplained.label,'RE8');
  assert.equal(facts.earlier[0].authorExplained.corrected,true);
  const {writes}=send(grouped,{text:'好看',observation:{topic:'这个',labels:['GH'],detail:''}},{hasImage:true});
  assert.equal(writes.picture,false);
});

test('本人主动更正后只取最新版，可撤回和遗忘，写入与外层事务同时回滚',t=>{
  const {db,add,send,hide,input}=sample(t);
  const remember=body=>send(add(body),{text:'好呢'}).writes.note;
  assert.ok(remember('记住我的模型名是风铃'));
  assert.equal(input(add('模型名是什么')).memory[0].content,'风铃');
  assert.ok(remember('更正我的模型名为霜河'));
  assert.equal(input(add('模型名是什么')).memory[0].content,'霜河');
  assert.equal(db.prepare('SELECT count(*) AS n FROM revisions').get().n,1);
  assert.throws(()=>atomic(db,()=>{
    assert.ok(remember('更正我的模型名为晴空'));
    throw new Error('abort');
  }),/abort/);
  assert.equal(input(add('模型名是什么')).memory[0].content,'霜河');
  const update=add('更正我的模型名为流星');
  assert.ok(send(update,{text:'记下了'}).writes.note);
  hide(update);
  assert.equal(input(add('模型名是什么')).memory.length,0);
  assert.ok(remember('忘记我的模型名'));
  assert.equal(input(add('模型名是什么')).memory.length,0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM revisions').get().n,0);
  assert.equal(remember('记住我的密码是测试'),false);
  assert.equal(remember('朋友说记住我的模型名是星点'),false);
});

test('表情代号只能映射当前候选且必须持有可用内容，隐藏立即失效',t=>{
  const {db,add,context}=sample(t);
  for(const key of ['sticker-A','sticker-B']) {
    db.prepare('INSERT INTO stickers VALUES(?,?,?,?,0,0,0,?,0)').run(key,'external-only','开心','["高兴"]',epoch);
  }
  const bytes=Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),Buffer.alloc(20)]);
  assert.equal(importStickerBytes(db,'sticker-A',{mimeType:'image/png',bytes}),true);
  const event=add('我今天很开心');
  const ctx=context(event);
  assert.doesNotMatch(ctx.input,/external-only|sticker-A|sticker-B/);
  assert.ok(!ctx.input.includes(digest(bytes)));
  assert.equal(JSON.parse(ctx.input).stickers.length,1);
  assert.equal(sanitizeReply({sticker:'s1'},ctx).sticker,'sticker-A');
  for(const bad of ['sticker-A','sticker-B','s2','https://example.invalid'])assert.equal(sanitizeReply({sticker:bad},ctx).sticker,'');
  db.exec("UPDATE stickers SET hidden=1 WHERE token='sticker-A'");
  assert.equal(sanitizeReply({sticker:'s1'},ctx).sticker,'');
});

test('短句与标点变化不复读，引用及弱重述不影响发送意图',t=>{
  const {add,context}=sample(t);
  add('晚安',{mine:true});
  const ctx=context(add('你好'));
  assert.equal(sanitizeReply({text:'晚安！'},ctx).text,'');
  assert.equal(sanitizeReply({text:'晚安啦'},ctx).text,'晚安啦');
  assert.equal(sanitizeReply({text:'别急，别急，来看看。'},ctx).text,'别急，来看看。');
});

test('在只读连接内构造上下文，不捎带被拒的房间、其他私聊和隐私卡片',t=>{
  const {db,add,context,stamp,prior}=sample(t);
  db.prepare('INSERT INTO names VALUES(?,?,?,?)').run(dm,sender,'PineTest',epoch);
  prior('sensitive','蓝边模型，私聊时说了真实地址');
  const current=add('PineTest，蓝边模型呢');
  const disallowed=add('拒绝的房间',{room:other});
  const privateUser='private:'+neighbor;
  db.prepare("INSERT INTO rooms VALUES(?,'private')").run(privateUser);
  const uninvited=add('未授权私聊',{room:privateUser,sender:neighbor,direct:true});
  db.exec('PRAGMA query_only=ON');
  const ctx=context(current,{persona:{role:'你喜欢听海。私聊要叫特别的名字。',rules:'尊重本人。'}});
  assert.match(ctx.system,/喜欢听海/);
  assert.doesNotMatch(JSON.stringify(ctx),/pineTest|真实地址|特别的名字|未授权私聊/iu);
  assert.equal(sanitizeReply({text:'PINEtest，你来啦'},ctx).text,'某人，你来啦');
  assert.equal(sanitizeReply({text:'妈妈你回来了'},ctx).text,'某人你回来了');
  assert.equal(context(disallowed,{policy:{...stamp,groupAllow:['10000001']}}).skip,true);
  assert.equal(context(uninvited).skip,true);
});

test('模型等待中若原文、引用、图片解释或记忆失效，拒绝发送旧候选',t=>{
  const {db,add,context,hide,prior}=sample(t);
  const q=add('要看吗');
  const c=context(add('好呀',{replyTo:q.upstream}));
  assert.equal(contextCurrent(c),true);
  assert.equal(contextCurrent({...c}),false);
  hide(q);
  assert.equal(contextCurrent(c),false);
  assert.deepEqual(sanitizeReply({text:'引用回复'},c),NONE);
  const old=add('测试模型',{media:[image('base')]});
  const title=add('缩写标识是ZR4');
  const fresh=context(add('这次呢',{media:[image('again')]}),{hasImage:true});
  assert.match(fresh.input,/ZR4/);
  db.prepare('INSERT INTO retractions VALUES(?,?,?)').run(room,title.upstream,title.at+2000);
  assert.deepEqual(sanitizeReply({text:'我见过'},fresh),NONE);
  hide(old);
  prior('erase','风铃计划');
  const staged=context(add('风铃计划'));
  assert.equal(contextCurrent(staged),true);
  db.exec("UPDATE notes SET state='archive' WHERE note='erase'");
  assert.equal(contextCurrent(staged),false);
  assert.deepEqual(sanitizeReply({text:'旧版本'},staged),NONE);
  const latest=add('听得到吗');
  const pending=context(latest);
  db.prepare('INSERT INTO exclusions VALUES(?,?)').run(latest.at-1,latest.at);
  assert.deepEqual(sanitizeReply({text:'准备发送'},pending),NONE);
});

test('同群不同作者的图像更正、转述和被撤回图片都不会污染本人的标识',t=>{
  const {add,send,input,hide,context}=sample(t);
  const first=add('侧面模型',{media:[image('one')]});
  send(first,{text:'小小的双字母水贴。',observation:{topic:'侧面',labels:['JV'],detail:'看着像两枚字母'}},{hasImage:true});
  const second=add('另一版',{media:[image('two')]});
  add('那不是JV，应该是KY',{replyTo:first.upstream});
  add('标识是UV',{replyTo:first.upstream,sender:neighbor});
  const later=add('这个模型呢',{media:[image('one')]});
  const ctx=context(later,{hasImage:true});
  const past=JSON.parse(ctx.input).images.earlier;
  assert.equal(past[0].authorExplained.label,'KY');
  assert.deepEqual(past[0].observed,[]);
  assert.doesNotMatch(ctx.input,/UV/);
  assert.equal(sanitizeReply({text:'上面有KY的水贴啊'},ctx).text,'');
  assert.equal(sanitizeReply({text:'这次车轮的间隙小了一点'},ctx).text,'这次车轮的间隙小了一点');
  hide(second);
  const lost=add('中间发了第三张',{media:[image('three')]});
  hide(lost);
  add('这是VR9厂牌');
  const next=input(add('这边的细节',{media:[image('one')]}));
  assert.doesNotMatch(JSON.stringify(next.images),/VR9/);
});

test('没有确认仍避免重复点评，明确追问可以回答，不把看错的标识当事实',t=>{
  const {add,send,context,input}=sample(t);
  const first=add('看看模型',{media:[image('blue')]});
  send(first,{text:'车门位置像是有个GH',observation:{topic:'车门',labels:['GH'],detail:'白色印花'}},{hasImage:true});
  const next=context(add('这张呢',{media:[image('blue2')]}),{hasImage:true});
  assert.equal(sanitizeReply({text:'我又看到GH啦'},next).text,'');
  const ask=context(add('上次看到的字母是什么'));
  assert.equal(sanitizeReply({text:'好像看到GH'},ask).text,'好像看到GH');
  add('认错了，不是GH',{replyTo:first.upstream});
  assert.equal(input(add('之前的模型')).images.earlier.length,0);
});

test('翻译明确指向本轮内容时不用上一段语音，否定翻译和跨群引用都不泄漏中文',t=>{
  const {add,context,input}=sample(t);
  const voice=add('看海去吧',{mine:true,media:[audio('海を見に行こう。')]});
  const plain=add('中文');
  assert.equal(sanitizeReply({text:'另外一句话'},context(plain)).text,'看海去吧');
  const inquiry=add('你刚才说了什么？');
  assert.equal(input(inquiry).voice.chinese,'看海去吧');
  const negative=add('不要翻译',{replyTo:voice.upstream});
  assert.equal(input(negative).voice,null);
  const different=add('帮我翻译这段英文 hello');
  assert.equal(input(different).voice,null);
  assert.equal(sanitizeReply({text:'你好'},context(different)).text,'你好');
  assert.doesNotMatch(JSON.stringify(input(add('翻译一下',{room:other,replyTo:voice.upstream}))),/看海去吧/);
});

test('长会话定向找回作者标志解释，语音配套中文不能借图片记忆回流',t=>{
  const {add,context,db,input,hide}=sample(t);
  const first=add('手办的背面',{media:[image('design')]});
  const ctx=context(first,{hasImage:true});
  const draft={text:'这个标志挺特别',japanese:'面白いね。',observation:{topic:'手办',detail:'背面有两个字母',labels:['NX']}};
  const clean=sanitizeReply(draft,ctx);
  const voice=add(clean.text,{mine:true,media:[audio(clean.japanese)],replyTo:first.upstream});
  assert.equal(rememberTurn(db,first,clean).picture,true);
  const explanation=add('NX指的是我工作室的缩写');
  for(let i=0;i<200;i++)add('这是新的话题');
  const next=add('同一个模型',{media:[image('design')]});
  const seen=input(next);
  assert.equal(seen.images.earlier[0].authorExplained.label,'NX');
  assert.equal(seen.images.earlier[0].priorRemark,clean.japanese);
  assert.doesNotMatch(JSON.stringify(seen),/这个标志挺特别/);
  hide(voice);
  hide(explanation);
  const after=input(next).images.earlier[0];
  assert.equal(after.priorRemark,'');
  assert.equal(after.authorExplained,undefined);
});

test('旧语音只有媒体标记时不展示旁白，也不拿更早的音频代替它翻译',t=>{
  const {add,context,input}=sample(t);
  const earlier=add('上句的中文意思',{mine:true,media:[audio('どうしたの？')]});
  for(const kind of ['audio','voice','record']) {
    const unknown=add('旧语音的内部旁白',{mine:true,media:[{kind,summary:'不可见的内部摘要'}]});
    const unasked=input(add('你在做什么'));
    assert.deepEqual(unasked.previous.at(-1),{who:'我',text:'',media:['audio']});
    const follow=context(add('什么意思',{replyTo:unknown.upstream}));
    const data=JSON.parse(follow.input);
    assert.equal(follow.voiceIntent,'translation');
    assert.equal(follow.canSpeak,false);
    assert.equal(data.voice,null);
    assert.doesNotMatch(follow.input,/内部旁白|内部摘要|上句的中文意思/);
    assert.equal(input(add('翻译一下')).voice,null);
    assert.equal(input(add('翻译一下',{replyTo:earlier.upstream})).voice.chinese,'上句的中文意思');
  }
});

test('旧语音回译和图片描述也使用本机补充的称呼，图片标签保留无关缩写',t=>{
  const {db,add,context}=sample(t);
  const options={ownerAliases:['风铃草','Pine.Leaf']};
  const archive=add('内部备注',{mine:true,media:[{...audio('おやすみ。'),chinese:'风铃草，早点睡。'}]});
  db.prepare('UPDATE entries SET legacy=1 WHERE upstream=?').run(archive.upstream);
  const translated=context(add('翻译一下',{sender:neighbor,replyTo:archive.upstream}),options);
  assert.equal(sanitizeReply({},translated).text,'某人，早点睡。');
  assert.doesNotMatch(JSON.stringify(translated),/风铃草|内部备注/);
  const photo=context(add('这是我的模型',{media:[image('sample')]}),{...options,hasImage:true});
  const reply=sanitizeReply({text:'叶子像真的一样。',observation:{topic:'Pine Leaf的模型',labels:['VX','风铃草'],detail:'风·铃草在右侧'}},photo);
  assert.deepEqual(reply.observation,{topic:'某人的模型',labels:['VX','某人'],detail:'某人在右侧'});
  assert.doesNotMatch(JSON.stringify(reply),/风|Pine|Leaf/i);
});

test('旧语音只取已核对的中文字段，正文、私下称呼和来源撤回均不外泄',t=>{
  const {db,add,hide,context,input}=sample(t);
  const old=add('内部备注不代表说过的话',{mine:true,media:[{...audio('おやすみ。'),chinese:'主人，晚安。'}]});
  db.prepare('UPDATE entries SET legacy=1 WHERE upstream=?').run(old.upstream);
  const next=context(add('翻译一下',{sender:neighbor,replyTo:old.upstream}));
  assert.equal(next.canSpeak,false);
  assert.deepEqual(JSON.parse(next.input).voice,{japanese:'おやすみ。',chinese:'某人,晚安。'});
  assert.equal(sanitizeReply({},next).text,'某人，晚安。');
  assert.doesNotMatch(next.input,/内部备注|主人/);
  const outsider=add('翻译一下',{room:other,replyTo:old.upstream});
  assert.equal(input(outsider).voice,null);
  const twin=add('另一个原意',{room:other,mine:true,upstream:old.upstream,media:[audio('帰ろう。')]});
  assert.equal(input(add('翻译一下',{room:other,replyTo:twin.upstream})).voice.chinese,'另一个原意');
  hide(old);
  assert.equal(contextCurrent(next),false);
  assert.deepEqual(sanitizeReply({text:'晚安'},next),NONE);
  assert.equal(input(add('翻译一下',{replyTo:old.upstream})).voice,null);
});

test('不会越过撤回、排除或后来的文字去自动翻译上一条语音',t=>{
  const {add,input,db,hide}=sample(t);
  const first=add('一起走走',{mine:true,media:[audio('散歩しよう。')]});
  const current=add('到家了',{mine:true,media:[audio('ただいま。')]});
  assert.equal(input(add('听不懂，翻译一下')).voice.chinese,'到家了');
  hide(current);
  assert.equal(input(add('翻译一下')).voice,null);
  const blocked=add('晚安',{mine:true,media:[audio('おやすみ。')]});
  db.prepare('INSERT INTO exclusions VALUES(?,?)').run(blocked.at-1,blocked.at);
  assert.equal(input(add('听不懂，翻译一下')).voice,null);
  assert.equal(input(add('翻译一下',{replyTo:blocked.upstream})).voice,null);
  const recent=add('一起走走',{mine:true,media:[audio('散歩しよう。')]});
  add('另外一件事',{mine:true});
  assert.equal(input(add('翻译一下')).voice,null);
  for(const v of [first,recent])assert.equal(input(add('听不懂',{replyTo:v.upstream})).voice.chinese,'一起走走');
});

test('图片、术语、文字和别人发来的音频不套用先前的中文大意',t=>{
  const {add,input,context}=sample(t);
  const first=add('一起走走',{mine:true,media:[audio('散歩しよう。')]});
  for(const body of ['这个标识什么意思','AB 什么意思','翻译这个词','翻译一下：星空','帮我翻译截图里的字','翻译一下 さようなら']){
    const event=add(body);
    assert.equal(input(event).voice,null,body);
    assert.notEqual(sanitizeReply({text:'新话题'},context(event)).text,'一起走走',body);
  }
  for(const item of [image('one'),audio('こんにちは。'),{kind:'video'}]){
    assert.equal(input(add('翻译一下',{media:[item]})).voice,null);
  }
  const otherAudio=add('陌生的语音',{sender:neighbor,media:[audio('こんにちは。')]});
  assert.equal(input(add('翻译一下',{replyTo:otherAudio.upstream})).voice,null);
  assert.equal(input(add('听不懂你的语音，翻译一下',{replyTo:first.upstream})).voice.chinese,'一起走走');
  for(const body of ['翻译一下qw听不懂','听不懂，qw翻译一下','翻译一下这段日语']){
    assert.equal(input(add(body,{replyTo:first.upstream})).voice.chinese,'一起走走');
  }
  for(const body of ['翻译 AB','翻译一下 hello','翻译这个词','AB 是什么意思','听不懂，翻译一下：AB','翻译一下这个截图']){
    assert.equal(input(add(body,{replyTo:first.upstream})).voice,null,body);
  }
  assert.equal(input(add('翻译一下qw听不懂')).voice,null);
});

test('只有被指向的语音能提供翻译，其他语音不会让模型推测缺失的台词',t=>{
  const {add,input}=sample(t);
  add('不要猜这句',{mine:true,media:[audio('月が出たよ。')]});
  const unknown=add('缺少台词',{mine:true,media:[{kind:'audio'}]});
  const q=input(add('听不懂，翻译一下',{replyTo:unknown.upstream}));
  assert.equal(q.voice,null);
  assert.doesNotMatch(JSON.stringify(q),/月が出たよ|不要猜这句|缺少台词/);
});

test('判定旧中文长度按原存档，清洗展开省略号不会错误丢弃内容',t=>{
  const {db,add,input}=sample(t);
  const short='星'.repeat(43)+'…'.repeat(8);
  const voice=add('带有标记的台词',{mine:true,media:[{...audio('星だよ。'),chinese:short}]});
  db.prepare('UPDATE entries SET legacy=1 WHERE upstream=?').run(voice.upstream);
  assert.equal(input(add('翻译一下',{replyTo:voice.upstream})).voice.chinese,short.normalize('NFKC'));
});

test('同一个房间的重复引用编号不允许猜测语音来源',t=>{
  const {add,input}=sample(t);
  const old=add('第一段',{mine:true,media:[audio('雨だね。')]});
  add('另一段',{mine:true,upstream:old.upstream,media:[audio('晴れたよ。')]});
  const translated=input(add('翻译一下',{replyTo:old.upstream}));
  assert.equal(translated.voice,null);
  assert.equal(translated.quote,null);
  assert.doesNotMatch(JSON.stringify(translated),/雨だね|晴れたよ|第一段|另一段/);
});

test('第一次来源已撤回时，管理端的旧副本不能覆盖本人的新更正',t=>{
  const {db,add,send,hide,input}=sample(t);
  const one=add('记住我的模型名是青花树');
  assert.equal(send(one,{text:'记下了'}).writes.note,true);
  refreshSearch(db);
  const key=db.prepare('SELECT note FROM notes').get().note;
  const rev=revise(db,{key,room,expected:one.at,body:'水云间',now:one.at+1});
  const two=add('更正我的模型名为红花树');
  assert.equal(send(two,{text:'改好了'}).writes.note,true);
  refreshSearch(db);
  for(const {snapshot} of db.prepare('SELECT snapshot FROM revisions').all()){
    const binding=JSON.parse(snapshot);
    assert.equal(binding.note,key);
    assert.equal(binding.origin,'utterance:1');
    assert.equal(binding.room,room);
    assert.equal(binding.person,sender);
  }
  hide(one);
  db.prepare('INSERT INTO retractions VALUES(?,?,?)').run(room,one.upstream,two.at+1);
  assert.throws(()=>restoreNote(db,{key,room,expected:two.at,version:rev,now:two.at+2}),/unavailable/);
  const current=input(add('模型名是什么'));
  assert.equal(current.memory[0].content,'红花树');
  assert.doesNotMatch(JSON.stringify(current),/青花树|水云间/);
  assert.deepEqual(findNotes(db,{room,person:sender,query:'青花树',at:two.at+2}),[]);
  assert.equal(findNotes(db,{room,person:sender,query:'红花树',at:two.at+2}).length,1);
});
