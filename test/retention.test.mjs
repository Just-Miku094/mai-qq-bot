import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,chmodSync,existsSync,mkdirSync,readFileSync,readdirSync,realpathSync,
  rmSync,statSync,writeFileSync,symlinkSync,linkSync,unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { DAY,digest } from '../src/foundation.mjs';
import { open } from '../src/storage.mjs';
import { buildExample } from '../fixtures/source.mjs';
import { migrate } from '../tools/migrate.mjs';
import { verify } from '../tools/verify.mjs';

function sample(t){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'dust-ttl-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const initial=Date.now()-10*DAY;
  const {source,life}=buildExample(root,initial);
  const folder=join(root,'local-only');
  mkdirSync(folder,{mode:0o700});
  const dbPath=join(source,'living-memory','living-memory.sqlite');
  const key=join(folder,'retention.key'),receipt=join(folder,'retention.receipt');
  const config=join(source,'config.json');
  const edit=fn=>{
    const db=new DatabaseSync(dbPath);
    try{fn(db);}finally{db.close();}
  };
  const configure=fn=>{
    const current=JSON.parse(readFileSync(config,'utf8'));fn(current);
    writeFileSync(config,JSON.stringify(current));
  };
  configure(c=>{c.livingMemory={turnRetentionDays:7};});
  const ids=['first-archivable-turn','other-source-turn'];
  const session='eligible-source-session';
  const meta={createdAt:initial-3000,turnCount:2,turnIds:ids,sessionIds:[session]};
  edit(db=>{
    db.exec('ALTER TABLE turns ADD COLUMN session_id TEXT;ALTER TABLE turns ADD COLUMN payload_json TEXT;');
    for(const [i,id] of ids.entries()){
      db.prepare("INSERT INTO turns VALUES(?,'group:11',?,?,?)")
        .run(id,initial-(2-i)*60000,session,'discarded-turn-details');
    }
    db.prepare("UPDATE memories SET source_json=?,expires_at=?,content='ordinary-test-note' WHERE id='1'")
      .run(JSON.stringify(meta),initial+30*DAY);
  });
  let sequence=0;
  const run=async(offset=0,options={})=>{
    const out=join(root,'out-'+(++sequence));
    const result=await migrate({source,life,out,retention:folder,initialize:sequence===1,at:initial+offset,...options});
    assert.deepEqual(verify(out),result);
    const db=open(join(out,'stardust.sqlite'),{readOnly:true});
    try{
      const state=db.prepare("SELECT state FROM notes WHERE note='m:1'").get()?.state;
      const indexed=db.prepare("SELECT count(*) AS n FROM note_search WHERE key='m:1'").get().n;
      assert.equal(indexed,Number(state==='active'));
      return {state,out,summary:result,provenance:result.verification.provenance};
    }finally{db.close();}
  };
  const rows=()=>JSON.parse(readFileSync(receipt,'utf8')).rows;
  const prune=()=>edit(db=>db.exec("DELETE FROM turns WHERE session_id IS NOT NULL"));
  return {root,source,folder,initial,key,receipt,edit,configure,ids,meta,run,rows,prune};
}

test('natural turn expiry preserves the existing note and carries no proof files or raw identifiers into the web report',async t=>{
  const f=sample(t);
  const first=await f.run();
  assert.equal(first.state,'active');assert.equal(first.summary.verification.references,0);
  assert.equal(f.rows().length,1);assert.equal(f.rows()[0][1].length,2);
  const proof=readFileSync(f.receipt);
  for(const bad of [...f.ids,...f.meta.sessionIds,'ordinary-test-note','group:11','discarded-turn-details',f.source])
    assert.equal(proof.includes(bad),false);
  f.prune();
  const without=await f.run(8*DAY,{retention:undefined});
  assert.equal(without.state,'review');assert.equal(without.provenance.missing,1);
  const result=await f.run(8*DAY);
  assert.equal(result.state,'active');
  assert.equal(result.provenance.corroborated,1);assert.equal(result.summary.verification.references,1);
  assert.deepEqual(readdirSync(result.out).sort(),['overview.json','receipt.json','stardust.sqlite']);
  for(const file of readdirSync(result.out)){
    const bytes=readFileSync(join(result.out,file));
    for(const raw of [...f.ids,...f.meta.sessionIds,'discarded-turn-details',readFileSync(f.key),f.rows()[0][0]])
      assert.equal(bytes.includes(raw),false);
  }
  assert.equal((await f.run(9*DAY)).state,'active');
  assert.deepEqual(readdirSync(f.folder).sort(),['retention.key','retention.receipt']);
});

