// Exercise both the old turn references and current managed proof rows.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

process.umask(0o077);
const root = mkdtempSync(join(tmpdir(),'source-test-'));
const snap=join(root,'snapshot'), policy=join(root,'policy');
for(const p of [snap,policy]) mkdirSync(p);
process.env.QQ_AGENT_DATA_DIR=root;
const app=resolve(process.argv[2]);
const load=name=>import(pathToFileURL(join(app,'src',name+'.js')));
try {
  const { ChatStore }=await load('core/store');
  const { LivingMemoryStore }=await load('living-memory/store');
  const { sourceRef }=await load('living-memory/fact-source');
  const { factSources, factLinks }=await load('living-memory/fact-match');
  const messages=new ChatStore(0,{dataDir:snap});
  const store=new LivingMemoryStore({file:join(snap,'living-memory.sqlite')});
  const cut=Date.now()-3000;
  const key='group:6', name='云叶', own='我喜欢读科幻小说。';
  const row=messages.appendIncoming(key,{ts:cut+1,mid:1,text:own,senderName:name,senderId:'2'},{recordOnly:true});
  const line={role:'user',senderId:'2',senderName:name,text:own,ts:row.ts};
  const turn=(scopeKey,line)=>store.recordTurn({scopeKey,payload:{lines:[line]}}).id;
  const id=turn(key,line);
  const card={scopeKey:key,summary:own,content:own,participants:[name],source:{turnIds:[id],createdAt:Date.now()}};
  const legacy=(ids,claim=own)=>store.upsertMemory({...card,summary:claim,content:claim,source:{turnIds:ids,createdAt:Date.now()}});
  const proof=sourceRef(messages,key,row);
  assert.ok(proof);
  function write(id,raw=card){
    const links=factLinks(raw,factSources(raw,{messageStore:messages,sourceRefs:[proof]}),messages);
    return store.upsertMemory(raw,{id,links});
  }
  legacy([id]);
  legacy([id,'missing'],'云叶喜欢看小说。');
  legacy(['missing']);
  legacy([turn('group:9',line)]);
  legacy([turn(key,{...line,text:'另一个版本。'})]);
  legacy([turn(key,{...line,senderId:''})]);
  write('exact');
  const more=turn(key,line);
  write('exact',{...card,source:{createdAt:Date.now(),turnIds:[id,more]}});
  write('broken');
  write('revoked');
  write('missing');
  write('numeric',{...card,summary:'我喜欢读两本小说。',content:'我喜欢读两本小说。'});
  store.db.exec("UPDATE memory_fact_refs SET revoked=1 WHERE memory_id='revoked';" +
    "UPDATE memory_fact_heads SET signature='changed' WHERE memory_id='broken';" +
    "DELETE FROM memory_versions WHERE memory_id='missing'");
  store.db.close();
  messages.close();
  const cfg=join(policy,'config.json');
  const rules=join(policy,'history-exclusions.json');
  writeFileSync(cfg,JSON.stringify({livingMemory:{enabled:true},store:{blacklistKeywords:[]},blocklist:{}}));
  function exclude(intervals=[]) {writeFileSync(rules,JSON.stringify({version:1,intervals}));}
  exclude();
  const at=Date.now()+500;
  function run(p=policy,fail=false){
    const out=spawnSync(process.execPath,['--no-warnings','--require',fileURLToPath(new URL('../offline.cjs',import.meta.url)),
      fileURLToPath(new URL('audit.mjs',import.meta.url)),app,p,snap,String(cut),String(at)],{encoding:'utf8',timeout:15000});
    assert.equal(out.status,fail?1:0);
    for(const marker of [root,own,name,id,proof.digest,key]) assert(!(out.stdout+out.stderr).includes(marker));
    if(fail){assert(!out.stdout);return;}
    return JSON.parse(out.stdout);
  }
  const r=run();
  assert.deepEqual([r.current.legacy,r.current.managed,r.current.unknownVersion],[6,5,1]);
  assert.deepEqual([r.changes.newCards,r.changes.mergesOrEdits,r.changes.turnUnion],[11,1,1]);
  const b=r.legacy.group;
  assert.deepEqual([b.partial,b.invalid,b.missing,b.usable,b.exactCards,b.exactOrdinary],[1,1,2,2,1,1]);
  assert.deepEqual([r.references.noIdentity,r.references.changed,r.references.resolved],[1,1,1]);
  const m=r.managed.group;
  assert.deepEqual([m.headInvalid,m.revokedLinks,m.exactCards,m.exactOrdinary],[2,2,1,1]);
  exclude([{afterExclusiveMs:cut,throughInclusiveMs:at}]);
  const denied=run();
  assert.equal(denied.managed.group.exactCards+denied.legacy.group.exactCards,0);
  exclude();
  const alias=join(root,'alias');symlinkSync(policy,alias);run(alias,true);
  const link=join(root,'link');linkSync(cfg,link);run(policy,true);unlinkSync(link);
  const wal=join(snap,'messages.sqlite-wal');writeFileSync(wal,'');run(policy,true);unlinkSync(wal);
  chmodSync(cfg,0o644);run(policy,true);
  console.log(JSON.stringify({legacy:6,managed:5,invalidSetupRejected:4,exclusion:true}));
} finally {
  rmSync(root,{recursive:true,force:true});
}
