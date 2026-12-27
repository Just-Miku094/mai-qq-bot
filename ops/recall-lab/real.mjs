// Local historical replay. No account fields, raw text, paths or message IDs in stdout.
import {DatabaseSync} from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual} from 'node:util';

const fail = () => { throw new Error('Evaluation invariant'); };
const check = value => { if (!value) fail(); };
process.umask(0o077);
net.Socket.prototype.connect = fail;
globalThis.fetch = fail;
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const pct = (a,p) => a.length ? +a.slice().sort((x,y)=>x-y)[Math.ceil(a.length*p)-1].toFixed(4) : null;
const latency = a => ({n:a.length,p50:pct(a,.5),p95:pct(a,.95)});
const norm = s => String(s).normalize('NFKC').toLowerCase().replace(/[\s\p{P}]/gu, '');
const numbers = s => String(s).normalize('NFKC').match(/\p{N}+(?:[.]\p{N}+)?/gu) || [];
const base = () => ({n:0,top1:0,top5:0,selected:0,visible:0,novelVisible:0,anyPrompt:0,
  anchored:0,unjudged:0,weak:0,reply:0,sourceMismatch:0,recalledWindow:0,unverifiedNumber:0});
function guard(file) {
  const s=fs.lstatSync(file);
  check(s.isFile() && (s.mode & 0o077)===0 && s.nlink===1 && fs.realpathSync(file)===file);
  return file;
}
function open(file,table,filter) {
  const db = new DatabaseSync(guard(file), {readOnly:true});
  try {
    db.exec('PRAGMA temp_store=MEMORY;PRAGMA trusted_schema=OFF;');
    check(db.prepare('SELECT type FROM sqlite_schema WHERE name=?').get(table)?.type==='table');
    db.exec('CREATE TEMP VIEW '+table+' AS SELECT * FROM main.'+table+' WHERE '+filter+';PRAGMA query_only=ON;');
    check(db.prepare('PRAGMA query_only').get().query_only===1);
    return db;
  } catch { db.close(); fail(); }
}
const add=(target,x)=>{for(const k of Object.keys(target)) target[k]+=Number(x[k]||0);};
const readPath=(dir,name)=>guard(path.join(dir,name));
async function main() {
  const [, ,app,policy,input,split,part]=process.argv;
  check(['dev','holdout'].includes(split) && ['cases','unlabeled'].includes(part));
  const root=fs.realpathSync(input), configDir=fs.realpathSync(policy);
  for(const dir of [root,configDir]) check(!(fs.statSync(dir).mode&0o077));
  const config=json(readPath(configDir,'config.json'));
  check(config.livingMemory.enabled && config.livingMemory.mode==='active');
  readPath(configDir,'history-exclusions.json');
  const load = f => import(pathToFileURL(path.resolve(app,'src',f+'.js')));
  const {LivingMemoryRuntime} = await load('living-memory/runtime');
  const {LivingMemoryService} = await load('living-memory/service');
  const {LivingMemoryStore} = await load('living-memory/store');
  const {ChatStore} = await load('core/store');
  const {entry}=await load('core/store-message');
  const {recentContextFor}=await load('living-memory/util');
  const {readHistoryExclusions, isExcludedHistoryTime}=await load('core/history-exclusions');
  const exclusions=readHistoryExclusions(configDir);
  const cases=json(readPath(root,part+'.json')).filter(c=>c.split===split);
  const out={split,part,group:base(),private:base(),ratings:{reply:base(),weak:base(),unlabeled:base()},features:{},diskBytes:0,indexBytes:0};
  const cold=[],warm=[],opening=[],clock=Date.now;
  const cardFile=readPath(root,'living-memory.sqlite'),msgFile=readPath(root,'messages.sqlite');
  out.diskBytes=fs.statSync(cardFile).size+fs.statSync(msgFile).size;
  const checks=[];
  for(const c of cases){
    check(['group','private'].includes(c.kind)&&c.chatKey.startsWith(c.kind+':'));
    check(c.ts>0 && Number.isSafeInteger(c.ts) && c.id>0 && Number.isSafeInteger(c.id));
    check(!isExcludedHistoryTime(exclusions,c.ts) && Array.isArray(c.pool));
    check(Array.isArray(c.expected) && c.expected.every(id=>c.pool.includes(id)));
    check(part==='unlabeled' ? c.label==='unlabeled' : c.expected.length && ['weak','reply'].includes(c.label));
    const start=performance.now();
    const msgs=open(msgFile,'messages','chat_key=chat_scope() AND id<query_id() AND ts<query_time()');
    const mem=open(cardFile,'memories',"scope_key=chat_scope() AND status='active' AND updated_at<query_time() AND created_at<query_time() AND available(id)=1");
    try {
      const pool=new Set(c.pool);
      for(const db of [msgs,mem]){
        db.function('query_time',{deterministic:true},()=>c.ts);
        db.function('chat_scope',{deterministic:true},()=>c.chatKey);
      }
      msgs.function('query_id',{deterministic:true},()=>c.id);
      mem.function('available',{deterministic:true},id=>Number(pool.has(id)));
      Date.now=()=>c.ts;
      const q=entry(msgs.prepare('SELECT * FROM main.messages WHERE chat_key=? AND id=?').get(c.chatKey,c.id));
      check(q && !q.self && q.ts===c.ts && q.text===c.text && q.senderId===c.senderId && q.eventKind==='message');
      check(msgs.prepare('SELECT count(*) n FROM messages WHERE ts>=? OR id>=?').get(c.ts,c.id).n===0);
      const allowed=mem.prepare('SELECT id,source_json,expires_at FROM memories').all();
      check(allowed.length===pool.size);
      for(const row of allowed){
        const ts=JSON.parse(row.source_json)?.createdAt;
        check(ts>0 && ts<c.ts && (!row.expires_at || row.expires_at>c.ts));
      }
      const messageStore=Object.assign(Object.create(ChatStore.prototype),{db:msgs});
      const store=Object.assign(Object.create(LivingMemoryStore.prototype),{db:mem});
      const service=new LivingMemoryService({store,embeddingConfig:{enabled:false},embedder:{ready:()=>false,embed:fail}});
      let ranked=[];
      const actual=service.recall.bind(service);
      service.recall=async opts=>{
        const result=await actual(opts);
        check(result.mode==='lexical' && !result.vectorError);
        ranked=result.entries.map(item=>item.id);
        check(ranked.every(id=>pool.has(id)));
        return result;
      };
      const runtime=new LivingMemoryRuntime({service,getConfig:()=>config,dataDir:configDir});
      opening.push(performance.now()-start);
      const once=async times=>{
        ranked=[];
        const t0=performance.now();
        const prior=recentContextFor({recent:()=>c.context.map(item=>{
          const row=messageStore.getMessage(c.chatKey,item.id);
          check(row && row.id<q.id && row.ts<q.ts && row.ts===item.ts && row.text===item.text &&
            !isExcludedHistoryTime(exclusions,row.ts) && row.eventKind==='message' && row.read);
          return row;
        })},c.chatKey,[q]);
        const result=await runtime.recall({chatKey:c.chatKey,triggerEntries:[q],recentContext:prior,messageStore});
        times.push(performance.now()-t0);
        check(['active','low-signal-query','empty-query','disabled'].includes(result.mode));
        const rows=[...result.text.matchAll(/<memory [^>]*>(.*?)<\/memory>/gs)].map(m=>m[1]);
        check(rows.length<=result.entries.length && (!result.text || rows.length));
        const matches=id=>c.expected.includes(id);
        const marks=(c.anchors||[]).map(norm).filter(Boolean);
        const visible=[],proof=new Set(),raw=[];
        for(const mid of result.evidenceMids||[]){
          const row=messageStore.findByMid(c.chatKey,mid);
          if(row && row.eventKind==='message' && row.read && !row.self && row.senderId===q.senderId &&
            !isExcludedHistoryTime(exclusions,row.ts)) for(const n of numbers(row.text))proof.add(n);
        }
        let mismatch=false,revocation=false,unverified=false;
        for(const [i,line] of rows.entries()){
          const item=result.entries[i];
          check(pool.has(item.id));
          if(matches(item.id)) {
            raw.push(item.id);
            for(const m of marks) if(norm(line.replace(/^[^｜]*｜/u,'' )).includes(m))visible.push(m);
          }
          if(item.retrieval?.attribution==='speaker'){
            const end=item.source?.createdAt || store.getMemory(item.id)?.source?.createdAt;
            const sources=msgs.prepare('SELECT sender_id, sender_name, event_kind, state FROM messages WHERE self=0 AND ts BETWEEN ? AND ?').all(end-1800000,end);
            if(!sources.some(r=>r.sender_id===q.senderId && r.sender_name===q.senderName && r.event_kind==='message' && r.state==='acked') ||
              sources.some(r=>r.sender_name===q.senderName && r.sender_id!==q.senderId))mismatch=true;
            if(sources.some(r=>r.sender_id===q.senderId && r.event_kind==='recalled'))revocation=true;
          }
          if(numbers(line).some(n=>!proof.has(n)))unverified=true;
        }
        return {n:1,top1:matches(ranked[0]),top5:ranked.slice(0,5).some(matches),
          selected:result.entries.some(e=>matches(e.id)),visible:visible.length>0,
          novelVisible:visible.some(m=>!norm(q.text).includes(m)),anyPrompt:!!rows.length,anchored:!!marks.length,
          unjudged:!c.expected.length,weak:c.label==='weak',reply:c.label==='reply',
          sourceMismatch:mismatch,recalledWindow:revocation,unverifiedNumber:unverified,
          rank:ranked,selectedIds:raw,projection:result.text};
      };
      const first=await once(cold);
      for(let j=0;j<5;j++)check(isDeepStrictEqual(first,await once(warm)));
      add(out[c.kind],first);
      add(out.ratings[c.label],first);
      for(const name of c.features||[]){
        check(/^[a-z][a-zA-Z_-]{0,35}$/.test(name)&&!Object.hasOwn(Object.prototype,name));
        add(out.features[name]??=base(),first);
      }
      checks.push([first.top1,first.top5,first.selected,first.visible,first.novelVisible,first.anyPrompt,
        first.sourceMismatch,first.recalledWindow,first.unverifiedNumber]);
      for(const db of [msgs,mem]) check(db.prepare('SELECT total_changes() AS n').get().n===0);
    }finally{Date.now=clock;mem.close();msgs.close();}
  }
  out.coldMs=latency(cold);out.warmMs=latency(warm);out.setupMs=latency(opening);
  out.peakRSSKiB=process.resourceUsage().maxRSS;
  // Case outcomes stay local. No message text or identifiers are written.
  if(process.env.REPLAY_PRIVATE_FLAGS==='1')out.flags=checks;
  console.log(JSON.stringify(out));
}
main().catch(error=>{
  const line=error.stack?.match(/real\.mjs:(\d+)/)?.[1];
  console.error('Offline replay refused at invariant',line||'setup');
  process.exitCode=1;
});