test('expiry uses the individual cutoffs even when only one turn has aged out',async t=>{
  const f=sample(t);await f.run();
  f.edit(db=>db.prepare('DELETE FROM turns WHERE id=?').run(f.ids[0]));
  assert.equal((await f.run(7*DAY-90000)).state,'active');
  f.prune();
  assert.equal((await f.run(7*DAY-60000)).state,'review');
  assert.equal(f.rows().length,0);
  assert.equal((await f.run(8*DAY)).state,'review');
});

test('earlier deletion permanently drops the old proof and a missing reference never seeds a new one',async t=>{
  const f=sample(t);await f.run();f.prune();
  assert.equal((await f.run(DAY)).state,'review');
  assert.equal((await f.run(9*DAY)).state,'review');
  const missing=sample(t);missing.prune();
  assert.equal((await missing.run()).state,'review');
  assert.equal(missing.rows().length,0);
});

test('invalid live source declarations cannot establish or reuse a reference',async t=>{
  for(const issue of ['session','duplicate','count','repeated','foreign','malformed','late','excluded','no-session']){
    const f=sample(t);
    f.edit(db=>{
      if(issue==='session')db.exec("UPDATE turns SET session_id='another-session'");
      if(issue==='duplicate')db.exec("INSERT INTO turns SELECT * FROM turns WHERE session_id IS NOT NULL");
      if(issue==='count'||issue==='repeated')db.prepare("UPDATE memories SET source_json=? WHERE id='1'")
        .run(JSON.stringify({...f.meta,...(issue==='count'?{turnCount:3}:{turnIds:[f.ids[0],f.ids[0]]})}));
      if(issue==='foreign')db.exec("UPDATE turns SET scope_key='group:22'");
      if(issue==='malformed')db.exec("UPDATE memories SET source_json='no' WHERE id='1'");
      if(issue==='late')db.prepare('UPDATE turns SET created_at=? WHERE session_id IS NOT NULL').run(f.initial+DAY);
      if(issue==='excluded')db.prepare('UPDATE turns SET created_at=? WHERE session_id IS NOT NULL').run(f.initial-3*DAY+40);
      if(issue==='no-session')db.exec('UPDATE turns SET session_id=NULL');
    });
    assert.equal((await f.run()).state,'review',issue);assert.equal(f.rows().length,0);
  }
});

test('edits to time, content, tags, identity or source metadata invalidate a note-specific proof',async t=>{
  for(const change of ["content='different'","summary='other'","type='rule'","tags_json='[1]'","importance=0.9",
    'updated_at=updated_at+1','created_at=created_at-1','expires_at=expires_at+1',"scope_key='private:101'",
    "source_json=replace(source_json,'eligible','other')"]){
    const f=sample(t);await f.run();f.prune();
    f.edit(db=>db.exec("UPDATE memories SET "+change+" WHERE id='1'"));
    assert.equal((await f.run(8*DAY)).state,'review',change);assert.equal(f.rows().length,0);
  }
});

