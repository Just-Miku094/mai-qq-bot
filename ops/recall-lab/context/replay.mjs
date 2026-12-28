// Supplied cards are selected before evaluation. Only projection and two
// asynchronous safety boundaries are measured, never model generation.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { regression, challenge } from './examples.mjs';

process.umask(0o077);
const app=resolve(process.argv[2]);
const kind=process.argv[3];
const reverse=process.argv.includes('--reverse');
const load=name=>import(pathToFileURL(join(app,'src',name+'.js')));
const clean=(s,n)=>String(s??'').trim().replace(/\s+/gu,' ').slice(0,n);
function blind() {
  const bytes=readFileSync(process.argv[4]);
  assert.equal(createHash('sha256').update(bytes).digest('hex'),process.argv[5]);
  const tests=JSON.parse(bytes);
  assert(Array.isArray(tests)&&tests.length>0);
  for(const item of tests) {
    assert(['group','private'].includes(item.scope));
    assert(['frame','correction','attribution','scope','other'].includes(item.family));
    let p=0;
    assert(!item.recall && item.rows.length<900);
    item.rows.forEach(({by,text,phase=0,replyTo},i)=>{
      assert(['a','b','c','bot'].includes(by)&&typeof text==='string'&&text.length<=1000);
      assert(item.scope==='group'||['a','bot'].includes(by));
      assert(Number.isInteger(phase)&&phase>=p&&phase<=3);
      if(replyTo!=null)assert(Number.isInteger(replyTo)&&replyTo>=0&&replyTo<i);
      p=phase;
    });
    assert(item.facts.length&&new Set(item.facts.map(x=>x.at)).size===item.facts.length);
    for(const {at,ok} of item.facts) {
      assert(Number.isInteger(at)&&item.rows[at]?.by==='a'&&!(item.rows[at].phase));
      assert.equal(typeof ok,'boolean');
    }
  }
  return tests.map(({scope,family,rows,facts})=>({scope,family,rows,facts}));
}
const tests=kind==='regression'?regression():kind==='challenge'?challenge():kind==='blind'?blind():null;
assert(tests?.length);
const dir=mkdtempSync(join(tmpdir(),'stage-replay-'));
process.env.QQ_AGENT_DATA_DIR=dir;
const totals={};
const init=()=>({cases:0,multi:0,facts:0,exact104:0,exact109:0,positive:0,negative:0,
  baseRetained:0,baseBlocked:0,kept:0,blocked:0,benefit:0,loss:0,atProjection:0,atRequest:0,atSend:0});
