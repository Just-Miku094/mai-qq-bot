// This module owns a fresh in-memory database, cannot accept a filename
// and never imports a protocol, a migration tool or a live service client.
import {open,setProperty,property} from '../src/storage.mjs';
import {HOUR,DAY,atomic,parse,check,fingerprint} from '../src/foundation.mjs';
import {png} from '../fixtures/pixel.mjs';
import {policy} from '../src/policy.mjs';
import {touchControls,settings,editCopy,revisionOf,reviewAllowed,reviewFingerprint,eligibleVersions,audit,verifyAudit} from '../src/control/settings.mjs';
import {refreshSearch,revise,checkSearch} from '../src/search.mjs';
import {installSocial,receiveFriend,createDraft,socialOverview,reviewSocial} from '../src/social/index.mjs';
import {usageOverview,meter} from '../src/usage.mjs';
import {importStickerBytes,stickerFor} from '../src/library.mjs';

const labels=Object.freeze({
  'settings.save':'保存参与及语音设置','note.edit':'修改记忆','note.archive':'归档记忆','note.restore':'恢复记忆版本',
  'note.approve':'确认记忆来源','sticker.hide':'隐藏表情','sticker.show':'恢复表情',
  'friend.approve':'通过好友申请','friend.ignore':'忽略好友申请','friend.undo':'撤销好友决定',
  'draft.approve':'通过动态草稿','draft.ignore':'搁置动态草稿','draft.undo':'撤销草稿决定','lab.reset':'重置演练数据'
});
const themes=[
  ['海边散步','沿着防波堤走，快到灯塔的时候有家小书店。','active','同一会话的明确说明'],
  ['模型涂装','这次的新涂装是深蓝色，白色字母是作者画室的标记。','review','原作者和引用已核对'],
  ['夏日饮料','夏天喜欢少糖的薄荷柠檬茶。','review','旧会话来源缺失'],
  ['聊天节奏','聊到做饭时，先听完同伴的几句再接话。','active','同一会话的明确说明'],
  ['小店营业日','上一次看见的木牌写着星期三休息。','archive','已留存历史版本'],
  ['看海的约定','周日下午一起去栈桥听风。','active','本人确认']
];
const reactions=[
  ['挥挥手','👋',['招呼','见面'],9,false,true],
  ['抱一下','🫂',['安慰','陪伴'],6,false,true],
  ['小小庆祝','🎉',['庆祝','惊喜'],3,true,true],
  ['还有点困','🥱',['晚安','休息'],4,false,true],
  ['听到了','🐚',['回应','倾听'],0,false,false],
  ['发光的小星星','✨',['开心','期待'],7,false,true]
];
const roomFor=i=>i===2||i===5?'private:101':'group:11';
const genericTarget=(op,id)=>op==='lab.reset'?'演练空间':op==='settings.save'?'本地设置':
  (op.startsWith('note.')?'记忆 ':op.startsWith('sticker.')?'表情 ':op.startsWith('friend.')?'好友申请 ':'动态草稿 ')+id.slice(-6);
const bad=(message='这项改动没有保存，请检查输入和当前状态。',status=422)=>Object.assign(new Error(message),{status});
const known=(s,k)=>typeof s==='string'&&Object.hasOwn(k,s);