test('deleted, expired or archived memories are never restored from source evidence',async t=>{
  for(const variant of ['deleted','archived','expired']){
    const f=sample(t);
    if(variant==='expired')f.edit(db=>db.prepare("UPDATE memories SET expires_at=? WHERE id='1'").run(f.initial+8*DAY));
    await f.run();f.prune();
    if(variant==='deleted')f.edit(db=>db.exec("DELETE FROM memories WHERE id='1'"));
    if(variant==='archived')f.edit(db=>db.exec("UPDATE memories SET status='archived' WHERE id='1'"));
    const result=await f.run(8*DAY);
    assert.equal(result.state,variant==='deleted'?undefined:variant==='archived'?'archive':'review');
    assert.equal(result.provenance.corroborated,0);assert.equal(f.rows().length,0);
  }
});

test('changed owner, disabled retention, removed group or new exclusions leave expired turns uncorroborated',async t=>{
  for(const issue of ['owner','off','removed','denied','blocked','privateDeny','period','noRoom','differentPath']){
    const f=sample(t);await f.run();f.prune();
    if(issue==='period'){
      writeFileSync(join(f.source,'history-exclusions.json'),JSON.stringify({intervals:[
        {afterExclusiveMs:f.initial-121000,throughInclusiveMs:f.initial-119000}]}));
    }else if(issue==='noRoom'){
      const db=new DatabaseSync(join(f.source,'messages.sqlite'));
      db.exec("DELETE FROM chats WHERE chat_key='group:11';DELETE FROM messages WHERE chat_key='group:11'");db.close();
    }else if(issue==='differentPath'){
      const other=sample(t);other.prune();
      assert.equal((await other.run(8*DAY,{retention:f.folder,initialize:false,at:f.initial+8*DAY})).state,'review');continue;
    }else f.configure(cfg=>{
      if(issue==='owner')cfg.admin.ownerUin='109';
      if(issue==='off')cfg.livingMemory.turnRetentionDays=0;
      if(issue==='removed')cfg.allow.groups=[];
      if(issue==='denied')cfg.deny={groups:['11']};
      if(issue==='blocked')cfg.blocklist={'102':true};
      if(issue==='privateDeny')cfg.deny={private:['103']};
    });
    assert.equal((await f.run(8*DAY)).state,'review',issue);assert.equal(f.rows().length,0);
  }
});

test('partial proofs cannot carry a changed live turn or promote a different note',async t=>{
  for(const action of ['retime','replace','other']){
    const f=sample(t);await f.run();
    f.edit(db=>{
      db.prepare('DELETE FROM turns WHERE id=?').run(f.ids[0]);
      if(action==='retime')db.prepare('UPDATE turns SET created_at=created_at+1 WHERE id=?').run(f.ids[1]);
      if(action==='replace')db.prepare("UPDATE turns SET session_id='reassigned' WHERE id=?").run(f.ids[1]);
      if(action==='other')db.exec("UPDATE memories SET id='copied' WHERE id='1'");
    });
    const r=await f.run(8*DAY);
    assert.equal(r.provenance.corroborated,0);
    assert.equal(r.state,action==='other'?undefined:'review');assert.equal(f.rows().length,0);
  }
});

test('no private, global, indefinite or unauthorised group proof is captured',async t=>{
  const extra=sample(t);
  extra.edit(db=>db.prepare("UPDATE memories SET source_json=? WHERE id='1'")
    .run(JSON.stringify({...extra.meta,sessionIds:[...extra.meta.sessionIds,'unmatched']})));
  await extra.run();assert.equal(extra.rows().length,0);
  for(const room of ['owner-global','private:101','group:99','group:11']){
    const f=sample(t);
    f.edit(db=>{
      db.prepare("UPDATE memories SET scope_key=? WHERE id='1'").run(room);
      db.prepare("UPDATE turns SET scope_key=? WHERE session_id IS NOT NULL").run(room);
      if(room==='group:11')db.exec("UPDATE memories SET expires_at=NULL WHERE id='1'");
    });
    await f.run();assert.equal(f.rows().length,0,room);
  }
});

