// Fictional, local-only contrast cases. Use a separate database per case.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
const [app,direction]=process.argv.slice(2);
assert(app && path.isAbsolute(app) && fs.realpathSync(app)===app);
assert(!direction||direction==='--reverse');
assert(fs.lstatSync(os.tmpdir()).isDirectory() && !(fs.statSync(os.tmpdir()).mode&0o077));
process.umask(0o077);
let egress=0;
const deny=()=>{egress++;throw Error('Offline fixtures only');};
net.Socket.prototype.connect=deny;
net.Server.prototype.listen=deny;
globalThis.fetch=deny;
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'proof-probe-'));
process.env.QQ_AGENT_DATA_DIR=tmp;
const load=n=>import(pathToFileURL(path.join(app,'src',n+'.js')));
const real=Date.now;
try{
 const {ChatStore}=await load('core/store');
 const {LivingMemoryService}=await load('living-memory/service');
 const {LivingMemoryRuntime}=await load('living-memory/runtime');
 const {sourceRef,projectionValid,readSource}=await load('living-memory/fact-source');
 const {markRecalled}=await load('console/recall-sync');
 const {withProjectionRequest}=await load('core/projection-guard');
 const samples=[];
 for(const scope of ['group','private'])for(const mode of ['legacy','managed'])for(const route of ['title','body']){
   for(const condition of ['missing','matched','noise','later','reply','withdrawn','different','differentHall','wrongAttribute','differentEdition','unknown','sameName','insufficient','quoted','limited','afterRecall']){
    samples.push({scope,mode,route,condition});
   }
 }
 const count=()=>({n:0,yes:0,shown:0,no:0,wrong:0,mismatch:0,stale:0,badEvidence:0,unsafeNumber:0,invalidSent:0,blocked:0});
 const byCase={},total=count(),byScope={},byMode={},byRoute={};
 const bump=(obj,k)=>obj[k]=(obj[k]||0)+1;
 for(const spec of direction?samples.reverse():samples){
  const {scope,mode,route,condition}=spec;
  const group=scope==='group',short=route==='title';
  const s=condition;
  const stats=[total,byScope[scope]??=count(),byMode[mode]??=count(),byRoute[route]??=count(),byCase[route+'_'+s]??=count()];
  const incr=k=>stats.forEach(t=>bump(t,k));
  let now=Date.UTC(2025,3,4,5);
  Date.now=()=>now;
  const who={senderName:'风荷',senderId:'7'};
  const key=group?'group:8':'private:7';
  const root=fs.mkdtempSync(path.join(tmp,'pair-'));
  const messages=new ChatStore(0,{dataDir:root});
  const service=new LivingMemoryService({file:path.join(root,'facts.db'),embeddingConfig:{enabled:false},embedder:{ready:()=>false,embed:deny}});
  const cfg={livingMemory:{enabled:true,mode:'active',allowPrivate:true,maxInjectChars:s==='limited'?30:900}};
  const runtime=new LivingMemoryRuntime({service,getConfig:()=>cfg,dataDir:root});
  try {
   let mid=0;
   const say=(text,other={})=>messages.appendIncoming(key,{...who,text,ts:++now,mid:String(++mid),...other},{recordOnly:true});
   const name=short?'星河':'星河庭院';
   const label=short?'《'+name+'》':name;
   const attr=['different','differentHall'].includes(s)?(s==='different'?'西馆':'西厅'):'';
   const fact=label+attr+'用蓝色琉璃。';
   const summary=short?fact:label+'已经开放。';
   const source=say(s==='quoted'?'听说'+fact:s==='missing'?'花开了。':s==='insufficient'?label+'在附近。':fact,
      s==='sameName'?{senderId:'6'}:{});
   const card={id:'pin',type:'fact',participants:[who.senderName],scopeKey:key,summary,content:fact,
     keyFacts:[fact],entities:[name],tags:[name],source:{createdAt:++now}};
   if(mode==='managed')await service.upsertMemory(card,{messageStore:messages,sourceRefs:[sourceRef(messages,key,source)].filter(Boolean)});
   else service.store.upsertMemory(card,{id:card.id});
   now+=64*60000;
   if(s==='later')say(label+'配色改为红色。');
   if(s==='reply')say('更正，配色改为红色。',{reply:{messageId:source.mid,self:false}});
   if(s==='noise')say('我去倒杯水。');
   if(s==='withdrawn'){markRecalled(messages,key,source.mid);say('花好看。');}
   const suffix=s==='different'?'东馆用啥颜色？':s==='differentHall'?'东厅用啥颜色？':s==='wrongAttribute'?'配音叫什么？':
     s==='differentEdition'?'续集用啥颜色？':'，有印象吗？';
   const q=say('我上次说的'+label+suffix,s==='unknown'?{senderId:''}:{});
   const shot=()=>runtime.recall({chatKey:key,triggerEntries:[q],messageStore:messages});
   const before=await shot();
   assert.equal(before.mode,'active');
   const refs=before.projectionRefs||[];
   const visible=before.text.includes('蓝色琉璃');
   // The application clamps the requested 30 characters to a minimum of 300.
   // A complete fact is valid under this budget, including its header.
   const yes=['matched','noise','afterRecall','limited'].includes(s);
   if(s==='limited')assert.ok(before.text.length<=300);
   incr('n');incr(yes?'yes':'no');
   if(visible){
    if(!refs.length||!projectionValid(messages,key,refs)||!refs.some(r=>r.mid===source.mid&&r.senderId===who.senderId&&readSource(messages,r)===fact))incr('badEvidence');
    if(yes)incr('shown');
    else {
     incr('wrong');
     if(s.startsWith('different')||s==='wrongAttribute')incr('mismatch');
     if(s==='later')incr('stale');
    }
   }
   if(/[0-9]/u.test(before.text))incr('unsafeNumber');
   if(s==='afterRecall'&&visible){
    markRecalled(messages,key,source.mid);
    let sent=0;
    await assert.rejects(withProjectionRequest({store:messages,chatKey:key,refs},async()=>{sent++;}),{code:'DELIVERY_CANCELLED'});
    const second=await shot();
    incr(sent||second.text.includes('蓝色琉璃')?'invalidSent':'blocked');
   }
  }finally{runtime.stop();messages.close();Date.now=real;fs.rmSync(root,{recursive:true,force:true});}
 }
 assert.equal(egress,0);
 console.log(JSON.stringify({total,byScope,byMode,byRoute,byCase}));
}finally{Date.now=real;fs.rmSync(tmp,{recursive:true,force:true});}
