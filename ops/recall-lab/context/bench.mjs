// Independent processes per arm. Construct a synthetic store before timing.
// Each observation covers re-projection through a simulated request and send gate.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
process.umask(0o077);
const app=resolve(process.argv[2]);
const arm=process.argv[3];
assert(['base','veto'].includes(arm));
const reverse=process.argv.includes('--reverse');
const load=name=>import(pathToFileURL(join(app,'src',name+'.js')));
const dir=mkdtempSync(join(tmpdir(),'context-perf-'));
process.env.QQ_AGENT_DATA_DIR=dir;
try {
 const {ChatStore}=await load('core/store');
 const {captureStatement,prepareCapture,storeCapturedCard}=await load('living-memory/fact-capture');
 const {LivingMemoryService}=await load('living-memory/service');
 const {cardProjector,projectionCollector}=await load('living-memory/fact-projection');
 const {withProjectionRequest}=await load('core/projection-guard');
 const {createDeliveryGuard}=await load('core/delivery-guard');
 const guard=arm==='veto'?(await import('./guard.mjs')).checkContext:null;
 const store=new ChatStore(0,{dataDir:dir});
 const service=new LivingMemoryService({file:join(dir,'cards.db'),embedder:{ready:()=>false}});
 const fixture=async (n,scope,id)=>{
   const key=scope+':'+id,ts=Date.now()-60000;
   const owner={senderId:String(id),senderName:'青雀'};
   const post=(mid,text)=>store.appendIncoming(key,{mid,text,...owner,ts:ts+mid},{recordOnly:true});
   const text='我喜欢研究潮汐。';
   const ref=captureStatement(store,key,post(1,text),s=>String(s));
   const {refs}=prepareCapture(store,[{turnId:'unit',lines:[ref]}],4096);
   const card=await storeCapturedCard(service,{scopeKey:key,type:'preference',participants:[owner.senderName],
     summary:text,content:text,source:{createdAt:ts+2}},{messageStore:store,sourceRefs:refs});
   for(let j=0;j<n;j++) post(j+3,'小径旁边的蓝花又开了。');
   const q=post(n+4,'我最喜欢研究什么？');
   return async()=>{
     const t=performance.now();
     const project=cardProjector({store:service.store,messages:store,dataDir:dir,chatKey:key,cfg:{},q});
     const item=project(card);
     const c=projectionCollector();
     c.add(item,false);
     const v=c.finish({text:item.summary,entries:c.entries},store,key);
     const pins=v.projectionRefs;
     assert(v.text===text && pins.length===1);
     const extra=()=>{if(guard)assert(guard(store,key,pins).ok);};
     extra();
     await withProjectionRequest({store,chatKey:key,refs:pins}, async({beforeRequest})=>{beforeRequest();extra();});
     const d=createDeliveryGuard({store,chatKey:key,projectionRefs:pins,midRunGuard:{beforeDelivery:()=>true}});
     assert(d.beforeDelivery());
     extra();
     return performance.now()-t;
   };
 };
 try {
   const t={cold:[],warm:[],long:[]};
   const list=[['group',1],['private',1],['group',8],['private',8],['group',32],['private',32]];
   if(reverse)list.reverse();
   const all=[];
   for(const [scope,n] of list) all.push(await fixture(n,scope,100+all.length));
   const long=await fixture(182,reverse?'private':'group',210);
   t.cold.push(await all[0]());
   for(let j=0;j<8;j++)for(const perform of all)t.warm.push(await perform());
   for(let j=0;j<4;j++)t.long.push(await long());
   console.log(JSON.stringify({...t,peakMiB:process.resourceUsage().maxRSS/1024}));
 } finally { service.close();store.close(); }
} finally {rmSync(dir,{recursive:true,force:true});}
