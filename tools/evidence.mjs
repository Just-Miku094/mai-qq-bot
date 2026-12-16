// Optional archived metadata can corroborate a live, active note. There is no
// restore path for historical note bodies, withdrawn messages or deleted accounts.
import { DatabaseSync } from 'node:sqlite';
import { lstatSync,realpathSync,existsSync } from 'node:fs';
import { check,fingerprint } from '../src/foundation.mjs';

export function evidenceFrom(files=[]) {
  check(Array.isArray(files)&&files.length<=64,'Too many corroboration files');
  const evidence=new Map();
  const fingerprints=[];
  const seen=new Set();
  for(const raw of files){
    const file=realpathSync(raw);
    check(lstatSync(raw).isFile()&&!seen.has(file)&&!existsSync(file+'-wal')&&!existsSync(file+'-journal'),'Select completed, distinct database files');
    seen.add(file);
    const db=new DatabaseSync(file,{readOnly:true,allowExtension:false});
    try{
      db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY');
      check(db.prepare('PRAGMA quick_check').get().quick_check==='ok','Archive integrity');
      check(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='turns'").get(),'No source metadata');
      const entries=db.prepare('SELECT id,scope_key,created_at,session_id FROM turns ORDER BY rowid LIMIT 1000001').all();
      check(entries.length<=1_000_000,'Too many source records');
      fingerprints.push(fingerprint(entries));
      for(const item of entries) {
        const key=String(item.id);
        if(!evidence.has(key)){evidence.set(key,item);continue;}
        const prior=evidence.get(key);
        if(!prior||prior.scope_key!==item.scope_key||prior.created_at!==item.created_at||
           String(prior.session_id)!==String(item.session_id))evidence.set(key,null);
      }
    } finally{db.close();}
  }
  return {evidence,fingerprints:fingerprints.sort()};
}
