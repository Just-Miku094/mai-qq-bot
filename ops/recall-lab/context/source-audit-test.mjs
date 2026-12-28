// Entirely synthetic. No live files, remote calls, or model responses.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, linkSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

process.umask(0o077);
const root=mkdtempSync(join(tmpdir(),'audit-check-'));
const snap=mkdtempSync(join(root,'snapshot-'));
process.env.QQ_AGENT_DATA_DIR=root;
const app=resolve(process.argv[2]);
const load=name=>import(pathToFileURL(join(app,'src',name+'.js')));
try {
  const { ChatStore }=await load('core/store');
  const { LivingMemoryStore }=await load('living-memory/store');
  const { captureStatement, prepareCapture }=await load('living-memory/fact-capture');
  const { factSources, factLinks }=await load('living-memory/fact-match');
  const { markRecalled }=await load('console/recall-sync');
  const messages=new ChatStore(0,{dataDir:snap});
  const store=new LivingMemoryStore({file:join(snap,'living-memory.sqlite')});
  const cut=Date.now()-3000;
  const name='藤页', own='我会演奏单簧管。';
  const clean=(t,n)=>t.trim().slice(0,n);
  const fixtures=[];
  function add(opt={}) {
    const num=fixtures.length+1;
    const scopeKey=opt.private?'private:11':'group:'+String(70+num);
    const input={ts:cut+num,mid:num,text:opt.text||own,senderName:name,senderId:'11'};
    const append=(extra={})=>messages.appendIncoming(scopeKey,{...input,...extra},{recordOnly:true});
    const row=append();
    const lines=[captureStatement(messages,scopeKey,row,clean)];
    if(opt.another) lines.push(captureStatement(messages,scopeKey,append({mid:200+num,senderId:'12'}),clean));
    if(opt.duplicate) append({mid:300+num});
    if(opt.bot) lines.push({role:'assistant',text:opt.claim,senderName:'机器人',senderId:'self',ts:input.ts+1});
    const turnId=store.recordTurn({scopeKey,payload:{lines}}).id;
    const { refs }=prepareCapture(messages,[{turnId,lines}],16000);
    const claim=opt.claim||own;
    const card={scopeKey,summary:claim,content:claim,participants:[name],source:{createdAt:Date.now(),turnIds:[turnId],turnCount:1}};
    const links=factLinks(card,factSources(card,{messageStore:messages,sourceRefs:refs}),messages);
    const id='model-'+num;
    store.upsertMemory(card,{id,links});
    fixtures.push(turnId,refs[0].digest,scopeKey);
    if(opt.recall) markRecalled(messages,scopeKey,row.mid);
    if(opt.badHead) store.db.prepare('UPDATE memory_fact_heads SET signature=? WHERE memory_id=?').run('invalid',id);
  }
  add({private:true});
  add();
  add({claim:'我会吹木管乐器。'});
  add({text:'每周练琴3次。',claim:'每周游泳3次。'});
  add({claim:'我住在6层。'});
  add({text:'我会演奏单簧管，也会吹笛子。'});
  add({another:true});
  add({duplicate:true});
  add({recall:true});
  add({claim:'我最喜欢的是芦笛。',bot:true});
  add({badHead:true});
  messages.close(); store.db.close();
  const cfg=join(snap,'config.json');
  const exclusions=join(snap,'history-exclusions.json');
  writeFileSync(cfg,JSON.stringify({livingMemory:{enabled:true,allowPrivate:true},store:{blacklistKeywords:[]},blocklist:{}}));
  const policy=(intervals=[])=>writeFileSync(exclusions,JSON.stringify({version:1,intervals}));
  policy();
  const at=Date.now()+500;
  function audit(dir=snap,fail=false) {
    const out=spawnSync(process.execPath,['--no-warnings',fileURLToPath(new URL('source-audit.mjs',import.meta.url)),app,dir,String(cut),String(at)],
      {encoding:'utf8',timeout:15000});
    for (const marker of [root,name,own,...fixtures]) assert(!(out.stdout+out.stderr).includes(marker));
    assert.equal(out.status,fail?1:0);
    if(fail){ assert(!out.stdout); return; }
    const result=JSON.parse(out.stdout);
    for(const b of Object.values(result)) assert(Object.values(b).every(n=>Number.isSafeInteger(n)&&n>=0));
    return result;
  }
  const result=audit(),m=result.group,p=result.private;
  assert.deepEqual([p.newCards,p.validHead,p.preparedRefs,p.exactOrdinaryUnique,p.storedValidExact],[1,1,1,1,2]);
  assert.deepEqual([m.newCards,m.validHead,m.invalidMetadata],[10,9,1]);
  assert.deepEqual([m.userLines,m.validAuthored,m.ambiguous,m.withdrawn],[10,8,1,1]);
  assert.deepEqual([m.cardsWithExactMatch,m.exactOrdinaryUnique,m.exactNumericUnique,m.ordinaryFragments],[1,1,0,1]);
  assert.deepEqual([m.assistantOnlyMatches,m.severalAuthors,m.authoredWithArabicDigits,m.withArabicDigits],[1,1,1,2]);
  assert.deepEqual([m.numericCandidateLinks,m.storedCandidates,m.replayNoLinks],[2,2,7]);
  assert.equal(result.other.newCards,0);
  policy([{afterExclusiveMs:cut,throughInclusiveMs:at}]);
  const denied=audit();
  assert.equal(denied.group.inPolicy+denied.private.inPolicy,0);
  policy();
  const alias=join(root,'alias');symlinkSync(snap,alias);audit(alias,true);
  const alt=join(root,'link');linkSync(cfg,alt);audit(snap,true);unlinkSync(alt);
  const wal=join(snap,'messages.sqlite-wal');writeFileSync(wal,'');audit(snap,true);unlinkSync(wal);
  chmodSync(cfg,0o644);audit(snap,true);
  console.log(JSON.stringify({synthetic:11,invalidSetupRejected:4,excluded:1}));
} finally {
  rmSync(root,{recursive:true,force:true});
}
