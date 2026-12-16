import { resolve, join, dirname, relative, sep, isAbsolute } from 'node:path';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, renameSync, writeFileSync, chmodSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { check, atomic, fingerprint } from '../src/foundation.mjs';
import { open } from '../src/storage.mjs';
import { imported, hasher, feed, replayTable, overview } from '../src/review.mjs';
import { convert, freeze } from './legacy.mjs';
import { refreshSearch } from '../src/search.mjs';
import { validateReport } from '../preview/shape.mjs';
import { fileHash } from './receipt.mjs';
import { evidenceFrom } from './evidence.mjs';

function sink(db) {
  const values=db.prepare('INSERT INTO checks VALUES(?,?,?,?,?)');
  return (name,source,project)=>{
    check(imported.includes(name),'Unknown destination');
    const fields=db.prepare('PRAGMA table_info('+name+')').all();
    const insert=db.prepare('INSERT INTO '+name+' VALUES('+fields.map(()=>'?').join(',')+')');
    const before=hasher();
    let n=0;
    for(const item of source) {
      const row=project(item,n);
      check(row.length===fields.length && !row.some(v=>v===undefined),'Missing field in '+name);
      feed(before,row);
      insert.run(...row);
      n++;
    }
    const after=replayTable(db,name);
    const hash=before.digest('hex');
    check(n===after.count && hash===after.hash,'Write mismatch in '+name);
    values.run(name,n,after.count,hash,after.hash);
  };
}
export async function migrate({source,life,out,at=Date.now(),evidence=[]}) {
  check(source&&out,'Expected source and new output directory');
  const root=realpathSync(source);
  const target=resolve(out);
  const parent=dirname(target);
  check(!existsSync(target),'Destination already exists');
  const protectedRoots=[root,...(life?[realpathSync(life)]:[])];
  const outside=path=>protectedRoots.every(dir=>{
    const part=relative(dir,path);
    return part==='..'||part.startsWith('..'+sep)||isAbsolute(part);
  });
  let ancestor=parent;
  while(!existsSync(ancestor) && dirname(ancestor)!==ancestor)ancestor=dirname(ancestor);
  check(outside(target)&&outside(realpathSync(ancestor)),'Do not write under production');
  mkdirSync(parent,{mode:0o700,recursive:true});
  check(outside(realpathSync(parent)),'Unsafe destination');
  const work=mkdtempSync(join(parent,'.migrating-'));
  const scratch=mkdtempSync(join(work,'.source-'));
  const file=join(work,'stardust.sqlite');
  let snapshots={},db;
  try {
    const corroboration=evidenceFrom(evidence);
    snapshots=await freeze(root,scratch);
    db=open(file,{create:true});
    const checkIndex=atomic(db,()=>{
      const sourceIndex=convert(root,life,snapshots,sink(db),at,corroboration);
      refreshSearch(db);
      return sourceIndex;
    });
    db.close();db=null;
    chmodSync(file,0o600);
    for(const source of Object.values(snapshots))source.close();
    snapshots={};
    rmSync(scratch,{recursive:true,force:true});
    db=open(file,{readOnly:true});
    const summary=validateReport(overview(db));
    const hashes=Object.fromEntries(db.prepare('SELECT section,source_digest FROM checks').all()
      .map(r=>[r.section,r.source_digest]));
    db.close();db=null;
    writeFileSync(join(work,'overview.json'),JSON.stringify(summary,null,2)+'\n',{mode:0o600});
    writeFileSync(join(work,'receipt.json'),JSON.stringify({format:summary.format,at,hashes,checkIndex,summary:fingerprint(summary),
      database:fileHash(file)},null,2)+'\n',{mode:0o600});
    check(!existsSync(target),'Destination appeared while migrating');
    renameSync(work,target);
    return summary;
  } finally {
    db?.close();
    for(const source of Object.values(snapshots))source.close();
    if(existsSync(work))rmSync(work,{recursive:true,force:true});
  }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  process.umask(0o077);
  const [source,out,life,...evidence]=process.argv.slice(2);
  try{
    const result=await migrate({source,out,life:life==='-'?undefined:life,evidence});
    console.log(JSON.stringify({totals:result.totals,sources:result.verification.sources,
      verified:result.verification.checks,indexMatches:result.verification.indexMatches}));
  } catch(err) {
    const where=err?.stack?.match(/(?:legacy|migrate|review|shape|storage|search)\.mjs:\d+/)?.[0]??'initialization';
    console.error('Migration aborted at '+where+'. No cutover. Check inputs, paths and policy.');
    process.exitCode=1;
  }
}
