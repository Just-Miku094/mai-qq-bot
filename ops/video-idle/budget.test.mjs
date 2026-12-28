import {test} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import {execFile,spawnSync} from 'node:child_process';
import {promisify} from 'node:util';
import {openDatabase} from '../../app/src/core/sqlite.js';
import {createIdleBudget} from './budget.mjs';

const BV='BV1abcdefghJ', ALT='BV1abcdefghi';
const HOUR=3600000, DAY=24*HOUR, START=Date.UTC(2026,10,1,23,30);
const linux=(name,fn)=>test(name,{skip:process.platform!=='linux'},fn);
const url = new URL('./budget.mjs',import.meta.url).href;
function fixture(t) {
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'idle-lab-'));
  t.after(()=>fs.rmSync(dataDir,{recursive:true,force:true}));
  const dir=path.join(dataDir,'video-idle');
  const file=path.join(dir,'idle.sqlite');
  let time=START;
  const make=()=>createIdleBudget({dataDir,now:()=>time});
  const root=make();
  const reserve=()=>root.reserve();
  const claim=(...args)=>root.claim(...args);
  const read=()=>{
    const db=openDatabase(file,{readOnly:true});
    try {
      assert.equal(db.prepare('PRAGMA quick_check').get().quick_check,'ok');
      return JSON.parse(db.prepare('SELECT payload FROM budget').get().payload);
    } finally {db.close();}
  };
  return {dataDir,dir,file,make,reserve,claim,read,at(ms){time=START+ms;}};
}

linux('inert until requested, no writes for unknown tickets, invalid times or noncanonical paths', t=>{
  const f=fixture(t);
  for(const id of [undefined,null,{},[],'string',1n,Symbol('x')])
    assert.equal(f.claim(id,BV),'invalid');
  for(const now of [()=>NaN,()=>0.5,()=>-1,()=>undefined,()=>{throw Error('off');}])
    assert.equal(createIdleBudget({now,dataDir:f.dataDir}).reserve().status,'unavailable');
  for (const dataDir of ['/',null,'.','',f.dataDir+'/../'+path.basename(f.dataDir)]) {
    assert.equal(createIdleBudget({dataDir}).reserve().status,'unavailable');
  }
  assert.deepEqual(fs.readdirSync(f.dataDir),[]);
});

linux('global window survives midnight, reopen, cancellation and exact hour/day boundaries', t=>{
  const f=fixture(t);
  assert.equal(f.reserve().status,'ok');
  f.at(HOUR-1);assert.equal(f.make().reserve().status,'cooldown');
  f.at(HOUR);assert.equal(f.make().reserve().status,'ok');
  f.at(HOUR+1);assert.equal(f.reserve().status,'budget');
  f.at(DAY-1);assert.equal(f.make().reserve().status,'budget');
  f.at(DAY);assert.equal(f.make().reserve().status,'ok');
  assert.deepEqual(f.read().attempts,[START+HOUR,START+DAY]);
  f.at(2*DAY);assert.equal(f.make().reserve().status,'ok');
  assert.deepEqual(f.read().attempts,[START+2*DAY]);
});

linux('ticket is opaque, single-use and can only be redeemed on its issuing instance', t=>{
  const f=fixture(t);
  const {ticket}=f.reserve();
  assert.equal(JSON.stringify(ticket),'{}');
  assert.ok(Object.isFrozen(ticket));
  assert.equal(f.make().claim(ticket,BV),'invalid');
  assert.equal(f.claim(structuredClone(ticket),BV),'invalid');
  assert.equal(f.claim(ticket,BV),'ok');
  assert.equal(f.claim(ticket,ALT),'invalid');
  f.at(HOUR);
  const next=f.make();
  const result=next.reserve();
  assert.equal(next.claim(result.ticket,BV),'seen');
  assert.equal(next.claim(result.ticket,ALT),'invalid');
  assert.equal(f.read().seen.length,1);
});

linux('invalid locator consumes its local ticket with no content lookup or second try', t=>{
  for(const invalid of ['', 'bv1abcdefghJ', BV+'/other', BV+'\n','https://b23.tv/abcd', BV+'#x', 2, {}, null]) {
    const f=fixture(t);
    const {ticket}=f.reserve();
    assert.equal(f.claim(ticket,invalid),'invalid');
    assert.equal(f.claim(ticket,ALT),'invalid');
    assert.equal(f.reserve().status,'cooldown');
    assert.deepEqual(f.read().seen,[]);
  }
});

