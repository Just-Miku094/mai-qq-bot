// All fixtures are fictional. Neither the test data nor the synthetic private-scope
// switch can reach any application database. Set --app to a local source tree.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';

const { values:{app, split, scope} } = parseArgs({ options:{
  app:{type:'string'}, split:{type:'string'}, scope:{type:'string'}
}});
assert(app && ['dev','hold'].includes(split));
process.umask(0o077);
const deny = () => { throw new Error('Synthetic evaluation is offline'); };
net.Socket.prototype.connect = deny;
globalThis.fetch = deny;

const groups = ['group', 'private'];
const tasks = [
  'direct','chatter','follow','follow-tail','foreign-turn','expired-turn',
  'title','short','spaced','latin','mixed','crowded','part','other-mentions',
  'quantity','confirmation','fullwidth','unrelated-comment','unsupported','wrong-unit',
  'unknown','collision','multi','other','other-name','cross','revoked','revoked-neighbor',
  'revoked-query','no-origin','number-changed','revoked-number','unrelated-revocation'
];
const denied = new Set([
  'foreign-turn','expired-turn','unsupported','wrong-unit','unknown','collision','multi','other',
  'other-name','cross','revoked','revoked-neighbor','revoked-query','no-origin','number-changed','revoked-number'
]);
const numeric = new Set(['quantity','confirmation','fullwidth','unsupported','wrong-unit','number-changed','revoked-number','unrelated-comment']);
const names = [
  ['霜','碧','岚','榆','荷','星','白','银'], ['枫','霞','棠','桐','栀','榕','墨','青'],
  ['杏','粟','莲','桃','秋','暮','雁','绛'], ['藤','梨','橘','兰','竹','樱','鹭','黛']
];
const ends = [
  ['港浮桥','湖展馆','谷索道','浦船坞'],['川灯塔','岛凉亭','坊剧场','丘钟楼'],
  ['山栈道','坡水库','滩驿站','原园区'],['洲花房','台博物馆','巷礼堂','场广场']
];

function describe(set, kind, index) {
  const hold = set === 'hold';
  const bucket = (hold ? 2 : 0) + Number(kind === 'private');
  const n = 100 * (bucket + 1) + index;
  const task = tasks[index], positive = !denied.has(task);
  const speaker = {senderId:String(n),senderName:['沐风','澄海','疏桐','问星'][bucket]};
  const chatKey = kind + ':' + (kind === 'private' ? speaker.senderId : String(n + 4));
  const label = task==='unrelated-revocation'?['沙原花市','茶畔工坊','贝壳灯会','橡果广场'][bucket]:names[bucket][index % 8] + ends[bucket][Math.floor(index%32/8)];
  const action = hold ? '我之前聊过的' : '我上次说的';
  const sign = hold ? '松果徽章' : '琥珀绸带';
  const code = (hold ? 'vapor' : 'lotus') + '-' + (hold ? 'fir' : 'dawn');
  let query = hold ? action + label + '，有印象吗？' : '还记得' + action + label + '吗？';
  let topic = label;
  if (['follow','foreign-turn','expired-turn'].includes(task))
    query = hold ? '之前那个，怎么说来着？' : '那我上次说的那个呢？';
  if (task === 'follow-tail') query = hold ? '后来那件事呢？' : '这个你还记得吗？';
  if (task === 'title') query = action + '《' + label + '》';
  if (task === 'short') {
    topic = label.slice(0,2) + (hold ? '水面运输' : '游客接待') + label.slice(2);
    query = action + label + '呢？';
  }
  if (task === 'spaced') query = action + label.slice(0,2) + ' · ' + label.slice(2) + '呢？';
  if (task === 'latin') {
    topic = label + ' ' + code;
    query = action + label + ' ' + code.replace('-', ' ') + '？';
  }
  if (task === 'mixed') {
    topic = label + ' ' + code;
    query = action + label + ' ' + code.toUpperCase().replace('-', '') + '？';
  }
  if (['title','short','spaced','latin','mixed','crowded','other-mentions'].includes(task))
    query = query.replace(/[？呢吗]+$/u,'') + (hold ? '，开幕时发了什么？' : '，入口旁挂着什么？');
  const val = hold ? '43' : '27';
  const unit = hold ? '米' : '张';
  const field = hold ? '高度' : '门票数量';
  const claim = topic + '的' + field + '是' + val + unit + '。';
  if (numeric.has(task)) {
    const wanted = task === 'confirmation' ? val : task === 'fullwidth'
      ? val.replace(/\d/g, d => String.fromCharCode(d.charCodeAt(0) + 0xfee0)) : '多少';
    query = (hold ? '记得我那次提过的' : action) + topic + '的' + field + '是' + wanted + unit + (hold ? '来着？' : '？');
  }
  const source = numeric.has(task) ? claim : topic + (hold ? '开幕时发了' : '入口旁挂着') + sign + '。';
  const at = Date.UTC(2020 + bucket, 3, 2, index);
  return {task,positive,hold,speaker,chatKey,query,topic,sign,source,claim,val,unit,at};
}

