import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes,createHash } from 'node:crypto';
import { readFileSync,writeFileSync,mkdtempSync,rmSync,chmodSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { request } from 'node:http';
import { once } from 'node:events';
import { runInNewContext } from 'node:vm';
import { buildExample } from '../fixtures/source.mjs';
import { migrate } from '../tools/migrate.mjs';
import { renderOffline } from '../tools/pack.mjs';
import { preview } from '../preview/http.mjs';
import { previewFiles, portraits, cssFiles } from '../preview/catalog.mjs';
import { ticket,authorized } from '../preview/ticket.mjs';
import { validateReport, decodeReport } from '../preview/shape.mjs';

async function setup(t){
  const base=mkdtempSync(join(tmpdir(),'dust-view-'));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const f=buildExample(base);
  const report=await migrate(f);
  const reportFile=join(f.out,'overview.json');
  const keyFile=join(f.out,'key');
  const key=randomBytes(32).toString('hex');
  writeFileSync(keyFile,key+'\n',{mode:0o600});
  return {report,reportFile,keyFile,key};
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
  assert.deepEqual(external,['scene.js','pour.js','appearance.js','console.js']);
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
