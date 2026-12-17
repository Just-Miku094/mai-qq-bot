// A consistent, offline recovery set. No settings, permits, sockets or executable state.
import {backup} from 'node:sqlite';
import {copyFileSync,constants,chmodSync,existsSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,
  readdirSync,realpathSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {join,basename,dirname,resolve,relative,sep,isAbsolute} from 'node:path';
import {pathToFileURL} from 'node:url';
import {check,digest} from '../src/foundation.mjs';
import {open} from '../src/storage.mjs';
import {fileHash} from './receipt.mjs';
import {reportFromCopy} from './operating-report.mjs';
import {decodeReport} from '../preview/shape.mjs';

const files=['snapshot/stardust.sqlite','snapshot/receipt.json','snapshot/overview.json',
  'work/data.sqlite','work/origin.json','baseline.json','approved.json'];
const ok=value=>check(value,'Invalid recovery set');
const privateMode=s=>process.platform==='win32'||(s.mode&0o077)===0&&s.uid===process.getuid();
const hash=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const exact=(obj,keys)=>obj&&typeof obj==='object'&&!Array.isArray(obj)&&
  Object.keys(obj).length===keys.split(' ').length&&Object.keys(obj).sort().join(' ')===keys;
function local(path,dir=false){
  const s=lstatSync(path);
  ok(realpathSync(path)===path&&privateMode(s)&&(dir?s.isDirectory():s.isFile()&&s.nlink===1));
  return s;
}
function read(path){
  ok(local(path).size<=131072);
  return JSON.parse(readFileSync(path,'utf8'));
}
function shape(root){
  for(const [part,names] of [['','approved.json baseline.json manifest.json snapshot work'],
    ['snapshot','overview.json receipt.json stardust.sqlite'],['work','data.sqlite origin.json']]){
    const dir=join(root,part);
    local(dir,true);
    const list=readdirSync(dir).sort();
    ok(list.length===names.split(' ').length&&list.join(' ')===names);
  }
  for(const name of files)local(join(root,name));
}
function checkContents(root,at){
  const folder=join(root,'snapshot'),work=join(root,'work');
  const origin=read(join(work,'origin.json')),receipt=read(join(root,'approved.json'));
  ok(exact(origin,'at prepared source')&&hash(origin.source)&&origin.at<=origin.prepared+5000);
  const baseline=decodeReport(readFileSync(join(root,'baseline.json')));
  ok(baseline.format===3&&baseline.operation.prepared===origin.prepared&&
    baseline.operation.migrated===origin.at&&baseline.at<=at&&baseline.operation.received===0&&
    baseline.operation.held===0&&baseline.operation.sent===0);
  ok(exact(receipt,'approved at count source')&&receipt.at===origin.prepared&&receipt.source===origin.source&&
    Array.isArray(receipt.approved)&&receipt.count===receipt.approved.length&&receipt.count<=500&&
    receipt.count===baseline.readiness.stickerFiles&&receipt.approved.every(hash));
  const approved=new Set(receipt.approved);
  ok(approved.size===receipt.count);
  const current=reportFromCopy({folder,work,now:at});
  const db=open(join(work,'data.sqlite'),{readOnly:true});
  try{
    const added=db.prepare('SELECT count(*) AS n FROM entries WHERE legacy=0').get().n;
    ok(current.totals.events===baseline.totals.events+added);
    // Deletion stays effective. Never restore a missing clip from the initial approval list.
    for(const row of db.prepare("SELECT data FROM clip_store WHERE kind='sticker'").iterate()){
      ok(approved.delete(digest(row.data)));
    }
    ok(current.readiness.stickerFiles===receipt.count-approved.size);
  }finally{db.close();}
  return {at,events:current.totals.events,indexed:current.operation.indexed,
    received:current.operation.received,sent:current.operation.sent,held:current.operation.held,
    stickers:current.readiness.stickerFiles};
}

// Checksums diagnose damage. Use the digest kept outside the archive to bind it to an expected backup.
export function inspectRecovery(folder,pin){
  const root=resolve(folder),path=join(root,'manifest.json');
  shape(root);
  const manifest=read(path);
  ok(hash(pin)&&pin===fileHash(path)&&exact(manifest,'at files format')&&manifest.format===1&&
    Number.isSafeInteger(manifest.at)&&manifest.at>0&&exact(manifest.files,[...files].sort().join(' ')));
  for(const name of files)ok(fileHash(join(root,name))===manifest.files[name]);
  const summary=checkContents(root,manifest.at);
  shape(root);
  return {...summary,pin};
}

export async function backupWorkspace({folder,live,output}){
  const source=resolve(folder),root=resolve(live),work=join(root,'work');
  const target=resolve(output),parent=dirname(target);
  for(const path of [source,root,work,parent])local(path,true);
  for(const path of [source,root]){
    const r=relative(path,parent);
    ok(r==='..'||r.startsWith('..'+sep)||isAbsolute(r));
  }
  ok(!existsSync(target)&&!readdirSync(parent).includes(basename(target)));
  for(const ext of ['-journal','-wal','-shm'])ok(!existsSync(join(source,'stardust.sqlite'+ext)));
  const input=name=>name.startsWith('snapshot/')?join(source,name.slice(9)):join(root,name);
  for(const name of files)local(input(name));
  const stage=mkdtempSync(join(parent,'.recovery-'));
  try{
    chmodSync(stage,0o700);
    for(const dir of ['snapshot','work'])mkdirSync(join(stage,dir),{mode:0o700});
    const hashes={};
    for(const name of files){
      const path=join(stage,name),src=input(name);
      if(name==='work/data.sqlite'){
        const db=open(src,{readOnly:true});
        try{await backup(db,path,{rate:128});}finally{db.close();}
        // A WAL source can give the copy a WAL header. Seal only the copy so
        // later read-only verification cannot create journal sidecar files.
        const sealed=open(path);
        try{ok(sealed.prepare('PRAGMA journal_mode=DELETE').get().journal_mode==='delete');}
        finally{sealed.close();}
      }else{
        copyFileSync(src,path,constants.COPYFILE_EXCL);
      }
      chmodSync(path,0o600);
      hashes[name]=fileHash(path);
    }
    for(const name of files)if(name!=='work/data.sqlite')ok(fileHash(input(name))===hashes[name]);
    const manifest=join(stage,'manifest.json');
    writeFileSync(manifest,JSON.stringify({format:1,at:Date.now(),files:hashes})+'\n',{flag:'wx',mode:0o600});
    const result=inspectRecovery(stage,fileHash(manifest));
    ok(!existsSync(target)&&!readdirSync(parent).includes(basename(target)));
    renameSync(stage,target);
    return result;
  }finally{if(existsSync(stage))rmSync(stage,{recursive:true,force:true});}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  process.umask(0o077);
  try{
    const [action,a,b,c]=process.argv.slice(2);
    ok(action==='create'&&process.argv.length===6||action==='check'&&process.argv.length===5);
    console.log(JSON.stringify(action==='create'?await backupWorkspace({folder:a,live:b,output:c}):inspectRecovery(a,b)));
  }catch{
    console.error('Recovery check failed. Keep the previous verified backup.');
    process.exitCode=1;
  }
}
