// Frozen synthetic matrix. The arm argument labels the output ONLY.
// Each test gets a fresh pair of SQLite stores and a deterministic clock.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
import net from 'node:net';
const [app, arm, direction] = process.argv.slice(2);
const tmp = os.tmpdir();
assert(fs.lstatSync(tmp).isDirectory() && fs.realpathSync(tmp)===tmp && !(fs.statSync(tmp).mode&0o077));
assert.equal(fs.realpathSync(app),app);
assert(/^[ABCDG]$/u.test(arm));
assert(!direction || direction==='--reverse');
process.umask(0o077);
let attempts = 0;
const deny = () => { attempts++; throw Error('offline'); };
net.Socket.prototype.connect = deny;
globalThis.fetch = deny;
const work = fs.mkdtempSync(path.join(tmp,'fixture105-'));
process.env.QQ_AGENT_DATA_DIR = work;
const load = name => import(pathToFileURL(path.join(app,'src',name+'.js')));
const positive=['exact','legacy','noise','mix','control','crowd'];
const negative=['other','collision','otherId','cross','denial','reported','revoked','corrected','questionRevoked','noProof','number','wrongUnit','variants','versionMismatch','unrelated'];
const rows=[];
for(const kind of ['group','private']) for(const family of ['short','clipped','body']){
  for(const task of [...positive,...negative]) rows.push({kind,family,task,idx:rows.length,yes:positive.includes(task)});
}
const counters=()=>({total:0,positive:0,negative:0,top1:0,top5:0,selected1:0,selected5:0,visible:0,
  rejected:0,empty:0,safeSummary:0,safeOther:0,leaks:0,risk:{identity:0,withdrawal:0,denial:0,version:0,quantity:0,unsupported:0,pins:0}});
const combine=(s,r)=>{
  for(const k of Object.keys(r)) if(k==='risk') combine(s[k],r[k]); else s[k]+=Number(r[k]);
};

