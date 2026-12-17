import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,existsSync,rmSync,readFileSync,writeFileSync,readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildExample } from '../fixtures/source.mjs';
import { migrate } from '../tools/migrate.mjs';
import { verify } from '../tools/verify.mjs';
import { open,property,size } from '../src/storage.mjs';
import { digest,fingerprint } from '../src/foundation.mjs';
import { overview } from '../src/review.mjs';
import { DatabaseSync } from 'node:sqlite';

function fixture(t){
  const root=mkdtempSync(join(tmpdir(),'dust-fixture-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  return {...buildExample(root),root};
}
test('migrated stills retain a private lookup digest only for ordinary inbound pictures',async t=>{
  const input=fixture(t);
  const legacy=new DatabaseSync(join(input.source,'messages.sqlite'));
  const file='BC'.repeat(16)+'.png';
  const picture={kind:'image',file,summary:'[图片]',url:'https://example.invalid/old-image'};
  const samples=[{}, {isSticker:true},{summary:'[动画表情]'},{fromFile:true},{fileId:'another'},
    {file:'file:///'+file},{type:'flash'},{sub_type:1},{file:file+'.gif'},'self','hidden','mixed'];
  const sql=legacy.prepare("INSERT INTO messages VALUES('group:11',?,?,?,'101',?,?,'',?,null)");
  const now=Date.now()-500;
  for(const [i,kind] of samples.entries()){
    const media=kind==='mixed'?[picture,picture]:[{...picture,...(typeof kind==='object'?kind:{})}];
    sql.run(800+i,'upload'+i,now+i,+('self'===kind),kind==='hidden'?'recalled':'message',JSON.stringify(media));
  }
  legacy.close();
  assert.deepEqual(await migrate(input),verify(input.out));
  const db=open(join(input.out,'stardust.sqlite'),{readOnly:true});
  try{
    const rows=db.prepare('SELECT media FROM entries WHERE seq>=800 ORDER BY seq').all();
    assert.equal(rows.length,samples.length);
    assert.equal(JSON.parse(rows[0].media)[0].key,digest(file));
    assert.equal(JSON.parse(rows[0].media)[0].still,true);
    assert.ok(!rows.slice(1).some(r=>JSON.parse(r.media).some(m=>m.still)));
    assert.ok(!JSON.stringify(rows).includes(file));
    assert.doesNotMatch(JSON.stringify(rows),/old-image|example\.invalid/);
    const q="SELECT seq FROM entries WHERE room=? AND sender=? AND mine=0 AND kind='message' AND hidden=0 "+
      "AND json_extract(media,'$[0].still')=1 AND json_extract(media,'$[0].key')=? AND happened BETWEEN ? AND ? "+
      "AND seq<? ORDER BY happened DESC,seq DESC LIMIT 5";
    const args=['group:11','101',digest(file),now-100,now+100,2000];
    assert.deepEqual(db.prepare(q).all(...args).map(r=>r.seq),[800]);
    assert.match(db.prepare('EXPLAIN QUERY PLAN '+q).all(...args).map(r=>r.detail).join(' '),/entries_still/);
  }finally{db.close();}
});

test('convert seven databases, reopen, compare checksums and preserve boundaries',async t=>{
  const input=fixture(t);
  const hash=()=>digest(readFileSync(join(input.source,'messages.sqlite')));
  const before=hash();
  const result=await migrate(input);
  assert.equal(hash(),before);
  assert.deepEqual(verify(input.out),result);
  assert.equal(result.format,2);
  assert.equal(result.readiness.stickerFiles,0);
  assert.equal(result.readiness.timeGuard,false);
  assert.equal(result.readiness.budgetGuard,false);
  assert.deepEqual(Object.keys(result.readiness.trends),['up','down','steady','unknown']);
  assert.equal(result.totals.events,input.seq);
  assert.equal(result.totals.excluded,2);
  assert.equal(result.totals.notes,43);
  assert.equal(result.state.review,1);
  assert.equal(result.totals.ackRequired,0);
  assert.equal(result.verification.indexMatches,true);
  assert.equal(result.preferences.wake,32);
  assert.equal(result.preferences.cooldown,90000);
  assert.equal(result.cabin.energy,74);
  assert.equal(result.verification.sources,7);
  assert.ok(result.verification.results.every(s=>s.source===s.target));
  assert.deepEqual(readdirSync(input.out).sort(),['overview.json','receipt.json','stardust.sqlite']);
  const db=open(join(input.out,'stardust.sqlite'),{readOnly:true});
  try{
    assert.equal(size(db,"SELECT count(*) FROM entries WHERE hidden=1 AND body=''"),2);
    assert.equal(size(db,'SELECT count(*) FROM ledger'),0);
    assert.equal(property(db,'policy').owner,'101');
    assert.throws(()=>db.exec('DELETE FROM rooms'));
  }finally{db.close();}
  for(const file of readdirSync(input.out)){
    const raw=readFileSync(join(input.out,file));
    for(const value of ['never-include-this','recalled-example','excluded-example'])assert.equal(raw.includes(value),false);
  }
  assert.doesNotMatch(JSON.stringify(result),/example-secret-body|group:11|private:101|测试名|示例记忆|喜欢海风/);
  await assert.rejects(migrate(input),/exists/);
  const other=await migrate({...input,out:join(input.root,'second')});
  assert.deepEqual(other,result);
});
test('tampering with either the preview or the target is detected',async t=>{
  const f=fixture(t);
  await migrate(f);
  const p=join(f.out,'overview.json'),original=readFileSync(p);
  writeFileSync(p,'{}');assert.throws(()=>verify(f.out),/mismatch/);writeFileSync(p,original);
  const db=open(join(f.out,'stardust.sqlite'));
  db.exec("UPDATE entries SET body='corrupt' WHERE hidden=0 AND seq=1");db.close();
  assert.throws(()=>verify(f.out),/Verification failed/);
});
test('refuse in-place import and malformed sources without leaving partial copies',async t=>{
  const f=fixture(t);
  await assert.rejects(migrate({...f,out:join(f.source,'bad')}),/production/);
  writeFileSync(join(f.source,'history-exclusions.json'),'{"intervals":[{}]}');
  await assert.rejects(migrate(f),/history exclusion/);
  assert.equal(existsSync(f.out),false);
  assert.deepEqual(readdirSync(f.root).sort(),['cabin','input']);
});

test('orphan private impressions and owner-only notes stay off-limits without creating conversations',async t=>{
  const f=fixture(t);
  writeFileSync(join(f.source,'memory','people','102.json'),JSON.stringify({userId:'102',
    impressions:[{content:'orphan',sourceChatKeys:['private:102'],createdAt:f.at}]}));
  const before=new DatabaseSync(join(f.source,'living-memory','living-memory.sqlite'));
  before.exec("UPDATE memories SET scope_key='owner-global' WHERE id='3'");before.close();
  const report=await migrate(f);
  assert.equal(report.totals.rooms,2);
  assert.equal(report.state.review,3);
  assert.equal(report.verification.indexMatches,false);
  const db=open(join(f.out,'stardust.sqlite'),{readOnly:true});
  try{
    assert.equal(size(db,"SELECT count(*) FROM notes WHERE state='active' AND room IN ('owner-global','private:102')"),0);
  }finally{db.close();}
});
test('turn IDs are checked against conversation boundaries, retention and exclusions before recall',async t=>{
  const f=fixture(t);
  const db=new DatabaseSync(join(f.source,'living-memory','living-memory.sqlite'));
  const turn=db.prepare('INSERT INTO turns VALUES(?,?,?)');
  turn.run('20','group:11',f.at);
  turn.run('21','private:101',f.at);
  turn.run('22','group:11',f.at);
  turn.run('22','private:101',f.at);
  const set=db.prepare('UPDATE memories SET source_json=? WHERE id=?');
  for(const [n,id] of [[1,20],[2,900],[3,21],[4,'22'],[5,900],[6,'missing']]){
    set.run(JSON.stringify({turnIds:[id]}),String(n));
  }
  set.run('garbled','7');set.run('{"turnIds":42}','8');
  db.close();
  const report=await migrate(f);
  assert.deepEqual(report.verification.provenance,{excluded:1,missing:2,conflict:4,archivedMissing:1,corroborated:0,archivedMatched:0});
  const imported=open(join(f.out,'stardust.sqlite'),{readOnly:true});
  try {
    const state=n=>size(imported,'SELECT state FROM notes WHERE note=?','m:'+n);
    assert.equal(state(1),'active');assert.equal(state(2),'archive');
    for (const id of [3,4,5,6,7,8])assert.equal(state(id),'review');
    assert.equal(size(imported,"SELECT count(*) FROM note_search WHERE key IN('m:2','m:3','m:4','m:5','m:6','m:7','m:8')"),0);
  } finally{imported.close();}
});
test('a deleted profile and aliases are not revived, old audio has a single representation',async t=>{
  const f=fixture(t);
  const p=new DatabaseSync(join(f.source,'identity-pilot.sqlite'));
  p.exec("INSERT INTO identity_asset_overrides VALUES('101','forgotten-profile','{}',1,1,0)");
  p.exec("INSERT INTO identity_aliases VALUES('group:11','101','forgotten-name',0)");
  p.close();
  const c=new DatabaseSync(join(f.source,'messages.sqlite'));
  c.prepare("UPDATE messages SET media=?,text=? WHERE id=1").run('[{"kind":"record","url":"never-include-this"}]','こんにちは');
  c.close();
  const report=await migrate(f);
  assert.equal(report.state.review,2);
  const result=open(join(f.out,'stardust.sqlite'),{readOnly:true});
  try{
    const media=JSON.parse(size(result,'SELECT media FROM entries WHERE seq=1'));
    assert.equal(media[0].kind,'audio');
    assert.equal(media[0].japanese,'こんにちは');
    assert.equal(size(result,"SELECT count(*) FROM people WHERE person='101' AND label='' AND friend=0"),1);
    assert.equal(size(result,"SELECT count(*) FROM names WHERE person='101' AND alias<>''"),0);
  }finally{result.close();}
});
test('confined import cannot write through a misleading prefix under either protected data root',async t=>{
  const f=fixture(t);
  for(const root of [f.source,f.life]){
    await assert.rejects(migrate({...f,out:join(root,'..misleading','output')}),/production/);
    assert.equal(existsSync(join(root,'..misleading')),false);
  }
});
test('historical metadata can corroborate a current note only with complete consistent provenance',async t=>{
  const f=fixture(t);
  const live=new DatabaseSync(join(f.source,'living-memory','living-memory.sqlite'));
  for(let i=1;i<=8;i++){
    live.prepare("UPDATE memories SET source_json=? WHERE id=?").run(JSON.stringify({turnIds:[i],sessionIds:['eligible-session']}),String(i));
  }
  live.close();
  const files=[join(f.root,'history-a.sqlite'),join(f.root,'history-b.sqlite')];
  for(const [i,path] of files.entries()){
    const source=new DatabaseSync(path);
    source.exec("CREATE TABLE turns(id TEXT,scope_key TEXT,session_id TEXT,created_at INTEGER,payload_json TEXT)");
    for(let n=1;n<=7;n++)source.prepare('INSERT INTO turns VALUES(?,?,?,?,?)').run(
      String(n),n===3?'private:101':'group:11',n===4||n===7&&i===1?'different':'eligible-session',
      n===5?f.at-3*86400000+30000:n===6?f.at+600000:f.at-90000,'excluded-source-message');
    source.close();
  }
  await assert.rejects(migrate({...f,evidence:[files[0],files[0]]}),/distinct/);
  const withArchives=await migrate({...f,evidence:files});
  const v=withArchives.verification;
  assert.equal(v.references,2);
  assert.deepEqual(v.provenance,{excluded:2,missing:1,conflict:4,archivedMissing:0,corroborated:1,archivedMatched:1});
  const db=open(join(f.out,'stardust.sqlite'),{readOnly:true});
  try{
    const state=n=>size(db,'SELECT state FROM notes WHERE note=?','m:'+n);
    assert.equal(state(1),'active');assert.equal(state(2),'archive');
    for(let n=3;n<=8;n++)assert.equal(state(n),'review');
    assert.equal(size(db,'SELECT count(*) FROM entries'),f.seq);
  }finally{db.close();}
  for(const name of readdirSync(f.out)){
    const bytes=readFileSync(join(f.out,name));
    for(const term of ['eligible-session','excluded-source-message','history-a.sqlite'])assert.equal(bytes.includes(term),false);
  }
  assert.deepEqual(verify(f.out),withArchives);
});
test('current code can verify the original sealed report. A mismatched format or changed counter fails verification',async t=>{
  const input=fixture(t);
  const current=await migrate(input);
  const file=join(input.out,'stardust.sqlite');
  const store=open(file,{readOnly:true});
  let old;
  try{old=overview(store,{format:1});}finally{store.close();}
  const receipt=join(input.out,'receipt.json'),summary=join(input.out,'overview.json');
  const proof=JSON.parse(readFileSync(receipt,'utf8'));
  assert.equal(old.readiness,undefined);
  assert.deepEqual(old.totals,current.totals);
  writeFileSync(summary,JSON.stringify(old));
  assert.throws(()=>verify(input.out),/mismatch/);
  writeFileSync(receipt,JSON.stringify({...proof,format:1,summary:fingerprint(old)}));
  assert.deepEqual(verify(input.out),old);
  old.preferences.wake++;
  writeFileSync(summary,JSON.stringify(old));
  assert.throws(()=>verify(input.out),/mismatch/);
});