test('opt in only. A failed migration keeps the previous evidence, and a lock blocks other writers',async t=>{
  const f=sample(t);
  await assert.rejects(f.run(0,{initialize:false}));
  await f.run(0,{initialize:true});
  const before=digest(readFileSync(f.receipt));
  await assert.rejects(f.run(1,{initialize:true}));
  const file=join(f.folder,'retention.lock');
  writeFileSync(file,'in-use');
  await assert.rejects(f.run(1));
  assert.equal(readFileSync(file,'utf8'),'in-use');unlinkSync(file);
  await assert.rejects(f.run(-1));
  await assert.rejects(f.run(20*DAY));
  writeFileSync(join(f.source,'config.json'),'{}');
  await assert.rejects(f.run(10));
  assert.equal(existsSync(file),false);
  assert.equal(digest(readFileSync(f.receipt)),before);
});

test('tampered or missing proof data and key swaps stop migration',async t=>{
  for(const item of ['edited','lost','key','invalid','extra','unexpected']){
    const f=sample(t);await f.run();
    if(item==='edited'||item==='extra'){
      const data=JSON.parse(readFileSync(f.receipt));
      if(item==='edited')data.rows[0][1][0][1]=1;
      else data.rows.push(data.rows[0]);
      writeFileSync(f.receipt,JSON.stringify(data));
    }
    if(item==='lost')unlinkSync(f.key);
    if(item==='key')writeFileSync(f.key,Buffer.alloc(32,1));
    if(item==='invalid')writeFileSync(f.receipt,'{');
    if(item==='unexpected')writeFileSync(f.receipt,JSON.stringify({...JSON.parse(readFileSync(f.receipt)),extra:true})+'\n');
    await assert.rejects(f.run(8*DAY));assert.equal(existsSync(join(f.root,'out-2')),false);
  }
});

test('a failed proof write cannot publish a new snapshot or overwrite a concurrent update',async t=>{
  for(const issue of ['init','key','receipt','target']){
    const f=sample(t);
    if(issue!=='init')await f.run();
    const task=f.run(1);
    assert.ok(existsSync(join(f.folder,'retention.lock')));
    const out=join(f.root,issue==='init'?'out-1':'out-2');
    const busy=issue==='key'?f.key:issue==='target'?out:f.receipt;
    writeFileSync(busy,'another writer');
    await assert.rejects(task);
    assert.equal(readFileSync(busy,'utf8'),'another writer');
    if(issue!=='target')assert.ok(!existsSync(out));
    if(issue==='init')assert.ok(!existsSync(f.key));
    assert.ok(!readdirSync(f.folder).some(name=>name.startsWith('.')||name.endsWith('.lock')));
    assert.ok(!readdirSync(f.root).some(name=>name.startsWith('.migrating-')));
  }
});

test('source, cabin, key link or evidence location cannot alias working data',async t=>{
  const f=sample(t);
  for(const folder of [f.source,f.root,join(f.root,'cabin'),join(f.root,'out-4')]){
    await assert.rejects(f.run(0,{initialize:true,retention:folder}));
  }
  await f.run(0,{initialize:true});
  linkSync(f.key,join(f.root,'also-key'));
  await assert.rejects(f.run(1));
});

test('per-user permissions and symlinks are checked before retaining evidence',{skip:process.platform==='win32'},async t=>{
  const f=sample(t);
  chmodSync(f.folder,0o755);
  await assert.rejects(f.run());
  chmodSync(f.folder,0o700);
  await f.run(0,{initialize:true});
  assert.equal(statSync(f.receipt).mode&0o777,0o600);assert.equal(statSync(f.key).mode&0o777,0o600);
  chmodSync(f.key,0o640);await assert.rejects(f.run(1));chmodSync(f.key,0o600);
  const alias=join(f.root,'alias');symlinkSync(f.folder,alias);
  await assert.rejects(f.run(1,{retention:alias}));
  const key=readFileSync(f.key);unlinkSync(f.key);
  const fake=join(f.root,'other');writeFileSync(fake,key,{mode:0o600});symlinkSync(fake,f.key);
  await assert.rejects(f.run(1));
});