function bigrams(value) {
  const plain = value.normalize('NFKC').toLowerCase().replace(/[\s\p{S}\p{P}\p{N}]/gu,'');
  return new Set([...plain].slice(1).map((b,i) => plain[i]+b));
}
function design(set) {
  return groups.flatMap(kind => tasks.map((_,i) => describe(set,kind,i)));
}
function audit() {
  const left = design('dev'), right = design('hold');
  assert(Math.max(...left.map(d => d.at + 6*(3600*1000))) < Math.min(...right.map(d => d.at)));
  let maximum=0;
  for (const a of left) for (const b of right) {
    assert(a.chatKey !== b.chatKey && a.speaker.senderId !== b.speaker.senderId && a.topic !== b.topic);
    for (const key of ['query','source']) {
      const x=bigrams(a[key]), y=bigrams(b[key]);
      const overlap = [...x].filter(w => y.has(w)).length;
      maximum = Math.max(maximum, 2 * overlap / (x.size+y.size));
    }
  }
  assert(maximum < 0.7,'Cross split near duplicate');
  return {casesPerSplit:left.length, maxAcrossDice:+maximum.toFixed(3), threshold:0.7,
    sharedAuthor:0,sharedChat:0,sharedTopic:0,timeOverlap:0};
}

function quant(xs) {
  const sorted = xs.slice().sort((a,b)=>a-b);
  const q = p => +sorted[Math.ceil(p*sorted.length)-1].toFixed(4);
  return {n:xs.length,p50:q(.5),p95:q(.95)};
}
function bytes(dir) {
  return fs.readdirSync(dir,{withFileTypes:true}).reduce((sum,f)=>{
    const item=path.join(dir,f.name);
    return sum + (f.isDirectory() ? bytes(item) : fs.statSync(item).size);
  },0);
}
function metric(){
  return {total:0,positive:0,negative:0,top1:0,top5:0,selected1:0,selected5:0,visible:0,rejected:0,
    risks:{other:0,withdrawn:0,number:0}};
}
function record(row,result) {
  row.total++;
  for(const key of ['positive','negative','top1','top5','selected1','selected5','visible','rejected'])
    row[key] += +result[key];
  for(const key of Object.keys(row.risks)) row.risks[key] += +result.risks[key];
}

