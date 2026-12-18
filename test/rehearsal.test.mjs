import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync,readFileSync,writeFileSync,existsSync,readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open,size } from '../src/storage.mjs';
import { buildExample } from '../fixtures/source.mjs';
import { migrate } from '../tools/migrate.mjs';
import { verify } from '../tools/verify.mjs';
import { rehearse } from '../tools/rehearse.mjs';
import { prepareWorkspace } from '../tools/workspace.mjs';
import { bindAccount } from '../src/runtime.mjs';
import { stagePreview } from '../tools/stage-preview.mjs';
import { fileHash } from '../tools/receipt.mjs';
import { auditSnapshot } from '../tools/history-audit.mjs';
import { historyMonitor } from '../src/history.mjs';

async function data(t){
  const base=mkdtempSync(join(tmpdir(),'rehearse-'));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const f=buildExample(base);
  const report=await migrate(f);
  const db=join(f.out,'stardust.sqlite');
  return {...f,base,report,db};
}
test('only metadata is audited on a sealed snapshot and a new workspace tracks the cutover gap',async t=>{
  const f=await data(t),before=fileHash(f.db),at=f.report.at,end=Math.floor(at/1000)*1000;
  const input={selfId:'102',checkedAt:at,windows:[{room:'group:11',from:end-600000,until:end,rows:[]}]};
  const counts=auditSnapshot(f.out,input,at+1);
  assert.equal(counts.rooms,1);
  assert.ok(counts.localOnly>0);
  assert.throws(()=>auditSnapshot(f.out,{...input,selfId:'103'},at+1));
  assert.equal(fileHash(f.db),before);
  const work=open(prepareWorkspace({folder:f.out,target:join(f.base,'new-work'),selfId:'102',now:at+11000}));
  try{
    const monitor=historyMonitor(work,{selfId:'102',clock:()=>end+15000});
    monitor.observe(true);
    assert.deepEqual(monitor.status().gaps,[{from:end,until:end+15000,partial:false}]);
  }finally{work.close();}
  assert.equal(fileHash(f.db),before);
});
test('offline quarantine and copy boot leave every byte of the evidence untouched',async t=>{
  const f=await data(t),before=fileHash(f.db);
  const result=rehearse(f.out);
  assert.equal(result.records,f.seq);
  assert.equal(result.hidden,2);
  assert.equal(result.contexts,10);
  assert.equal(result.roomsCovered,2);
  assert.equal(result.sourceUnchanged,true);
  assert.equal(result.workRemoved,true);
  assert.equal(result.bootCopy,true);
  assert.deepEqual(result.controls,{settingsRoundTrip:true,historyRoundTrip:true,localReview:true,rolledBack:true});
  assert.equal(fileHash(f.db),before);
  assert.deepEqual(verify(f.out),f.report);
});
test('the runtime works on a distinct copy and never in or on top of the snapshot',async t=>{
  const f=await data(t);
  const args={folder:f.out,selfId:'102',target:join(f.base,'workspace')};
  assert.throws(()=>prepareWorkspace({...args,target:join(f.out,'work')}),/separate/);
  assert.throws(()=>prepareWorkspace({...args,selfId:'invalid'}),/binding/);
  assert.throws(()=>prepareWorkspace({...args,selfId:'103'}),/identity/);
  const path=prepareWorkspace({folder:f.out,target:join(f.base,'disconnected'),offline:true});
  for (const store of [path,f.db]){
    const isolated=open(store);
    try{assert.throws(()=>bindAccount(isolated,{selfId:'102'}),/cannot bind/);}
    finally{isolated.close();}
  }
  assert.ok(!existsSync(args.target));
  assert.equal(readdirSync(f.base).filter(n=>n.startsWith('.working-')).length,0);
  const file=prepareWorkspace(args);
  assert.throws(()=>prepareWorkspace(args),/workspace/);
  const copy=open(file);
  try{
    assert.equal(size(copy,"SELECT count(*) FROM service_notes WHERE key='runtime:account'"),1);
    copy.exec("UPDATE entries SET body='change' WHERE hidden=0");
  }finally{copy.close();}
  assert.deepEqual(verify(f.out),f.report);
});
test('the file digest detects tampered SQL even with identical table rows',async t=>{
  const f=await data(t);
  const db=open(f.db);
  db.exec('DROP TRIGGER queue_note_update');
  db.close();
  assert.throws(()=>verify(f.out),/digest/);
  assert.throws(()=>rehearse(f.out),/digest/);
});
test('staging copies only the allowlisted UI and summary and refuses reuse', {skip:process.platform!=='linux'},async t=>{
  const f=await data(t);
  const args={folder:f.out,destination:join(f.base,'preview')};
  assert.equal(stagePreview(args).events,f.seq);
  const files=readdirSync(args.destination).sort();
  assert.deepEqual(files,['overview.json','preview.key','site','stardust-preview.service']);
  assert.deepEqual(readdirSync(join(args.destination,'site')).sort(),
    ['appearance.js','art','catalog.mjs','console.js','glass.css','http.mjs','index.html','letter.css','letter.js','palette.css','pour.js','pulse.js','scene.js','shape.mjs','theme.css','ticket.mjs']);
  assert.deepEqual(readdirSync(join(args.destination,'site','art')).sort(),['ATTRIBUTION.md','claude.png','gemini.png','glm.png','grok.png','kimi.png','minimax.png','qwen.png']);
  const unit=readFileSync(join(args.destination,'stardust-preview.service'),'utf8');
  assert.match(unit,/SystemCallFilter=~connect/);
  assert.doesNotMatch(unit,/stardust\.sqlite|\/src\/|--allow-fs-write/);
  assert.throws(()=>stagePreview(args));
  writeFileSync(join(f.out,'overview.json'),'{}');
  assert.throws(()=>stagePreview({...args,destination:join(f.base,'preview2')}));
});