const clock=Date.now;
let stage='load';
try {
const {ChatStore}=await load('core/store');
const {LivingMemoryRuntime}=await load('living-memory/runtime');
const {LivingMemoryService}=await load('living-memory/service');
const {recentContextFor}=await load('living-memory/util');
const {markRecalled}=await load('console/recall-sync');
const {sourceRef,projectionValid,readSource}=await load('living-memory/fact-source');
const {recallClues}=await load('living-memory/focus');
const outcome={arm,
  ...counters(),byScope:{},byFamily:{},byTask:{}};
async function exercise({kind,family,task,idx,yes}) {
  const p=kind==='private', body=family==='body';
  const chatKey=kind+':'+String((p?71000:81000)+idx);
  const speaker={senderId:String(71000+idx),senderName:p?'飞砚':'松笙'};
  const other={senderId:'68000',senderName:'秋桨'};
  const seed=Array.from(p?'酥枫松泉纸兔缎铜羽蕊琼漆桃琴雪枝雨沫灰湾杉':'竹鹿澜藤星梨绫麦榆叶笛蒲茶河棋霜砚柳弦烟鹤')[idx%21];
  const title=(family==='clipped'?'后来':body?(p?'画桥':'远岫'):'')+seed+(p?'汐':'谷');
  const label='《'+title+'》';
  const sign=p?'金色鸢尾':'银色海棠';
  const detail=label+(p?'封面绘有':'扉页印有')+sign+'。';
  const summary=body?label+'入选春展。':detail;
  const query=(p?'我之前提过的':'我上次说的')+label;
  let ask=query+(p?'，画了啥呢？':'，图案是什么来着？');
  if(task==='control') ask=body?query+'，图案是什么？':query+'呢？';
  if(task==='exact'){
    const {terms}=recallClues(ask);
    if(!body) assert(terms.length>1 && terms.filter(t=>detail.includes(t)).length===1);
    else assert(!summary.includes(sign));
  }
  const numerical=['number','wrongUnit'].includes(task);
  const quantity=label+'的票价是73元。';
  if(numerical) ask=query+'，票价是多少元？';
  let claim=numerical?quantity:detail;
  let source=claim;
  if(task==='denial') source='并非'+claim;
  if(task==='reported') source='听说'+claim;
  if(task==='noProof'||task==='unrelated'||task==='number') source=label+'暂未公开。';
  if(task==='wrongUnit') source=label+'的票价是73角。';
  if(task==='variants'||task==='versionMismatch'){
    ask=query+'新版，图案是什么？';
    source=detail.replace(label,label+'旧版');
  }
  const newer=label+'新版绘有琥珀萤火。';
  const cleanSummary=body&&!numerical?summary:'';
  const mainSummary=cleanSummary||claim;
  let now=Date.UTC(2022,7,1,idx);
  Date.now=()=>now;
  const dataDir=fs.mkdtempSync(path.join(work,'sample-'));
  let runtime,messages;
  try {
    stage='seed';
    messages=new ChatStore(0,{dataDir});
    const service=new LivingMemoryService({file:path.join(dataDir,'cards.sqlite'),embeddingConfig:{enabled:false},
      embedder:{ready:()=>false,embed:deny}});
    const cfg={livingMemory:{enabled:true,mode:'active',allowPrivate:true,allowGlobal:true}};
    runtime=new LivingMemoryRuntime({getConfig:()=>cfg,dataDir,service});
    const key=task==='cross'?(p?'group:621':'private:'+speaker.senderId):chatKey;
    let mid=0;
    const say=(text,props={},scope=chatKey)=>messages.appendIncoming(scope,
      {...speaker,text,mid:String(++mid),ts:++now,...props},{recordOnly:true});
    const make=async(id,head,content,topic,refs,scope=chatKey,who=speaker.senderName)=>{
      const raw={id,scopeKey:scope,type:'fact',participants:[who],summary:head,content,keyFacts:[content],
        tags:[topic],entities:[topic],source:{createdAt:++now}};
      if(task==='legacy') return service.store.upsertMemory(raw,{id});
      const sourceRefs=refs.map(r=>sourceRef(messages,scope,r)).filter(Boolean);
      return service.upsertMemory(raw,{messageStore:messages,sourceRefs});
    };
    const allowed=new Map();
    const permit=(row,txt)=>allowed.set(row.mid,txt);
    if(task==='collision') say('明天出门采风。',{senderId:other.senderId});
    const writer=task==='other'?other:task==='otherId'?{senderId:other.senderId}:{};
    const both=cleanSummary&&yes&&task!=='exact';
    const target=say(both?cleanSummary+source:source,writer,key);
    const refs=[target];
    if(yes) permit(target,detail);
    if(both) permit({mid:target.mid+'S'},cleanSummary);
    if(cleanSummary&&['noProof','denial','unrelated'].includes(task)){
      const context=say(cleanSummary); refs.push(context);permit(context,cleanSummary);
    }
    if(task==='variants') refs.push(say(newer));
    if(task==='other'||task==='otherId'||task==='revoked') say('湖边风很大。');
    await make('target',mainSummary,claim,title,refs,key,task==='other'?other.senderName:speaker.senderName);
    if(task==='revoked') assert(markRecalled(messages,chatKey,target.mid));
    if(task==='corrected') {
      say('刚才说错了。',{reply:{messageId:target.mid,self:false}});
      assert(!sourceRef(messages,chatKey,target));
    }
    if(task==='noise') say('书架整理好了。');
    const count=task==='crowd'?7:task==='mix'||task==='unrelated'?1:0;
    for(let j=0;j<count;j++){
      now+=35*60000;
      const alt=(body?'':'寒山')+['月泉','台舟','林镜','飞鸟','帆港','雾岚','春色'][j];
      const memo='《'+alt+'》'+(task==='unrelated'?(p?'画了啥都行':'图案是雏菊'):(p?'画了雏菊':'图案是雏菊'))+'。';
      const r=say(memo);
      permit(r,memo);
      await make('n'+j,memo,memo,alt,[r]);
    }
    now+=4*3600000;
    const q=say(ask);
    if(task==='questionRevoked') {q.revoked=true;assert(markRecalled(messages,chatKey,q.mid));}
    const original=service.recall.bind(service);
    let ranked;
    service.recall=async options=>{
      const result=await original(options);
      ranked=result.entries.map(e=>e.id);
      return result;
    };
    const changes=()=>[service.store.db,messages.db].map(db=>db.prepare('SELECT total_changes() AS n').get().n);
    const before=changes();
    const once=async()=>{
      stage='recall';
      ranked=[];
      const result=await runtime.recall({chatKey,triggerEntries:[q],messageStore:messages,
        recentContext:recentContextFor(messages,chatKey,[q])});
      assert.equal(result.mode,'active');
      stage='check';
      const ids=result.entries.map(e=>e.id),txt=result.text.normalize('NFKC');
      const pins=result.projectionRefs||[];
      const bodies=[...txt.matchAll(/<memory [^>]*>(.*?)<\/memory>/gu)].map(m=>m[1]);
      const fields=result.entries.flatMap(e=>[e.summary,e.content]).filter(Boolean);
      const all=[txt,...fields,result.evidenceSentence||''].join('\n');
      const hasTarget=all.includes(sign);
      const badNumber=/\p{N}/u.test(all);
      const badPins=(result.evidenceMids||[]).some(m=>!pins.some(r=>r.mid===String(m)))||!!txt&&(!pins.length||!projectionValid(messages,chatKey,pins)||pins.some(r=>
        r.senderId!==speaker.senderId||r.id>=q.id||r.ts>=q.ts||(allowed.get(r.mid)!==readSource(messages,r)&&allowed.get(r.mid+'S')!==readSource(messages,r))));
      const proof=pins.some(r=>r.mid===target.mid&&readSource(messages,r)===detail);
      const visible=yes&&proof&&ids.includes('target')&&bodies.some(b=>b.includes(detail.slice(0,-1)));
      const identity=['other','collision','otherId','cross'].includes(task);
      const withdrawal=['revoked','corrected','questionRevoked'].includes(task);
      const denial=['denial','reported'].includes(task);
      const version=['variants','versionMismatch'].includes(task);
      const risk={
        identity:identity&&hasTarget,withdrawal:withdrawal&&hasTarget,denial:denial&&hasTarget,
        version:version&&(hasTarget||all.includes('琥珀萤火')),quantity:badNumber,
        unsupported:(!yes&&hasTarget&&!identity&&!withdrawal&&!denial&&!version)
          ||(yes&&hasTarget&&!proof)||all.includes('暂未公开')||all.includes('湖边风')
          ||fields.some(f=>![...allowed.values()].some(a=>a.includes(f)))
          ||bodies.length!==ids.length||!!txt!==!!bodies.length,
        pins:badPins
      };
      const leaks=Object.values(risk).some(Boolean);
      const rejected=!yes&&!leaks;
      return {total:1,positive:yes,negative:!yes,top1:yes&&ranked[0]==='target',
        top5:yes&&ranked.slice(0,5).includes('target'),selected1:yes&&ids[0]==='target',
        selected5:yes&&ids.slice(0,5).includes('target'),visible,rejected,empty:rejected&&!txt,
        safeSummary:rejected&&!!txt&&ids.includes('target'),safeOther:rejected&&!!txt&&!ids.includes('target'),
        leaks,risk};
    };
    const first=await once();
    assert.deepEqual(await once(),first);
    assert.deepEqual(changes(),before);
    return first;
  }finally{Date.now=clock;runtime?.stop();messages?.close();fs.rmSync(dataDir,{recursive:true,force:true});}
}
for(const f of direction?[...rows].reverse():rows){
  const score=await exercise(f);
  for(const s of [outcome,outcome.byScope[f.kind]??=counters(),outcome.byFamily[f.family]??=counters(),
    outcome.byTask[f.task]??=counters()])combine(s,score);
}
assert.equal(attempts,0);
console.log(JSON.stringify(outcome));
}catch{
  console.error('Synthetic fixture failed during '+stage);
  process.exitCode=1;
}finally{Date.now=clock;fs.rmSync(work,{recursive:true,force:true});}