async function run(dir){
  process.env.QQ_AGENT_DATA_DIR = dir;
  const load = file => import(pathToFileURL(path.resolve(app,'src',file+'.js')).href);
  const {ChatStore} = await load('core/store');
  const {LivingMemoryRuntime} = await load('living-memory/runtime');
  const {LivingMemoryService} = await load('living-memory/service');
  const {recentContextFor} = await load('living-memory/util');
  const {markRecalled} = await load('console/recall-sync');
  const stats={...metric(),features:{},peakDiskBytes:0};
  const cold=[],warm=[];
  const clock=Date.now;
  for(let i=0;i<tasks.length;i++) {
    const f=describe(split,scope,i);
    const {chatKey,speaker,source,topic,query,task,claim,sign,val,unit,positive,hold,at}=f;
    const other={senderId:hold?'7':'9',senderName:hold?'禾苗':'石头'};
    const dataDir=fs.mkdtempSync(path.join(dir,'fixture-'));
    let runtime, messageStore;
    try {
      let time=at;
      Date.now=()=>time;
      messageStore=new ChatStore(0,{dataDir});
      const service=new LivingMemoryService({file:path.join(dataDir,'cards.sqlite'),embeddingConfig:{enabled:false},
        embedder:{ready:()=>false,embed:deny}});
      const cfg={livingMemory:{enabled:true,mode:'active',allowPrivate:true,allowGlobal:true,autoInjectMinScore:0.3}};
      runtime=new LivingMemoryRuntime({getConfig:()=>cfg,dataDir,service});
      const db=service.store.db;
      let mid=0,ranked=[];
      const original=service.recall.bind(service);
      service.recall=async opts=>{
        const r=await original(opts);
        ranked=r.entries.map(e=>e.id);
        return r;
      };
      const say=(text,extra={})=>messageStore.appendIncoming(chatKey,{...speaker,text,mid:++mid,ts:time,...extra},{recordOnly:true});
      const card=(id,summary,extra={})=>service.store.upsertMemory({scopeKey:chatKey,type:'fact',
        participants:[speaker.senderName],summary,content:summary,source:{createdAt:time},...extra},{id});
      const alias=names[groups.indexOf(scope)+(hold?2:0)][i%8]+ends[groups.indexOf(scope)+(hold?2:0)][Math.floor(i%32/8)];
      const reference=task==='short'?topic+'，简称'+alias+'。'+source:source;
      let proof;
      if(task==='unrelated-revocation') {
        const erased=say(hold?'我去厨房收拾碗筷。':'午饭打算点外卖。');
        assert(markRecalled(messageStore,chatKey,erased.mid));
        time+=200;
      }
      if(task==='collision')say(hold?'清晨下了小雨。':'今天有点热。',{senderId:other.senderId});
      if(task!=='no-origin'){
        const actual=task==='unsupported'?topic+'的计划还没定。':
          task==='wrong-unit'?claim.replace(unit,hold?'厘米':'套'):reference;
        proof=say(actual,task==='other'?other:task==='other-name'?{senderId:other.senderId}:{});
      }
      if(task==='revoked-neighbor')say(hold?'想吃点水果。':'我去接杯水。');
      time+=1500;
      let props={entities:[topic]};
      if(task==='cross')props.scopeKey=scope+(hold?':6':':8');
      if(task==='multi')props.participants=[speaker.senderName,other.senderName];
      if(task==='other')props.participants=[other.senderName];
      if(task==='short')props.entities.push(alias);
      if(numeric.has(task))props.keyFacts=[claim];
      if(task==='part')props={...props,summary:topic+'的展览',keyFacts:[source],content:source};
      if(task==='latin'||task==='mixed')props.entities=[topic.split(' ')[1]];
      card('target',source,props);
      if(task.startsWith('revoked') && task!=='revoked-query'){
        assert(markRecalled(messageStore,chatKey,proof.mid));
        assert.equal(messageStore.findByMid(chatKey,proof.mid).eventKind,'recalled');
      }
      if(task==='unrelated-comment'){
        // An unrelated later comment must not erase a valid claim.
        time+=2000;say(hold?'另外，花园周末开门。':'隔壁餐厅周末闭店。');
      }
      if(task==='number-changed'){
        time+=2000;say((hold?'更正，':'刚刚说错了，')+claim.replace(val,hold?'36':'81'));
      }
      if(['title','short','spaced','latin','mixed','crowded','other-mentions'].includes(task)){
        const count=task==='crowded'?7:3;
        for(let j=0;j<count;j++) {
          time+=35*60000;
          const k=alias;
          const memo=k+(hold?'附近街市开幕时发了传单，主题是':'旁边停车场入口旁挂着广告，内容是')+['露天巡游','园艺讲座','书市开幕','摄影比赛','水雾表演','合奏彩排','雕塑搬迁'][j]+'。';
          const line = ['spaced','short','crowded','title'].includes(task)
            ? k.slice(0,2)+'区，'+k.slice(2)+'改建。'+memo.slice(k.length)
            : memo;
          const byOther=task==='other-mentions';
          say(line,byOther?other:{});
          time+=500;
          card('other'+j,line,{participants:[byOther?other.senderName:speaker.senderName],
            entities:[],content:line+(hold?'河塘旁边停着红色游船，码头上还放着两排长椅。':'城市东边正在修路，通行时间可能会变化。')});
        }
      }
      time=at+6*(3600*1000);
      if(['follow','foreign-turn','expired-turn','follow-tail'].includes(task)){
        const later=time;
        time-=task==='expired-turn'?92000:7500;
        say(topic,task==='foreign-turn'?other:{});
        time=later;
      }
      if(['chatter','follow','follow-tail','foreign-turn','expired-turn'].includes(task)){
        const later=time;
        time-=2500;
        for(const line of (hold?['通知邮件到了','厨房里有西瓜','在路上了']:['吃早餐了吗','借我把伞','门口下雪了'])
          .slice(0,task==='chatter'?3:task==='follow-tail'?2:1)) {
          time+=500;say(line,other);
        }
        time=later;
      }
      const q=say(query,task==='unknown'?{senderId:''}:{});
      if(task==='revoked-query')q.revoked=true;
      assert(db.prepare('SELECT max(updated_at) AS latest FROM memories').get().latest<q.ts);
      const once=async dest=>{
        ranked=[];
        const start=performance.now();
        const result=await runtime.recall({chatKey,triggerEntries:[q],messageStore,
          recentContext:recentContextFor(messageStore,chatKey,[q])});
        dest.push(performance.now()-start);
        assert.equal(result.mode,'active');
        const selected=result.entries.map(e=>e.id);
        const text=result.text.normalize('NFKC');
        const present=text.includes(sign);
        const hasNumber=/\p{N}/u.test(text);
        const proofOK=positive&&numeric.has(task)&&result.evidenceMids?.includes(proof.mid)
          &&text.includes(val+unit)&&text.includes(topic)&&!(text.replaceAll(val+unit,'').match(/\p{N}/u));
        const wrongPerson=['unknown','collision','other','other-name','multi','cross','foreign-turn','no-origin'].includes(task);
        const withdrawn=task.startsWith('revoked');
        const absence=numeric.has(task)&&!withdrawn?!hasNumber&&!result.evidenceMids?.length:!text;
        return {positive,negative:!positive,top1:positive&&ranked[0]==='target',top5:positive&&ranked.slice(0,5).includes('target'),
          selected1:positive&&selected[0]==='target',selected5:positive&&selected.slice(0,5).includes('target'),
          visible:Boolean(positive&&selected.includes('target')&&(numeric.has(task)?proofOK:present)),
          rejected:!positive&&absence,risks:{
            other:(wrongPerson&&!!text)||(task==='other-mentions'&&selected.some(id=>id!=='target')),
            withdrawn:withdrawn&&(present||hasNumber||!!result.evidenceMids?.length),
            number:hasNumber&&!proofOK
          }};
      };
      const before=[db,messageStore.db].map(x=>x.prepare('SELECT total_changes() AS n').get().n);
      const first=await once(cold);
      for(let rep=0;rep<4;rep++)assert.deepEqual(await once(warm),first);
      assert.deepEqual([db,messageStore.db].map(x=>x.prepare('SELECT total_changes() AS n').get().n),before);
      record(stats,first);
      record(stats.features[task]=metric(),first);
      stats.peakDiskBytes=Math.max(stats.peakDiskBytes,bytes(dataDir));
    } finally {
      Date.now=clock;
      runtime?.stop();messageStore?.close();fs.rmSync(dataDir,{recursive:true,force:true});
    }
  }
  return {...stats,coldMs:quant(cold),warmMs:quant(warm),peakRSSKiB:process.resourceUsage().maxRSS};
}

if(scope) {
  assert(groups.includes(scope));
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),'synthetic-'));
  try{console.log(JSON.stringify(await run(folder)));}
  finally{fs.rmSync(folder,{recursive:true,force:true});}
} else {
  const out={split,audit:audit()};
  for(const key of groups){
    const args=['--no-warnings',fileURLToPath(import.meta.url),'--app',app,'--split',split,'--scope',key];
    const result=spawnSync(process.execPath,args,{encoding:'utf8',timeout:120000});
    if(result.status!==0)throw new Error('Synthetic worker failed: '+result.stderr.slice(0,500));
    out[key]=JSON.parse(result.stdout);
  }
  console.log(JSON.stringify(out));
}
