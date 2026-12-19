import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes,createHash } from 'node:crypto';
import { readFileSync,writeFileSync,mkdtempSync,rmSync,chmodSync,existsSync,readdirSync,realpathSync,unlinkSync,symlinkSync,linkSync,mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { request } from 'node:http';
import { brotliDecompressSync,gunzipSync } from 'node:zlib';
import { once,EventEmitter } from 'node:events';
import { runInNewContext } from 'node:vm';
import { buildExample } from '../fixtures/source.mjs';
import { migrate } from '../tools/migrate.mjs';
import { stagePreview } from '../tools/stage-preview.mjs';
import { publishPreview } from '../tools/publish-preview.mjs';
import { rehearse } from '../tools/rehearse.mjs';
import { prepareWorkspace } from '../tools/workspace.mjs';
import { verifyPreview } from '../tools/verify.mjs';
import { renderOffline } from '../tools/pack.mjs';
import { preview } from '../preview/http.mjs';
import { previewFiles, portraits, cssFiles } from '../preview/catalog.mjs';
import { ticket,authorized } from '../preview/ticket.mjs';
import { validateReport, decodeReport } from '../preview/shape.mjs';
import { waitForInput } from '../deploy/tunnel.mjs';
import { startDesktop } from '../deploy/desktop.mjs';

async function setup(t){
  const base=mkdtempSync(join(tmpdir(),'dust-view-'));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const f=buildExample(base);
  const report=await migrate(f);
  const reportFile=join(f.out,'overview.json');
  const keyFile=join(f.out,'key');
  const key=randomBytes(32).toString('hex');
  writeFileSync(keyFile,key+'\n',{mode:0o600});
  return {report,reportFile,keyFile,key,base:realpathSync(base),input:f};
}
async function running(t,config) {
  const s=preview(config);
  s.listen(0,'127.0.0.1');
  await once(s,'listening');
  t.after(()=>new Promise(resolve=>s.close(resolve)));
  const port=s.address().port;
  return (path,headers={},method='GET')=>new Promise((resolve,reject)=>{
    const req=request({hostname:'127.0.0.1',port,method,path,headers,agent:false},res=>{
      const parts=[];
      res.on('data',part=>parts.push(part));
      res.on('end',()=>{
        const bytes=Buffer.concat(parts);
        resolve({status:res.statusCode,headers:res.headers,bytes,text:bytes.toString()});
      });
    });
    req.on('error',reject);
    req.end();
  });
}
test('a preview cannot accidentally serve non-demo data without the private key',async t=>{
  const f=await setup(t);
  assert.throws(()=>preview({reportFile:f.reportFile}),/key/);
  writeFileSync(f.keyFile,'short');
  assert.throws(()=>preview(f),/key/);
  if(process.platform!=='win32'){
    chmodSync(f.keyFile,0o644);
    assert.throws(()=>preview(f),/permissions/);
  }
  writeFileSync(f.reportFile,JSON.stringify({...f.report,demo:true}));
  const get=await running(t,{reportFile:f.reportFile});
  assert.equal((await get('/api/overview')).status,200);
  assert.equal((await get('/api/overview',{host:'127.0.0.1:1'})).status,403);
});
test('only exact GET / HEAD assets and authorized same-origin snapshot are readable',async t=>{
  const f=await setup(t);
  const get=await running(t,f);
  const auth={'x-stardust-preview':ticket(f.key)};
  assert.equal((await get('/api/overview',{'x-stardust-preview':f.key})).status,401);
  for(const path of ['/','/index.html','/theme.css','/scene.js','/console.js','/glass.css','/palette.css','/appearance.js','/pour.js']){
    const res=await get(path);
    assert.equal(res.status,200);
    assert.doesNotMatch(res.text,new RegExp(f.key));
    assert.ok(res.text.length>1000);
    assert.match(res.headers['content-security-policy'],/frame-ancestors 'none'/);
    assert.equal(res.headers['x-content-type-options'],'nosniff');
    assert.ok(!res.headers['access-control-allow-origin']);
  }
  for(const path of ['/api/overview?key='+f.key,'/overview.json','/preview.key','/ticket.mjs','/http.mjs','/shape.mjs',
    '/stardust.sqlite','/../config.json','/%2e%2e/','/src/engine.mjs','/onebot','/.git/config','//api/overview',
    '/api/lab','/desk.js','/lab','/lab/start.mjs','/lab/index.html','/catalog.mjs','/art/other.png','/art/ATTRIBUTION.md'])
    assert.equal((await get(path,auth)).status,404,path);
  for(const method of ['POST','DELETE','OPTIONS','PUT','PATCH']){
    assert.equal((await get('/api/overview',auth,method)).status,405);
  }
  for(const headers of [{origin:'https://example.invalid'},{host:'other.invalid'},{'sec-fetch-site':'cross-site'},{forwarded:'for=example'}]){
    assert.equal((await get('/api/overview',{...auth,...headers})).status,403);
  }
  for(const auth of [{},{'x-stardust-preview':'12'},{'x-stardust-preview':'0'.repeat(64)}])
    assert.equal((await get('/api/overview',auth)).status,401);
  const ok=await get('/api/overview',auth);
  assert.equal(ok.status,200);
  assert.deepEqual(JSON.parse(ok.text),f.report);
  assert.match(ok.headers['cache-control'],/no-store/);
  assert.equal((await get('/api/overview',auth,'HEAD')).text,'');
  assert.doesNotMatch(ok.text,/userId|group:|private:|never-include|example-secret/);
});
test('compressed text assets reproduce every byte, and PNGs always retain their original form',async t=>{
  const get=await running(t,await setup(t));
  const size={plain:0,br:0,gzip:0};
  for(const [name,type] of Object.entries(previewFiles)){
    const path='/'+name;
    const raw=readFileSync(new URL('../preview/'+name,import.meta.url));
    if(type.startsWith('image/')){
      const image=await get(path,{'accept-encoding':'br, gzip'});
      assert.equal(image.headers['content-encoding'],undefined);
      assert.deepEqual(image.bytes,raw);
      continue;
    }
    size.plain+=raw.length;
    for(const [encoding,decode] of [['br',brotliDecompressSync],['gzip',gunzipSync]]){
      const options={'accept-encoding':encoding};
      const res=await get(path,options);
      assert.equal(res.status,200);
      assert.equal(res.headers['content-type'],type);
      assert.equal(res.headers['content-encoding'],encoding);
      assert.equal(res.headers.vary,'Accept-Encoding');
      assert.deepEqual(decode(res.bytes),raw);
      size[encoding]+=res.bytes.length;
      const head=await get(path,options,'HEAD');
      assert.equal(head.bytes.length,0);
      assert.equal(+head.headers['content-length'],res.bytes.length);
      assert.equal(head.headers['content-encoding'],encoding);
    }
  }
  assert.ok(size.br<size.plain/2&&size.gzip<size.plain/2);
});
test('content negotiation respects quality factors, explicit exclusions and identity fallback',async t=>{
  const get=await running(t,await setup(t));
  for(const [value,wanted] of [
    ['gzip, deflate, br','br'],['Br;q=0.1, GZIP; q=0.8','gzip'],['gzip;q=1.0, br;q=0','gzip'],
    ['gzip; q=0, br; q=0',undefined],['br;q=0.2, identity;q=0.7',undefined],['br;q=0,*;q=0.5','gzip'],
    ['br;q=bad,gzip;q=0.1234',undefined],['compress',undefined],['*;q=0, identity',undefined],
    ['identity;q=0, br;q=0, gzip','gzip']
  ]){
    const r=await get('/theme.css',{'accept-encoding':value});
    assert.equal(r.status,200);
    assert.equal(r.headers['content-encoding'],wanted);
  }
  for(const value of ['*;q=0','identity;q=0,gzip;q=0,br;q=0']){
    const res=await get('/scene.js',{'accept-encoding':value});
    assert.equal(res.status,406);assert.equal(res.bytes.length,0);
    assert.match(res.headers['cache-control'],/no-store/);
  }
});
test('revalidation never reuses an entity from a different version or encoding',async t=>{
  const get=await running(t,await setup(t));
  for(const path of ['/theme.css','/console.js','/art/gemini.png']){
    const br={'accept-encoding':'br'};
    const first=await get(path,br);
    const tag=first.headers.etag;
    assert.equal(first.headers['cache-control'],'private, no-cache');
    assert.match(tag,/^"[a-f0-9]{64}"$/);
    for(const match of [tag,'W/'+tag,'"unrelated", '+tag]){
      const check=await get(path,{...br,'if-none-match':match});
      assert.equal(check.status,304);assert.equal(check.bytes.length,0);
      assert.equal(check.headers.etag,tag);
      assert.equal(check.headers['content-length'],first.headers['content-length']);
    }
    const fresh=await get(path,{...br,'if-none-match':'"old"'});
    assert.equal(fresh.status,200);assert.deepEqual(fresh.bytes,first.bytes);
    if(!path.endsWith('.png')){
      const plain=await get(path,{'if-none-match':tag});
      assert.equal(plain.status,200);assert.notEqual(plain.headers.etag,tag);
    }
  }
});
test('the report, anonymous errors and entry page never use the static asset cache',async t=>{
  const f=await setup(t);
  const get=await running(t,f);
  const accept={'accept-encoding':'gzip, br','if-none-match':'*'};
  const auth={'x-stardust-preview':ticket(f.key)};
  for(const [path,headers,status] of [['/api/overview',auth,200],['/api/overview',{},401],['/missing',{},404],['/',{},200]]){
    const r=await get(path,{...accept,...headers});
    assert.equal(r.status,status);
    assert.equal(r.headers.etag,undefined);
    assert.equal(r.headers['cache-control'],'private, no-store');
    if(path==='/')assert.doesNotMatch(brotliDecompressSync(r.bytes).toString(),new RegExp(f.key));
    else{
      assert.equal(r.headers['content-encoding'],undefined);
      if(status===200)assert.deepEqual(JSON.parse(r.text),f.report);
      else assert.equal(r.bytes.length,0);
    }
  }
});
function makePreview(f,destination){
  if(process.platform==='linux')return stagePreview({folder:f.input.out,destination});
  // Only Linux uses the systemd template. Exercise the actual publisher,
  // renderer and filesystem with a minimal installed directory elsewhere.
  mkdirSync(destination,{mode:0o700});
  mkdirSync(join(destination,'site'),{mode:0o700});
  writeFileSync(join(destination,'site','http.mjs'),readFileSync(new URL('../preview/http.mjs',import.meta.url)));
  writeFileSync(join(destination,'preview.key'),f.key,{mode:0o600});
  writeFileSync(join(destination,'overview.json'),JSON.stringify(f.report),{mode:0o600});
}
test('one existing tunnel reads the new verified summary and the preview directory has no new files',async t=>{
  const f=await setup(t);
  const destination=join(f.base,'preview');
  makePreview(f,destination);
  const list=readdirSync(destination);
  const keyFile=join(destination,'preview.key');
  const key=readFileSync(keyFile,'utf8').trim();
  const auth={'x-stardust-preview':ticket(key)};
  const get=await running(t,{reportFile:join(destination,'overview.json'),keyFile});
  assert.deepEqual(JSON.parse((await get('/api/overview',auth)).text),f.report);
  const folder=join(f.base,'next');
  const next=await migrate({...f.input,out:folder,at:f.report.at+60000});
  const result=publishPreview({folder,destination});
  assert.deepEqual(result,{previousAt:f.report.at,at:next.at,events:next.totals.events,checks:13});
  assert.deepEqual(JSON.parse((await get('/api/overview',auth)).text),next);
  assert.equal(readFileSync(keyFile,'utf8').trim(),key);
  assert.deepEqual(readdirSync(destination),list);
  assert.throws(()=>publishPreview({folder,destination}),/newer/);
  assert.throws(()=>publishPreview({folder:f.input.out,destination}),/newer/);
  assert.deepEqual(readdirSync(destination),list);
  assert.deepEqual(JSON.parse((await get('/api/overview',auth)).text),next);
});
test('a failed upload, conflicting writer or unexplained outgoing item leaves the working preview alone',async t=>{
  const f=await setup(t);
  const destination=join(f.base,'preview');
  makePreview(f,destination);
  const target=join(destination,'overview.json'),lock=join(destination,'.overview.next');
  const before=readFileSync(target);
  const folder=join(f.base,'newer');
  await migrate({...f.input,out:folder,at:f.report.at+1000});
  writeFileSync(lock,'other writer',{mode:0o600});
  assert.throws(()=>publishPreview({folder,destination}),{code:'EEXIST'});
  assert.equal(readFileSync(lock,'utf8'),'other writer');
  unlinkSync(lock);
  writeFileSync(join(folder,'overview.json'),JSON.stringify(f.report));
  assert.throws(()=>publishPreview({folder,destination}));
  const db=new DatabaseSync(join(f.input.source,'messages.sqlite'));
  try{db.exec("UPDATE outbox SET state='pending'");}finally{db.close();}
  const pending=join(f.base,'pending');
  await migrate({...f.input,out:pending,at:f.report.at+2000});
  assert.throws(()=>publishPreview({folder:pending,destination}),/legacy output/);
  assert.throws(()=>publishPreview({folder:pending,destination,statisticsOnly:true}),/legacy output/);
  assert.throws(()=>publishPreview({folder:pending,destination:pending}),/isolated/);
  assert.deepEqual(readFileSync(target),before);
  assert.equal(existsSync(lock),false);
});
test('an uncertain historical delivery can be counted without preparing a working copy or changing the evidence',async t=>{
  const f=await setup(t);
  const destination=join(f.base,'preview');
  makePreview(f,destination);
  const db=new DatabaseSync(join(f.input.source,'messages.sqlite'));
  try{db.exec("UPDATE outbox SET state='unknown', id='private-unconfirmed-operation'");}finally{db.close();}
  const folder=join(f.base,'uncertain');
  await migrate({...f.input,out:folder,at:f.report.at+2000});
  const evidence=join(folder,'stardust.sqlite');
  const bytes=readFileSync(evidence);
  assert.throws(()=>publishPreview({folder,destination}),/legacy output/);
  assert.throws(()=>stagePreview({folder,destination:join(f.base,'another')}),/legacy output/);
  assert.throws(()=>rehearse(folder),/unresolved/);
  for(const offline of [false,true]){
    const target=join(f.base,'blocked');
    assert.throws(()=>prepareWorkspace({folder,target,offline,now:f.report.at+3000}),/unresolved/);
    assert(!existsSync(target));
  }
  const result=rehearse(folder,{statisticsOnly:true});
  assert.equal(result.pendingReview,1);
  assert.equal(result.sourceUnchanged,true);
  assert.equal(result.bootCopy,false);
  assert.equal(result.workRemoved,false);
  assert.equal(result.controls,undefined);
  assert.equal(result.records,f.report.totals.events);
  assert.throws(()=>publishPreview({folder,destination,statisticsOnly:'true'}));
  publishPreview({folder,destination,statisticsOnly:true});
  const raw=readFileSync(join(destination,'overview.json'),'utf8');
  assert.equal(JSON.parse(raw).totals.ackRequired,1);
  assert(!raw.includes('private-unconfirmed-operation'));
  assert.deepEqual(readFileSync(evidence),bytes);
  assert.throws(()=>publishPreview({folder,destination,statisticsOnly:true}),/newer/);
});
test('statistics mode still rejects in-flight, unidentified and mixed legacy actions',async t=>{
  const f=await setup(t);
  for(const [index,state] of ['sending',null,'unexpected'].entries()){
    const db=new DatabaseSync(join(f.input.source,'messages.sqlite'));
    try{
      db.exec("DELETE FROM outbox; INSERT INTO outbox VALUES('first','unknown',1)");
      db.prepare("INSERT INTO outbox VALUES('other',?,2)").run(state);
    }finally{db.close();}
    const folder=join(f.base,'mixed-'+index);
    const report=await migrate({...f.input,out:folder,at:f.report.at+1000+index});
    assert.equal(report.totals.ackRequired,2);
    assert.throws(()=>verifyPreview(folder,{statisticsOnly:true}),/legacy output/);
    assert.throws(()=>rehearse(folder,{statisticsOnly:true}),/legacy output/);
  }
});
test('a missing, malformed, unsafe or replayed report is never served as current and recovery needs no restart',async t=>{
  const f=await setup(t);
  const get=await running(t,f);
  const auth={'x-stardust-preview':ticket(f.key)};
  const path='/api/overview';
  const blocked=async()=>{
    assert.equal((await get(path)).status,401);
    const failure=await get(path,auth);
    assert.equal(failure.status,503);
    assert.equal(failure.text,'');
    assert.equal((await get(path,auth,'POST')).status,405);
    assert.equal((await get('/.overview.next',auth)).status,404);
    assert.equal((await get('/')).status,200);
  };
  unlinkSync(f.reportFile);
  await blocked();
  const write=x=>writeFileSync(f.reportFile,JSON.stringify(x),{mode:0o600});
  for(const patch of [{demo:true},{at:f.report.at-1},{extra:'private material'},
    {integrations:{...f.report.integrations,send:true}},{preferences:{...f.report.preferences,wake:99}}]){
    write({...f.report,...patch});
    await blocked();
  }
  writeFileSync(f.reportFile,'{');
  await blocked();
  const later={...f.report,at:f.report.at+5000};
  write(later);
  assert.deepEqual(JSON.parse((await get(path,auth)).text),later);
  write(f.report);
  await blocked();
  write(later);
  assert.equal((await get(path,auth,'HEAD')).status,200);
});
test('a public demo cannot upgrade into a private report after startup',async t=>{
  const f=await setup(t);
  const demo={...f.report,demo:true};
  writeFileSync(f.reportFile,JSON.stringify(demo));
  const get=await running(t,{reportFile:f.reportFile});
  writeFileSync(f.reportFile,JSON.stringify({...f.report,at:f.report.at+1000}));
  assert.deepEqual(JSON.parse((await get('/api/overview')).text),demo);
});
test('preview reload and publication reject links and loose permissions on the host',{skip:process.platform==='win32'},async t=>{
  const f=await setup(t);
  const destination=join(f.base,'preview');
  makePreview(f,destination);
  const reportFile=join(destination,'overview.json');
  const keyFile=join(destination,'preview.key');
  const get=await running(t,{reportFile,keyFile});
  const auth={'x-stardust-preview':ticket(readFileSync(keyFile,'utf8').trim())};
  const folder=join(f.base,'next');
  await migrate({...f.input,out:folder,at:f.report.at+1000});
  chmodSync(reportFile,0o644);
  assert.equal((await get('/api/overview',auth)).status,503);
  assert.throws(()=>publishPreview({folder,destination}),/permissions/);
  unlinkSync(reportFile);
  linkSync(join(folder,'overview.json'),reportFile);
  assert.equal((await get('/api/overview',auth)).status,503);
  assert.throws(()=>publishPreview({folder,destination}),/target/);
  unlinkSync(reportFile);
  symlinkSync(join(folder,'overview.json'),reportFile);
  assert.equal((await get('/api/overview',auth)).status,503);
  assert.throws(()=>publishPreview({folder,destination}),/target/);
  assert.equal(existsSync(join(destination,'.overview.next')),false);
});
function terminal(){
  const input=new EventEmitter(),logged=[];
  let closed=false;
  input.close=()=>{if(!closed){closed=true;input.emit('close');}};
  const report={at:1000,totals:{events:2}};
  const session={report,read:async()=>report,closed:new Promise(()=>{})};
  return {input,logged,session,print:line=>logged.push(line),type:s=>input.emit('line',s)};
}
test('publishing requires an explicit terminal command and drops repeated input while a refresh is in flight',async()=>{
  const ui=terminal();
  let calls=0;
  const work=waitForInput({...ui,publish:async()=>{
    calls++;
    ui.session.read=async()=>({at:2000,totals:{events:4}});
  }});
  ui.type('u extra');
  ui.type('u;echo foo');
  assert.equal(calls,0);
  ui.type(' U ');ui.type('u');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls,1);
  assert.match(ui.logged.at(-1),/4 条消息记录.*页面点击刷新/);
  ui.type('');
  await work;
  assert.equal(ui.input.listenerCount('line'),0);
  assert.equal(ui.input.listenerCount('SIGINT'),0);
});
test('the read-only launcher never publishes, and failed or unchanged updates do not announce success',async()=>{
  const view=terminal();
  view.session.read=()=>assert.fail('a viewer cannot request an update');
  const exit=waitForInput(view);
  view.type('u');
  await exit;
  for(const publish of [async()=>{},async()=>{throw new Error('private details');}]){
    const ui=terminal();
    const running=waitForInput({...ui,publish});
    ui.type('u');
    await new Promise(resolve=>setImmediate(resolve));
    assert.match(ui.logged.at(-1),/无法确认更新/);
    assert.doesNotMatch(ui.logged.join(''),/private details|页面点击刷新/);
    ui.input.emit('SIGINT');
    await running;
  }
});
test('an unavailable terminal read never starts a copy and can be retried in the same window',async()=>{
  const ui=terminal();
  let copies=0;
  const read=ui.session.read;
  ui.session.read=()=>{throw new Error('closed');};
  const running=waitForInput({...ui,publish:async()=>{copies++;}});
  ui.type('U');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(copies,0);
  ui.session.read=read;
  ui.type('U');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(copies,1);
  ui.type('');
  await running;
});
function desktopHeaders(desk){
  return {'x-stardust-preview':new URLSearchParams(new URL(desk.openURL()).hash.slice(1)).get('key')};
}
test('the desktop viewer serves the checked first page locally, then reads the latest report on demand',async t=>{
  const {report}=await setup(t);
  let reads=0;
  const newer={...report,at:report.at+1000};
  const desk=await startDesktop({report,read:async()=>{reads++;return newer;}},{port:0});
  t.after(()=>desk.stop());
  const url=desk.origin+'/api/overview';
  const headers=desktopHeaders(desk);
  assert.equal(new URL(desk.origin).hostname,'127.0.0.1');
  for(const path of ['/','/console.js','/theme.css','/art/gemini.png']){
    const r=await fetch(desk.origin+path);
    assert.equal(r.status,200);await r.arrayBuffer();
  }
  assert.equal((await fetch(url)).status,401);
  assert.equal((await fetch(url,{headers,method:'POST'})).status,405);
  assert.equal((await fetch(desk.origin+'/api/update-preview',{headers})).status,404);
  assert.equal((await fetch(url,{headers:{...headers,origin:'http://127.0.0.1:1'}})).status,403);
  assert.deepEqual(await desk.check(),report);
  assert.equal(reads,0);
  assert.deepEqual(await desk.check(),newer);
  assert.equal(reads,1);
});
test('two desktop launches never share tickets, tolerate a busy port and release it on close',async t=>{
  const {report}=await setup(t);
  const data={report,read:async()=>report};
  const a=await startDesktop(data,{port:0});
  t.after(()=>a.stop());
  const port=Number(new URL(a.origin).port);
  const b=await startDesktop(data,{port});
  t.after(()=>b.stop());
  assert.equal(b.fallback,true);
  assert.notEqual(a.origin,b.origin);
  assert.equal((await fetch(b.origin+'/api/overview',{headers:desktopHeaders(a)})).status,401);
  assert.deepEqual(await b.check(),report);
  await Promise.all([a.stop(),a.stop()]);
  const c=await startDesktop(data,{port});
  t.after(()=>c.stop());
  assert.equal(c.origin,a.origin);
  assert.equal(c.fallback,false);
  assert.equal((await fetch(c.origin+'/api/overview',{headers:desktopHeaders(a)})).status,401);
  assert.deepEqual(await c.check(),report);
});
test('the local viewer rejects malformed, stale and unauthorized upstream reads without exposing their contents',async t=>{
  const {report}=await setup(t);
  const queue=[{...report,extra:'private detail'},{...report,at:report.at-1},
    {...report,demo:true},{...report,integrations:{...report.integrations,send:true}},
    new Error('internal host data'),Object.assign(new Error('expired'),{code:'PREVIEW_DENIED'})];
  const desk=await startDesktop({report,read:async()=>{
    const value=queue.shift();
    if(value instanceof Error)throw value;
    return value??{...report,at:report.at+3000};
  }},{port:0});
  t.after(()=>desk.stop());
  assert.deepEqual(await desk.check(),report);
  for(const status of [503,503,503,503,503,401]){
    const res=await fetch(desk.origin+'/api/overview',{headers:desktopHeaders(desk)});
    assert.equal(res.status,status);
    assert.equal(await res.text(),'');
    assert.match(res.headers.get('cache-control'),/no-store/);
  }
  assert.equal((await desk.check()).at,report.at+3000);
  await assert.rejects(startDesktop({report:{...report,demo:true},read:async()=>report},{port:0}));
  await assert.rejects(startDesktop({report,read:async()=>report},{port:1}));
});
test('concurrent desktop reads share one upstream request, and disconnect closes the local listener',async t=>{
  const {report}=await setup(t);
  let calls=0,finish,disconnect;
  const closed=new Promise(resolve=>{disconnect=resolve;});
  const desk=await startDesktop({report,closed,read:()=>{
    calls++;
    return new Promise(resolve=>{finish=resolve;});
  }},{port:0});
  t.after(()=>desk.stop());
  await desk.check();
  const a=desk.check(),b=desk.check();
  for(let i=0;!finish&&i<100;i++)await new Promise(r=>setTimeout(r,5));
  await new Promise(r=>setTimeout(r,60));
  assert.equal(calls,1);
  finish({...report,at:report.at+2000});
  assert.deepEqual(await a,await b);
  disconnect();
  await new Promise(resolve=>setImmediate(resolve));
  await assert.rejects(fetch(desk.origin+'/',{signal:AbortSignal.timeout(1500)}));
});
test('reject unexpected text, state or counts before exporting an aggregate',async t=>{
  const f=await setup(t);
  for(const hack of [
    x=>x.actor='hidden',x=>x.rooms[0].type='private:123',x=>x.rooms[0].lastDay='2025-02-31',
    x=>x.verification.results[1].section='sensitive',x=>x.verification.results[0].target++,
    x=>x.integrations.send=true,x=>x.preferences.owner='101',x=>x.cabin.activity='unapproved',
    x=>x.activity.days.splice(1,1),x=>x.totals.people++,x=>x.totals.events='123',x=>x.totals.recalled=88,
    x=>x.activity.days[0].date=x.activity.days[1].date,x=>x.preferences.cooldown=-1,x=>x.demo='yes',
    x=>x.readiness.stickerFiles=1,x=>x.readiness.trends.up=x.totals.events+1,x=>x.readiness.trends.label='person',
    x=>x.readiness.voiceHour=123456,x=>x.readiness.fishHold='false',x=>x.readiness.timeGuard=0,
    x=>x.readiness.path='file',x=>x.format=1,x=>delete x.readiness
  ]){
    const draft=structuredClone(f.report);hack(draft);
    assert.throws(()=>validateReport(draft));
    assert.throws(()=>renderOffline(Buffer.from(JSON.stringify(draft))));
  }
  assert.throws(()=>decodeReport(Buffer.from('{"token":"should not appear"}')),/Invalid anonymous/);
  assert.throws(()=>decodeReport(Buffer.alloc(2100000)));
});
test('each illustrated cover is served in its original byte form and participates in offline packaging',async t=>{
  const f=await setup(t);
  const get=await running(t,f);
  const page=renderOffline(readFileSync(f.reportFile));
  assert.deepEqual(portraits,['art/gemini.png','art/kimi.png','art/claude.png','art/qwen.png','art/glm.png','art/grok.png','art/minimax.png']);
  assert.equal((page.match(/data:image\/png;base64,/g)||[]).length,portraits.length);
  for(const name of portraits){
    const res=await get('/'+name);
    assert.equal(res.status,200);
    assert.equal(res.headers['content-type'],'image/png');
    assert.deepEqual(res.bytes,readFileSync(new URL('../preview/'+name,import.meta.url)));
    assert.equal(res.bytes.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
    assert.ok(page.includes('data:image/png;base64,'+res.bytes.toString('base64')));
    const head=await get('/'+name,{},'HEAD');
    assert.equal(+head.headers['content-length'],res.bytes.length);
    assert.equal(head.bytes.length,0);
  }
  assert.doesNotMatch(page,/url\(["']?\.\/art\//);
  assert.match(page,/ZipZipPipe/);
  assert.match(page,/CC BY-NC-SA 4\.0/);
});
test('the appearance upgrade preserves validated presentation settings even without writable storage',()=>{
  const script=readFileSync(new URL('../preview/appearance.js',import.meta.url),'utf8');
  const boot=script.slice(0,script.indexOf('  const createButton='))+'})();';
  const load=(prefs,{remote=true,readOnly=false,reduce=false}={})=>{
    const dataset=remote?{remote:'true'}:{},styles={},writes=[];
    const document={documentElement:{dataset,style:{setProperty:(name,value)=>{styles[name]=value;}}},getElementById:()=>null};
    const localStorage={
      getItem:()=>JSON.stringify(prefs),
      setItem:(key,value)=>{if(readOnly)throw new Error('unavailable');writes.push([key,JSON.parse(value)]);}
    };
    runInNewContext(boot,{document,localStorage,matchMedia:key=>({matches:reduce&&key.includes('transparency')})},{timeout:1000});
    return {dataset,styles,writes};
  };
  const before={mode:'dark',art:'kimi',accent:'tide',wide:true,solid:true,illustrations:true,sound:true,frost:83,edition:2};
  const old={...before,skin:'retired',unknown:'ignore'};
  const {dataset,styles,writes}=load(old);
  assert.deepEqual(writes,[['stardust-appearance-v1',before]]);
  assert.deepEqual(load(before).writes,[]);
  assert.deepEqual(load(old,{readOnly:true}).dataset,dataset);
  assert.equal(dataset.palette,'tide');
  assert.equal(dataset.theme,'dark');
  assert.equal(dataset.solid,'true');
  assert.equal(styles['--frost-position'],'83%');
  const invalid=load({art:'constructor',accent:'unknown',mode:'unknown',frost:101,illustrations:1});
  assert.equal(invalid.dataset.palette,'gemini');
  assert.equal(invalid.dataset.illustrations,'false');
  assert.equal(invalid.dataset.solid,'false');
  assert.equal(invalid.styles['--frost-position'],'22%');
  assert.ok(parseFloat(invalid.styles['--frost-radius'])<6);
  assert.ok(parseFloat(invalid.styles['--frost-fill'])<25);
  assert.equal(load(null,{remote:false,reduce:true}).dataset.solid,'true');
  assert.equal(load({solid:false,frost:0},{remote:false,reduce:true}).dataset.solid,'false');
  for(const frost of [0,100])assert.equal(load({frost}).styles['--frost-position'],frost+'%');
});
test('the closing appearance dialog retains its column layout after losing the open attribute',()=>{
  const css=readFileSync(new URL('../preview/glass.css',import.meta.url),'utf8');
  const body=css.match(/(?:^|\n)#appearanceDialog\s*\{([^}]+)\}/)?.[1]??'';
  assert.match(body,/flex-direction:\s*column\b/);
  assert.match(body,/align-items:\s*stretch\b/);
  assert.doesNotMatch(body,/display:\s*flex\b/);
  assert.match(css,/#appearanceDialog\[open\]\s*\{[^}]*display:\s*flex\b/);
});
test('a late close cannot reset a reopened appearance preview or steal focus from the next view',()=>{
  const script=readFileSync(new URL('../preview/appearance.js',import.meta.url),'utf8');
  const start=script.indexOf('  let panelOffset='),end=script.indexOf('  darkOS.addEventListener',start);
  assert.ok(start>=0&&end>start);
  const events={},classes=new Set(),content={scrollTop:0},body={};
  let dialog=null,label;
  const document={body,activeElement:body,querySelector:()=>dialog};
  const focusable=()=>({focus(){document.activeElement=this;}});
  const styleButton={...focusable(),addEventListener:(key,handler)=>{events[key]=handler;}};
  const next=focusable(),back=focusable(),outside=focusable();
  const panel={
    open:false,
    contains:node=>node===next||node===back,
    classList:{remove:key=>classes.delete(key),toggle:(key,on)=>on?classes.add(key):classes.delete(key)},
    setAttribute:(key,value)=>{if(key==='aria-labelledby')label=value;},
    querySelector:selector=>selector==='.look-scroll'?content:next,
    showModal(){this.open=true;dialog=this;},
    addEventListener:(key,handler)=>{events['panel-'+key]=handler;}
  };
  const button={addEventListener(){}};
  const peek=runInNewContext(script.slice(start,end)+'\npeek;',{
    document,panel,window:{},styleButton,fold:button,switcher:button,pour(){},controls(){},
    get:key=>key==='lookPreview'?back:null
  },{timeout:1000});
  const close=()=>{panel.open=false;dialog=null;document.activeElement=body;};
  events.click();
  content.scrollTop=147;
  peek(true);content.scrollTop=0;peek(false);
  assert.equal(content.scrollTop,147);
  assert.equal(document.activeElement,back);
  peek(true);close();events.click();
  assert.equal(label,'look-title');assert.equal(content.scrollTop,0);
  assert.equal(classes.has('peek'),false);
  peek(true);events['panel-close']();
  assert.equal(label,'coverLabel');assert.ok(classes.has('peek'));
  assert.equal(document.activeElement,next);
  close();outside.focus();events['panel-close']();
  assert.equal(document.activeElement,outside);
  next.focus();dialog=button;events['panel-close']();
  assert.equal(document.activeElement,next);
  dialog=null;events['panel-close']();
  assert.equal(document.activeElement,styleButton);
  back.focus();events['panel-close']();
  assert.equal(document.activeElement,styleButton);
  document.activeElement=body;events['panel-close']();
  assert.equal(document.activeElement,styleButton);
});
test('both front ends share all palette assets and do not load undeclared covers',()=>{
  const load=name=>readFileSync(new URL('../'+name,import.meta.url),'utf8');
  const css=cssFiles.map(file=>load('preview/'+file)).join('\n');
  for(const file of ['preview/index.html','lab/index.html']){
    const sheets=[...load(file).matchAll(/<link rel="stylesheet" href="\.\/([^"]+)"/g)].map(m=>m[1]);
    assert.deepEqual(sheets.filter(n=>n!=='desk.css'),cssFiles);
    assert.equal(sheets.at(-1),'palette.css');
  }
  const art=[...css.matchAll(/url\(["']?\.\/(art\/[a-z]+\.png)/g)].map(m=>m[1]);
  assert.deepEqual(art.sort(),[...portraits].sort());
  for(const file of portraits){
    const key=file.slice(4,-4);
    assert.ok(css.includes('[data-palette='+key+']'));
    assert.ok(css.includes('[data-art='+key+'] .cover-art'));
    assert.ok(css.includes('[data-value='+key+'] .thumb'));
    assert.ok(load('preview/art/ATTRIBUTION.md').includes(file.slice(4)));
  }
});
test('cover colors change independently of the time selected on the coast page',()=>{
  const code=readFileSync(new URL('../preview/scene.js',import.meta.url),'utf8');
  const dataset={theme:'light',art:'claude'};
  const window={};
  runInNewContext(code,{window,document:{documentElement:{dataset}}},{timeout:1500});
  const draw=time=>window.drawStardustCoast(time).replaceAll(/c\d+-/g,'coast-');
  const coastalViews=['morning','evening','night'].map(draw);
  const light=draw('daylight');
  assert.match(light,/var\(--coast-0,/);
  for(const art of coastalViews)assert.doesNotMatch(art,/var\(--coast-/);
  Object.assign(dataset,{theme:'dark',art:'glm'});
  assert.deepEqual(['morning','evening','night'].map(draw),coastalViews);
  assert.notEqual(draw('daylight'),light);
});
test('the appearance controller runs after its rendering helpers in both preview builds',async t=>{
  const f=await setup(t);
  const get=await running(t,f);
  const html=(await get('/')).text;
  const external=[...html.matchAll(/<script src="\.\/([^"]+)" defer><\/script>/g)].map(m=>m[1]);
  assert.deepEqual(external,['scene.js','pour.js','appearance.js','pulse.js','console.js']);
  const offline=renderOffline(readFileSync(f.reportFile));
  let prev=0;
  for(const file of external){
    const res=await get('/'+file);
    assert.equal(res.headers['content-type'],previewFiles[file]);
    const pos=offline.indexOf(res.text.replace(/\r\n?/g,'\n'));
    assert.ok(pos>prev,file);
    prev=pos;
  }
});
test('offline build binds the embedded scripts and does not include credentials or remote resources',async t=>{
  const f=await setup(t);
  const page=renderOffline(readFileSync(f.reportFile));
  assert.ok(!page.includes(f.key));
  const script=page.match(/<script>([\s\S]+?)<\/script>/)[1];
  const hash=createHash('sha256').update(script).digest('base64');
  assert.ok(page.includes("script-src 'sha256-"+hash+"'"));
  assert.match(page,/connect-src 'none'/);
  assert.match(page,/window\.STARDUST_SNAPSHOT=/);
  assert.doesNotMatch(page,/<script src|<link rel="stylesheet"|example-secret|private:101|never-include/);
});
test('browser tickets rotate, expire and never authorize with the master key',()=>{
  const duration=30*60*1000,now=20*duration;
  const key=randomBytes(32).toString('hex');
  const value=ticket(key,now);
  assert.notEqual(key,value);
  assert.equal(authorized(key,value,now+2*duration-1),true);
  assert.equal(authorized(key,value,now+2*duration),false);
  assert.equal(authorized(key,value,now-1),false);
  assert.equal(authorized(key,key,now),false);
  assert.equal(authorized(key,undefined,now),false);
});
