import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,realpathSync,rmSync,readdirSync,copyFileSync,
  chmodSync,linkSync,symlinkSync,unlinkSync,lstatSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {open} from '../src/storage.mjs';
import {digest} from '../src/foundation.mjs';
import {buildExample} from '../fixtures/source.mjs';
import {migrate} from '../tools/migrate.mjs';
import {prepareWorkspace} from '../tools/workspace.mjs';
import {reportFromCopy} from '../tools/operating-report.mjs';
import {fileHash} from '../tools/receipt.mjs';
import {backupWorkspace,inspectRecovery} from '../tools/recovery.mjs';

function save(path,obj){
  writeFileSync(path,JSON.stringify(obj),{mode:0o600});
}
async function setup(t){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'backup-')));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const live=mkdtempSync(join(home,'service-'));
  const src=buildExample(home);
  await migrate(src);
  const folder=src.out,work=join(live,'work'),output=join(home,'recovery');
  const file=prepareWorkspace({folder,target:work,selfId:'102'});
  const origin=JSON.parse(readFileSync(join(work,'origin.json')));
  const bytes=Buffer.from('example sticker');
  const db=open(file);
  try{
    db.prepare('INSERT INTO clip_store VALUES(?,?,?,?,?,?)').run('room','sticker','demo','image/png',bytes,0);
  }finally{db.close();}
  const baseline=reportFromCopy({folder,work});
  save(join(live,'baseline.json'),baseline);
  save(join(live,'approved.json'),{at:origin.prepared,count:1,source:origin.source,approved:[digest(bytes)]});
  for(const f of ['settings.json','enabled.json','pause','work/engine.lock','work/status.json','work/unrelated']){
    save(join(live,f),{private:'never copy'});
  }
  return {home,live,folder,work,file,output,origin,baseline,run:()=>backupWorkspace({folder,live,output})};
}

test('online backup includes committed WAL rows, ignores pending writes and leaves the receiver untouched',async t=>{
  const {file,run,output,baseline}=await setup(t);
  const db=open(file);
  try{
    db.exec('PRAGMA journal_mode=WAL');
    const insert=db.prepare("INSERT INTO ledger VALUES(?,'private:101',1,'held','sample',NULL,NULL,1)");
    insert.run('recorded');
    db.exec('BEGIN IMMEDIATE');
    insert.run('pending');
    const r=await run();
    assert.deepEqual(inspectRecovery(output,r.pin),r);
    assert.deepEqual({events:r.events,received:r.received,held:r.held,indexed:r.indexed,stickers:r.stickers},
      {events:baseline.totals.events,received:1,held:1,indexed:baseline.operation.indexed,stickers:1});
    assert.ok(db.isTransaction);
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,'wal');
    db.exec('ROLLBACK');
    assert.equal(db.prepare('SELECT count(*) AS n FROM ledger').get().n,1);
    assert.deepEqual(readdirSync(output).sort(),['approved.json','baseline.json','manifest.json','snapshot','work']);
    assert.deepEqual(readdirSync(join(output,'work')).sort(),['data.sqlite','origin.json']);
    assert.deepEqual(readdirSync(join(output,'snapshot')).sort(),['overview.json','receipt.json','stardust.sqlite']);
    if(process.platform!=='win32'){
      for(const name of ['','work','snapshot','manifest.json','work/data.sqlite','snapshot/stardust.sqlite'])
        assert.equal(lstatSync(join(output,name)).mode&0o077,0);
    }
    await assert.rejects(run());
    assert.deepEqual(inspectRecovery(output,r.pin),r);
  }finally{db.close();}
});
test('the external digest, the restored files and the strict allowlist all matter',async t=>{
  const {run,output}=await setup(t);
  const r=await run();
  assert.throws(()=>inspectRecovery(output,'0'.repeat(64)));
  assert.throws(()=>inspectRecovery(output));
  const file=join(output,'enabled.json');
  save(file,{enabled:true});
  assert.throws(()=>inspectRecovery(output,r.pin));
  unlinkSync(file);
  const origin=join(output,'work','origin.json');
  const copy=readFileSync(origin);
  save(origin,{});
  assert.throws(()=>inspectRecovery(output,r.pin));
  writeFileSync(origin,copy);
  assert.deepEqual(inspectRecovery(output,r.pin),r);
  const manifest=join(output,'manifest.json');
  save(manifest,{...JSON.parse(readFileSync(manifest)),permit:true});
  assert.throws(()=>inspectRecovery(output,fileHash(manifest)));
});
test('wrong migration or preparation markers never publish a partial backup',async t=>{
  const {live,folder,home,work,origin,run}=await setup(t);
  const first=readdirSync(home);
  save(join(work,'origin.json'),{...origin,source:'f'.repeat(64)});
  await assert.rejects(run());
  save(join(work,'origin.json'),{...origin,prepared:origin.prepared+1});
  await assert.rejects(run());
  save(join(work,'origin.json'),origin);
  save(join(folder,'stardust.sqlite-wal'),{});
  await assert.rejects(run());
  unlinkSync(join(folder,'stardust.sqlite-wal'));
  copyFileSync(join(live,'baseline.json'),join(folder,'overview.json'));
  await assert.rejects(run());
  assert.deepEqual(readdirSync(home),first);
});
test('unapproved media is rejected and a removed original stays removed',async t=>{
  const {run,output,file}=await setup(t);
  const db=open(file);
  try{
    db.prepare("UPDATE clip_store SET data=? WHERE kind='sticker'").run(Buffer.from('different'));
    await assert.rejects(run());
    db.exec("DELETE FROM clip_store WHERE kind='sticker'");
  }finally{db.close();}
  const r=await run();
  assert.equal(inspectRecovery(output,r.pin).stickers,0);
});
test('a working or sealed input cannot become a backup destination',async t=>{
  const {folder,live,work,home,run}=await setup(t);
  for(const parent of [folder,work,live]){
    await assert.rejects(backupWorkspace({folder,live,output:join(parent,'bad')}));
  }
  const f=join(live,'baseline.json');
  linkSync(f,join(home,'extra'));
  await assert.rejects(run());
  unlinkSync(join(home,'extra'));
  if(process.platform!=='win32'){
    chmodSync(f,0o644);
    await assert.rejects(run());
    chmodSync(f,0o600);
    const path=join(home,'linked');
    symlinkSync(live,path);
    await assert.rejects(backupWorkspace({folder,live:path,output:join(home,'other')}));
  }
  assert.equal((await run()).stickers,1);
});
