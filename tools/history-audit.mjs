// Compare a sealed snapshot to local OneBot metadata. No chat text, retrieval, import or replay.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { check,DAY,id,masked,scope } from '../src/foundation.mjs';
import { exclusions,open,property } from '../src/storage.mjs';
import { permitted,policy } from '../src/policy.mjs';
import { messageId } from '../src/ports/onebot.mjs';
import { verifyPreview } from './verify.mjs';
import { fileHash } from './receipt.mjs';

const valid=ok=>check(ok,'Invalid history metadata');
const exact=(obj,keys)=>obj&&typeof obj==='object'&&!Array.isArray(obj)&&Object.keys(obj).sort().join(' ')===keys;
const interval=1800_000;
const ms=t=>Number.isSafeInteger(t)&&t>0&&t%1000===0;

export function auditHistory(db,input,now=Date.now()){
  valid(db.prepare('PRAGMA query_only').get().query_only===1);
  valid(exact(input,'checkedAt selfId windows')&&Number.isSafeInteger(now)&&Number.isSafeInteger(input.checkedAt)&&
    now>=input.checkedAt&&now-input.checkedAt<=120_000&&id(input.selfId));
  const me=id(input.selfId),windows=input.windows;
  valid(Array.isArray(windows)&&windows.length>0&&windows.length<=480);
  const at=property(db,'at');
  valid(Number.isSafeInteger(at)&&at>0&&at<=input.checkedAt);
  const end=Math.floor(at/1000)*1000;
  const p=policy(property(db,'policy')),periods=exclusions(db);
  valid(!db.prepare("SELECT 1 FROM entries WHERE mine=1 AND sender NOT IN ('self','',?) LIMIT 1").get(me));
  const known=new Map(),seen=new Map();
  const counts={rooms:0,windows:windows.length,full:0,rows:0,matched:0,sourceOnly:0,localOnly:0,
    skipped:0,duplicates:0,conflicts:0};
  const retracted=db.prepare('SELECT 1 FROM retractions WHERE room=? AND upstream=?');
  const lookup=db.prepare('SELECT sender,mine,hidden,happened,kind FROM entries WHERE room=? AND upstream=? LIMIT 2');
  const local=db.prepare("SELECT upstream,happened,sender FROM entries WHERE room=? AND kind='message' AND hidden=0 "+
    "AND mine=0 AND happened>=? AND happened<? AND upstream IS NOT NULL");
  for(const w of windows){
    valid(exact(w,'from room rows until'));
    const {room,from,until,rows}=w;
    const s=scope(room);
    valid(s?.kind==='group'&&p.groupAllow.includes(s.id)&&!p.groupDeny.includes(s.id)&&
      ms(from)&&ms(until)&&from<until&&until<=end&&from>=end-DAY&&until-from<=interval&&
      Array.isArray(rows)&&rows.length<=100);
    const prior=known.get(room)??[];
    valid(!prior.some(([a,b])=>from<b&&until>a));
    prior.push([from,until]);
    known.set(room,prior);
    if(rows.length===100)counts.full++;
    const page=new Map();
    for(const r of rows){
      valid(exact(r,'at group id selfId sender visible')&&id(r.group)===s.id&&id(r.selfId)===me&&ms(r.at)&&r.at>=from&&
        r.at<until&&messageId(r.id)&&id(r.sender)&&typeof r.visible==='boolean');
      counts.rows++;
      const key=messageId(r.id),sender=id(r.sender);
      const mark=JSON.stringify([sender,r.at,r.visible]);
      const ref=room+'/'+key;
      page.set(key,mark);
      if(seen.has(ref)){
        if(seen.get(ref)!==mark)counts.conflicts++;
        else counts.duplicates++;
        continue;
      }
      seen.set(ref,mark);
      if(!r.visible||sender===me||masked(r.at,periods)||!permitted(p,room,sender)||retracted.get(room,key)){
        counts.skipped++;continue;
      }
      const [row,extra]=lookup.all(room,key);
      if(!row)counts.sourceOnly++;
      else if(row.hidden||row.kind==='recalled')counts.skipped++;
      else if(extra||row.mine||row.kind!=='message'||row.sender!==sender||Math.abs(row.happened-r.at)>5000)counts.conflicts++;
      else counts.matched++;
    }
    // Never infer absence from a saturated page.
    if(rows.length<100)for(const r of local.iterate(room,from,until)){
      if(messageId(r.upstream)&&!page.has(r.upstream)&&permitted(p,room,r.sender)&&!masked(r.happened,periods)&&
        !retracted.get(room,r.upstream))counts.localOnly++;
    }
  }
  counts.rooms=known.size;
  return counts;
}

export function auditSnapshot(folder,input,now=Date.now()){
  const path=join(folder,'stardust.sqlite');
  const before=fileHash(path);
  verifyPreview(folder,{statisticsOnly:true});
  const db=open(path,{readOnly:true});
  try{
    const report=auditHistory(db,input,now);
    valid(fileHash(path)===before);
    return report;
  }finally{db.close();}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{
    valid(process.argv.length===3&&!process.stdin.isTTY);
    const chunks=[];let size=0;
    for await(const b of process.stdin){valid((size+=b.length)<=4*1024*1024);chunks.push(b);}
    const raw=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks));
    console.log(JSON.stringify(auditSnapshot(process.argv[2],JSON.parse(raw))));
  }catch{console.error('History audit failed. Nothing was imported.');process.exitCode=1;}
}