linux('one-minute claim expiry and exact 24-hour item boundary, independent of reservation',t=>{
  for(const offset of [59999,60000]) {
    const f=fixture(t);
    const first=f.reserve();
    f.at(offset);
    assert.equal(f.claim(first.ticket,BV),offset===59999?'ok':'invalid');
    assert.equal(f.claim(first.ticket,BV),'invalid');
  }
  for (const delay of [0,49999,50000]) {
    const f=fixture(t);
    const first=f.reserve();
    f.at(50000);assert.equal(f.claim(first.ticket,BV),'ok');
    f.at(HOUR);assert.equal(f.claim(f.reserve().ticket,ALT),'ok');
    f.at(DAY);const second=f.reserve();
    f.at(DAY+delay);
    assert.equal(f.claim(second.ticket,BV),delay<50000?'seen':'ok');
  }
});

linux('claim window can hold three anonymous tags without granting a third daily request',t=>{
  const f=fixture(t);
  for(const [i,time] of [0,HOUR,DAY,DAY+HOUR,2*DAY].entries()){
    f.at(time);const {ticket}=f.reserve();
    f.at(time+(i<2?30000:0));assert.equal(f.claim(ticket,'BV1abcdefg0'+i),'ok');
    if(i===2 || i===3) assert.equal(f.read().seen.length,3);
  }
  assert.equal(f.read().attempts.length,2);
  assert.equal(f.read().seen.length,2);
});

linux('wall-clock reversal across grants, denials and restarts always fails closed',t=>{
  const f=fixture(t);
  const first=f.reserve(); f.at(-1);
  assert.equal(f.claim(first.ticket,BV),'unavailable');
  assert.equal(f.claim(first.ticket,BV),'invalid');
  assert.equal(f.make().reserve().status,'unavailable');
  f.at(5000);assert.equal(f.reserve().status,'cooldown');
  f.at(3000);assert.equal(f.make().reserve().status,'unavailable');
  f.at(HOUR);assert.equal(f.reserve().status,'ok');
  f.at(DAY-1);assert.equal(f.reserve().status,'budget');
  f.at(2*HOUR);assert.equal(f.make().reserve().status,'unavailable');
  assert.equal(f.read().attempts.length,2);
});

linux('dedicated private directory, no plaintext item ID, no contact with on-demand quota',t=>{
  const tags=[];
  for(const f of [fixture(t),fixture(t)]) {
    const other=path.join(f.dataDir,'video-watch');
    fs.mkdirSync(other,{mode:0o700});
    const sentinel=path.join(other,'tickets.sqlite');
    fs.writeFileSync(sentinel,'untouched');
    assert.equal(f.claim(f.reserve().ticket,BV),'ok');
    assert.equal(fs.readFileSync(sentinel,'utf8'),'untouched');
    assert.deepEqual(fs.readdirSync(f.dir),['idle.sqlite']);
    assert.equal(fs.statSync(f.dir).mode&0o777,0o700);
    assert.equal(fs.statSync(f.file).mode&0o777,0o600);
    assert.ok(!fs.readFileSync(f.file).includes(BV));
    tags.push(f.read().seen[0][1]);
  }
  assert.notEqual(tags[0],tags[1]);
});

linux('truncated ledger, changed schema, invalid seal or changed permissions are never rebuilt', t=>{
  for (const mutation of [
    f=>fs.unlinkSync(f.file), f=>fs.writeFileSync(f.file,''), f=>fs.writeFileSync(f.file,'not sqlite'),
    f=>fs.chmodSync(f.dir,0o755), f=>fs.chmodSync(f.file,0o644), f=>fs.chmodSync(f.dataDir,0o777),
    f=>fs.writeFileSync(f.file+'-wal','unknown'), f=>fs.writeFileSync(f.file+'-shm','unknown'),
    ...['DELETE FROM budget','UPDATE budget SET payload=\'{}\'','UPDATE budget SET seal=zeroblob(32)',
      'CREATE TABLE unexpected(id INTEGER)'].map(sql=>f=>{
        const db=openDatabase(f.file);
        try {db.exec(sql);} finally {db.close();}
      })
  ]) {
    const f=fixture(t);
    const {ticket}=f.reserve();
    mutation(f);
    const bytes=()=>fs.existsSync(f.file)?fs.readFileSync(f.file):null;
    const before=bytes();
    assert.equal(f.claim(ticket,BV),'unavailable');
    f.at(DAY+1);
    assert.equal(f.make().reserve().status,'unavailable');
    assert.deepEqual(bytes(),before);
  }
});