function seed(now,old) {
  const db=open(':memory:',{create:true});
  const confirmed=new Set();
  try {
    setProperty(db,'policy',policy({owner:'101',speech:true,collect:true,merge:true,groupAllow:['11'],privateAllow:['101','103']}));
    db.prepare("INSERT INTO service_notes VALUES('runtime:workspace',?)").run(JSON.stringify({offline:true,synthetic:true}));
    touchControls(db);
    installSocial(db);
    const oldRows=old?old.prepare('SELECT * FROM control_log ORDER BY revision').all():[];
    atomic(db,()=>{
      const log=db.prepare('INSERT INTO control_log VALUES(?,?,?,?,?,?)');
      for(const row of oldRows)log.run(row.revision,row.at,row.op,row.target,row.prior,row.digest);
      db.exec("INSERT INTO rooms VALUES('group:11','group'),('private:101','private');"+
        "INSERT INTO memberships VALUES('group:11','103',23,0),('private:101','101',8,0)");
      const note=db.prepare("INSERT INTO notes VALUES(?,?,?,'fact',?,?,'[]',?,?,NULL,?,0.8,'impression')");
      for(const [i,[topic,body,state]] of themes.entries()){
        const key='M'+String(i+1).padStart(2,'0'),room=roomFor(i),person=room==='group:11'?'103':'101';
        const at=now-(i+2)*DAY;
        note.run(key,room,person,topic,i===0?'防波堤附近有一间小店。':body,at,at,state==='archive'?'active':state);
        if(i===1)confirmed.add(reviewFingerprint(db.prepare('SELECT * FROM notes WHERE note=?').get(key)));
        if(i===0||state==='archive')revise(db,{key,room,body,archive:state==='archive',expected:at,now:at+HOUR});
      }
      refreshSearch(db);
      for(const [i,[name,,tags,uses,hidden]] of reactions.entries()){
        const token='E'+String(i+1).padStart(2,'0');
        db.prepare("INSERT INTO stickers VALUES(?,'',?,?,?, ?,3,?,0)").run(token,name,JSON.stringify(tags),uses,+hidden,now-i*DAY);
      }
      for(let i=0;i<36;i++){
        meter(db,'gemini',now,'request');meter(db,'gemini',now,'complete');
        meter(db,'gemini',now,'usage',{prompt:312+i,response:28,total:350+i});
      }
      for(let i=0;i<8;i++){
        meter(db,'fish',now,'request');meter(db,'fish',now,'complete');
        db.prepare("INSERT INTO voice_calls VALUES(?,'group:11',?,'synthesized')").run('s'+i,now-(i+1)*15*60_000);
      }
    });
    // The list uses emoji. Synthetic byte fixtures exercise the exact ready/missing check used in the library.
    for(const [i,row] of reactions.entries())if(row[5]){
      const bytes=png(1,1,120+i*15);
      importStickerBytes(db,'E'+String(i+1).padStart(2,'0'),{bytes,mimeType:'image/png'});
    }
    for(let i=0;i<3;i++)receiveFriend(db,{sender:String(301+i),key:'sample-request-'+i,at:now-(i+1)*60000,now});
    for(const [i,[title,text]] of [
      ['退潮以后','沙滩上留着一行很小的脚印。顺着走过去，原来是只白色的鸟。'],
      ['傍晚的窗台','傍晚把玻璃瓶洗干净了，正好装下今天捡到的三枚贝壳。']
    ].entries())createDraft(db,{title,text,now:now-(i+1)*90000});
    verifyAudit(db);checkSearch(db);
    return {db,confirmed};
  } catch(error){db.close();throw error;}
}

