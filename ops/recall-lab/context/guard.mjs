// Offline companion to the existing source guard. Never mint credentials here.
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { conflict } from './scope.mjs';

const { projectionValid, sourceRef, readSource } = await import(
  pathToFileURL(resolve(process.argv[2], 'src/living-memory/fact-source.js')));
const queries = new WeakMap();
const fail = reason => ({ ok:false, reason });
// Bound both CPU and memory. Only same-speaker history counts towards this limit.
const page = 64, budget = 512;
function neighbours(db) {
  if (!queries.has(db)) {
    const sql = 'SELECT id,ts,mid,reply FROM messages WHERE chat_key=? AND sender_id=? AND self=0 ' +
      "AND event_kind='message' AND state IN ('acked','pending','leased','deferred') AND ";
    queries.set(db, [
      db.prepare(sql+'id<? ORDER BY id DESC LIMIT ?'),
      db.prepare(sql+'id>? ORDER BY id ASC LIMIT ?')
    ]);
  }
  return queries.get(db);
}

function inspect(store,key,ref) {
  const claim = readSource(store,ref);
  if (!claim) return 'source';
  const [pre,post] = neighbours(store.db);
  const get = (stmt,back) => {
    const evidence=[];
    let cursor=ref.id;
    for(let seen=0;;) {
      const rows=stmt.all(key,ref.senderId,cursor,page);
      for(const row of rows) {
        cursor=row.id;
        if(back && ref.ts-row.ts>30*60*1000) return evidence.reverse();
        if(++seen>budget) return null;
        if((back && row.ts>ref.ts)||(!back && row.ts<ref.ts))return null;
        const witness=sourceRef(store,key,row);
        if(!witness) continue;
        const text=readSource(store,witness,{acked:false});
        if(!text) continue;
        const reply=row.reply && JSON.parse(row.reply);
        const target=reply?.messageId==null?null:String(reply.messageId);
        evidence.push({text,target});
      }
      if(rows.length<page) break;
    }
    return back ? evidence.reverse():evidence;
  };
  const prior=get(pre,true),later=get(post,false);
  if(!prior||!later) return 'budget';
  return conflict(claim,prior,later,ref.mid);
}
export function checkContext(store,key,refs) {
  try {
    if(!Array.isArray(refs)||!refs.length||!projectionValid(store,key,refs)) return fail('source');
    for(const ref of refs) {
      const reason=inspect(store,key,ref);
      if(reason) return fail(reason);
    }
    return {ok:true,reason:'clear'};
  } catch {return fail('unavailable');}
}