linux('no symlink, unsafe sidecar, hard link or changed ledger can claim',t=>{
  const source=fixture(t);
  const marker=path.join(source.dataDir,'marker');
  fs.writeFileSync(marker,'private');
  for(const suffix of ['', '-journal','-wal','-shm']){
    const f=fixture(t);
    const {ticket}=f.reserve();
    if(!suffix) fs.unlinkSync(f.file);
    fs.symlinkSync(marker,f.file+suffix);
    assert.equal(f.claim(ticket,BV),'unavailable');
    assert.equal(f.make().reserve().status,'unavailable');
    assert.ok(fs.lstatSync(f.file+suffix).isSymbolicLink());
  }
  const alias=fixture(t);
  fs.symlinkSync(source.dataDir,alias.dir);
  assert.equal(alias.reserve().status,'unavailable');
  const hard=fixture(t);
  assert.equal(hard.reserve().status,'ok');
  fs.linkSync(hard.file,path.join(source.dataDir,'outside'));
  assert.equal(hard.reserve().status,'unavailable');
  assert.equal(fs.readFileSync(marker,'utf8'),'private');
  const changed=fixture(t),other=fixture(t);
  const {ticket}=changed.reserve();
  other.reserve();
  fs.copyFileSync(other.file,changed.file);
  assert.equal(changed.claim(ticket,BV),'unavailable');
});

linux('contention at BEGIN and COMMIT never grants uncommitted claims or reservations',t=>{
  for(const stmt of ['BEGIN IMMEDIATE','BEGIN']) {
    const f=fixture(t);
    const {ticket}=f.reserve();
    const blocker=openDatabase(f.file);
    try {
      blocker.exec(stmt);
      blocker.prepare('SELECT * FROM budget').all();
      const start=performance.now();
      assert.equal(f.claim(ticket,BV),'unavailable');
      f.at(HOUR);assert.equal(f.make().reserve().status,'unavailable');
      assert.ok(performance.now()-start<1500);
    } finally {blocker.exec('ROLLBACK');blocker.close();}
    const {attempts,seen}=f.read();
    assert.equal(attempts.length,1);
    assert.equal(seen.length,0);
    assert.equal(f.claim(ticket,BV),'invalid');
    assert.equal(f.reserve().status,'ok');
  }
});

linux('independent workers reserve only the last available slot once',async t=>{
  const f=fixture(t);
  assert.equal(f.reserve().status,'ok');
  const code='import {createIdleBudget} from '+JSON.stringify(url)+';'+
    'console.log(createIdleBudget({dataDir:process.argv[1],now:()=>'+(START+HOUR)+'}).reserve().status)';
  const results=await Promise.all(Array.from({length:4},async()=>{
    const {stdout}=await promisify(execFile)(process.execPath,['--input-type=module','-e',code,f.dataDir],{timeout:10000});
    return stdout.trim();
  }));
  assert.equal(results.filter(s=>s==='ok').length,1);
  assert.ok(results.every(s=>['ok','budget','unavailable'].includes(s)));
  assert.equal(f.read().attempts.length,2);
});

linux('SIGKILL after reserve and after claim cannot refund a ticket or replay an item', t=>{
  for(const claimed of [false,true]){
    const f=fixture(t);
    const code='import {createIdleBudget} from '+JSON.stringify(url)+';'+
      'const gate=createIdleBudget({dataDir:process.argv[1],now:()=>'+START+'});'+
      'const result=gate.reserve();if(result.status!=="ok")process.exit(3);'+
      (claimed?'if(gate.claim(result.ticket,"'+BV+'")!=="ok")process.exit(4);':'')+
      'process.kill(process.pid,"SIGKILL")';
    const child=spawnSync(process.execPath,['--input-type=module','-e',code,f.dataDir],{timeout:10000});
    assert.equal(child.signal,'SIGKILL');
    assert.equal(f.make().reserve().status,'cooldown');
    f.at(HOUR);
    assert.equal(f.claim(f.reserve().ticket,BV),claimed?'seen':'ok');
  }
});