function snapshot(space,at){
  const {db,confirmed}=space;
  const social=socialOverview(db,{now:at});
  const usage=usageOverview(db,{now:at});
  const notes=db.prepare('SELECT * FROM notes ORDER BY note').all().map((n,i)=>({
    id:n.note,room:n.room.startsWith('group:')?'海风社 · 群聊':'贝壳 · 私聊',topic:themes[i][0],body:n.body,state:n.state,
    source:themes[i][3],canApprove:reviewAllowed(db,n,confirmed,at),updated:n.updated,versions:eligibleVersions(db,n,at)
  }));
  const stickers=db.prepare('SELECT * FROM stickers ORDER BY token').all().map((s,i)=>({
    id:s.token,name:s.purpose,tags:parse(s.tags,[]),uses:s.uses,hidden:!!s.hidden,
    ready:s.hidden?!!db.prepare("SELECT 1 FROM clip_store WHERE room='library' AND token=?").get(s.resource):!!stickerFor(db,s.token,at),
    icon:reactions[i][1]
  }));
  const auditRows=db.prepare('SELECT * FROM control_log ORDER BY revision DESC LIMIT 60').all().map(r=>({
    id:r.revision,at:r.at,action:labels[r.op],target:genericTarget(r.op,r.target)
  }));
  return {format:1,demo:true,revision:revisionOf(db),at,settings:settings(db),notes,stickers,
    friends:social.friends.map(({id,label,state,at})=>({id,label,state,at})),
    drafts:social.drafts.map(({id,title,text,state,at})=>({id,title,text,state,at})),
    usage:{day:usage.day,requests:usage.daily.gemini.requests,tokens:usage.daily.gemini.total,
      voice:usage.daily.fish.requests,voiceHour:usage.voice.attempts,remaining:null},audit:auditRows};
}

function validate(payload){
  if(!payload||typeof payload!=='object'||Array.isArray(payload)||!known(payload.op,labels)||
     !Number.isSafeInteger(payload.revision)||payload.revision<0)throw bad('无法识别这次操作。',400);
  const {op,id}=payload;
  const withId=!['settings.save','lab.reset'].includes(op);
  const withData=['settings.save','note.edit','note.restore'].includes(op);
  if(Object.keys(payload).some(k=>!['op','id','value','revision'].includes(k))||
     Object.hasOwn(payload,'value')!==withData||Object.hasOwn(payload,'id')!==withId||
     (withId&&(typeof id!=='string'||id.length>128||!id)))throw bad('操作字段有误。',400);
}
export function createSample({clock=Date.now}={}) {
  let latest=clock(),state=seed(latest),closed=false;
  const read=()=>{
    check(!closed,'Closed');
    return snapshot(state,Math.max(latest,clock()));
  };
  function apply(payload){
    check(!closed,'Closed');validate(payload);
    const {id,op,value,revision}=payload;
    const {db,confirmed}=state;
    if(revision!==revisionOf(db))throw bad('页面已有更新，请看过最新状态再操作。',409);
    const at=Math.max(latest+1,clock());
    if(op==='lab.reset'){
      let fresh;
      try{
        fresh=seed(at,db);
        atomic(fresh.db,()=>audit(fresh.db,{revision,op,at,target:'sample'}));
        const view=snapshot(fresh,at);
        state=fresh;latest=at;db.close();return view;
      }catch{fresh?.db.close();throw bad('重置失败，已保留之前的演练内容。');}
    }
    try{
      const result=atomic(db,()=>{
        if(op.startsWith('friend.')||op.startsWith('draft.')){
          const {friends,drafts}=socialOverview(db,{now:at});
          const item=(op.startsWith('friend.')?friends:drafts).find(x=>x.id===id);
          check(item,'Unknown social item');
          reviewSocial(db,{id,revision:item.revision,op:op.split('.')[1],actor:{role:'owner',person:property(db,'policy').owner},now:at});
          audit(db,{revision,op,at,target:fingerprint(id).slice(0,12)});
        }else{
          if(id)check(/^(?:M|E)0[1-6]$/.test(id),'Unknown sample item');
          editCopy(db,{revision,op,at,key:id,value,confirmed,target:id??'preferences'});
        }
        checkSearch(db);
        return snapshot(state,at);
      });
      latest=at;
      return result;
    }catch{
      if(op==='settings.save')throw bad('设置未保存。请检查原有上限、单会话限制、冷却时间和是否有修改。');
      if(op==='note.approve')throw bad('来源还无法核实，不能让这条记忆参与检索。');
      if(op==='note.edit')throw bad('请填写有变化的简短正文，避免隐私、链接和特殊指令。');
      throw bad();
    }
  }
  return Object.freeze({read,apply,close:()=>{if(!closed)state.db.close();closed=true;}});
}