const result={totals:init(),group:init(),private:init(),families:totals,reasons:{}};
const verdicts=[];
function score(test, observations, index) {
  const {scope,family,facts}=test;
  const bins=[result.totals,result[scope],totals[family]??=init()];
  for(const s of bins) {
    s.cases++;
    s.multi+=+(facts.length>1);
    s.exact104+=+facts.every((v,i)=>observations[i].base===v.ok);
    s.exact109+=+facts.every((v,i)=>observations[i].allowed===v.ok);
  }
  for(const [i,{ok}] of facts.entries()) {
    const {base,allowed,stage,reason}=observations[i];
    assert(!allowed||base);
    result.reasons[reason]=(result.reasons[reason]||0)+1;
    verdicts.push([index,i,base,allowed,stage,reason]);
    for(const s of bins) {
      s.facts++;
      if(ok) {s.positive++;s.baseRetained+=+base;s.kept+=+allowed;s.loss+=+(base&&!allowed);}
      else {s.negative++;s.baseBlocked+=+!base;s.blocked+=+!allowed;s.benefit+=+(base&&!allowed);}
      if(!allowed)s[stage]++;
    }
  }
}
try {
  const {ChatStore}=await load('core/store');
  const {captureStatement,prepareCapture,storeCapturedCard}=await load('living-memory/fact-capture');
  const {LivingMemoryService}=await load('living-memory/service');
  const {cardProjector,projectionCollector}=await load('living-memory/fact-projection');
  const {markRecalled}=await load('console/recall-sync');
  const {withProjectionRequest}=await load('core/projection-guard');
  const {createDeliveryGuard}=await load('core/delivery-guard');
  const {checkContext}=await import('./guard.mjs');
  const store=new ChatStore(0,{dataDir:dir});
  const service=new LivingMemoryService({file:join(dir,'cards.db'),embedder:{ready:()=>false}});
  try {
    for(const index of (reverse?[...tests.keys()].reverse():[...tests.keys()])) {
      const test=tests[index], {scope,rows,facts}=test;
      const start=Date.now()-60000, id=String(400+index);
      const key=scope+':'+id;
      const owner={senderName:'青雀',senderId:id};
      const who={a:owner,b:{senderName:'青雀',senderId:'23'},c:{senderName:'墨竹',senderId:'37'},bot:{senderName:'机器人',senderId:'self'}};
      const source=[],obs=[],entries=[];
      const post=phase=>rows.forEach(({by,text,phase:p=0,replyTo},j)=>{
        if(p!==phase)return;
        const reply=replyTo==null?undefined:{...who[rows[replyTo].by],messageId:source[replyTo].mid,
          self:rows[replyTo].by==='bot',text:rows[replyTo].text};
        const msg={...who[by],ts:start+phase*1000+j,mid:(index+1)*1000+j+1,text,reply};
        source[j]=by==='bot'?store.appendSelf(key,msg):store.appendIncoming(key,msg,{recordOnly:true});
      });
      post(0);
      for(const {at} of facts) {
        const line=captureStatement(store,key,source[at],clean);
        const {refs}=prepareCapture(store,[{turnId:'example',lines:line?[line]:[]}],4096);
        const text=source[at].text;
        const card=!refs.length?null:await storeCapturedCard(service,{
          scopeKey:key,type:'preference',participants:[owner.senderName],summary:text,content:text,
          source:{createdAt:start+900}
        },{messageStore:store,sourceRefs:refs});
        entries.push({card,text});
      }
      post(1);
      if(test.recall) markRecalled(store,key,source[facts[0].at].mid);
      // A real current, ordinary question is not a new claim or correction.
      const q=store.appendIncoming(key,{...owner,ts:start+1999,mid:(index+1)*1000+990,
        text:'我之前提过自己喜欢什么？'},{recordOnly:true});
      const projector=cardProjector({store:service.store,messages:store,dataDir:dir,chatKey:key,cfg:{},q});
      const close=(o,stage,reason,old=false)=>{
        if(old)o.base=false;
        if(o.allowed)Object.assign(o,{allowed:false,stage,reason});
      };
      for(const {card,text} of entries) {
        const item=card&&projector(card),collect=projectionCollector();
        if(item) collect.add(item,false);
        const view=collect.finish({text:item?.summary||'',entries:collect.entries},store,key);
        assert(!view.evidenceMids && !JSON.stringify(view).includes('projectionRefs'));
        const refs=view.projectionRefs;
        const o={base:true,allowed:true,stage:null,reason:'clear',refs};
        if(view.text!==text||!refs?.length) close(o,'atProjection','original',true);
        else {
          const v=checkContext(store,key,refs);
          if(!v.ok)close(o,'atProjection',v.reason);
        }
        obs.push(o);
      }
      await Promise.resolve();post(2);
      for(const o of obs) if(o.base) {
        try {
          // Independent control and veto use the same immutable attachment.
          await withProjectionRequest({store,chatKey:key,refs:o.refs},async ({beforeRequest})=>{
            beforeRequest();
            if(o.allowed) {
              const v=checkContext(store,key,o.refs);
              if(!v.ok) close(o,'atRequest',v.reason);
            }
          });
        } catch(e) {if(e.code!=='DELIVERY_CANCELLED')throw e;close(o,'atRequest','original',true);}
      }
      await Promise.resolve();post(3);
      for(const o of obs) if(o.base) {
        const d=createDeliveryGuard({store,chatKey:key,projectionRefs:o.refs,midRunGuard:{beforeDelivery:()=>true}});
        if(!d.beforeDelivery())close(o,'atSend','original',true);
        else if(o.allowed) {
          const v=checkContext(store,key,o.refs);
          if(!v.ok)close(o,'atSend',v.reason);
        }
      }
      score(test,obs,index);
    }
  } finally { service.close();store.close(); }
  verdicts.sort((a,b)=>a[0]-b[0]||a[1]-b[1]);
  result.consistency=createHash('sha256').update(JSON.stringify(verdicts)).digest('hex');
  if(kind==='regression') {
    const t=result.totals;
    assert(t.cases===62&&t.baseRetained===6&&t.baseBlocked===4&&t.negative===56);
  }
  console.log(JSON.stringify(result));
} finally { rmSync(dir,{recursive:true,force:true}); }
