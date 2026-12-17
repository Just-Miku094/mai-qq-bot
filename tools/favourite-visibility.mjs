// Inputs come from a trusted local operator. No requests, downloads or writes.
import { pathToFileURL } from 'node:url';
import { check,digest,fingerprint,id } from '../src/foundation.mjs';

function requireList(condition) {
  check(condition,'Invalid sticker visibility source');
}

function resources(rows,max) {
  requireList(Array.isArray(rows) && rows.length<=max);
  const map=new Map();
  for(const row of rows){
    const ref=row?.resId;
    requireList(typeof ref==='string' && ref.length>0 && ref.length<=128 && !map.has(ref));
    map.set(ref,row);
  }
  return map;
}

// Normalize exactly the same fields as the legacy migration, without returning their content.
export function stickerLabel(row) {
  const label=row.localNote||row.desc;
  const tags=Array.isArray(row.tags)?row.tags.map(String):[];
  return fingerprint([typeof label==='string'?label:'',tags]);
}

export function favouriteVisibility({selfId,online,checkedAt,catalogue,favourites}) {
  const account=id(selfId);
  requireList(online===true && account.length>=5 && Number.isSafeInteger(checkedAt) && checkedAt>0);
  const current=resources(favourites,500);
  const items=[];
  requireList(Array.isArray(catalogue) && catalogue.length<=10000);
  const known=resources(catalogue.filter(x=>x?.source==='qq'),10000);
  for(const [ref,r] of known){
    if(r.id!==ref || r.hidden!==false || (r.missCount!==undefined && r.missCount!==0)) continue;
    const match=/^([1-9]\d{4,19})_0_0_0_([A-F0-9]{32})_0_0$/.exec(ref);
    if(!match || match[1]!==account) continue;
    const s=current.get(ref);
    const url='https://p.qpic.cn/qq_expression/'+account+'/'+ref+'/0';
    if(s?.emoji_id!==ref || r.url!==url || s.url!==url || typeof s.md5!=='string' ||
      !/^[a-fA-F0-9]{32}$/.test(s.md5) || s.md5.toUpperCase()!==match[2]) continue;
    items.push({key:digest(ref),edited:r.metadataEdited===true,label:stickerLabel(r)});
  }
  return {format:1,account:digest(account),checkedAt,items};
}

// Pipe only to private storage. The output contains sensitive pseudonymous references.
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  try {
    requireList(process.argv.length===2 && !process.stdout.isTTY);
    const parts=[];
    let size=0;
    for await(const part of process.stdin){
      requireList((size+=part.length)<=8*1024*1024);
      parts.push(part);
    }
    const input=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(parts));
    process.stdout.write(JSON.stringify(favouriteVisibility(JSON.parse(input)))+'\n');
  } catch {
    console.error('Invalid visibility source. No receipt produced.');
    process.exitCode=1;
  }
}
