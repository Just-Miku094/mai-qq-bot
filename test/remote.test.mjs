import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { createServer, request } from 'node:http';
import { connectionCheck } from '../deploy/remote/health.mjs';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildExample } from '../fixtures/source.mjs';
import { migrate } from '../tools/migrate.mjs';
import { createAccess, accessControl } from '../deploy/remote/access.mjs';
import { remoteHandler } from '../deploy/remote/web.mjs';
import { plainHandler } from '../deploy/remote/edge.mjs';
import { requestSnapshot, snapshotBridge } from '../deploy/remote/snapshot.mjs';

const origin='https://console.invalid:8443';
const host=new URL(origin).host;
const intent={origin,'x-stardust-intent':'console'};
const credentials=await createAccess();
const createTemp=t=>{
  const path=mkdtempSync(join(tmpdir(),'dust-web-'));
  t.after(()=>rmSync(path,{recursive:true,force:true}));
  return path;
};
async function fixture(t){
  const input=buildExample(createTemp(t));
  await migrate(input);
  const report=JSON.parse(readFileSync(join(input.out,'overview.json')));
  assert(!Object.hasOwn(report,'demo'));
  return report;
}
async function serve(t,handler,encrypted=true){
  // Loopback harness for the request handler. Real TLS is verified
  // separately at deployment without bundling a private test certificate.
  const server=createServer((req,res)=>{
    if(encrypted)req.socket.encrypted=true;
    return handler(req,res);
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>new Promise(done=>server.close(done)));
  return (path,{headers={},method='GET',body}={})=>new Promise((resolve,reject)=>{
    const payload=body===undefined?'':JSON.stringify(body);
    const req=request({hostname:'127.0.0.1',port:server.address().port,path,method,agent:false,
      headers:{host,...(body?{'content-type':'application/json','content-length':Buffer.byteLength(payload)}:{}),...headers}},res=>{
      const chunks=[];
      res.on('data',chunk=>chunks.push(chunk));
      res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,text:Buffer.concat(chunks).toString()}));
    });
    req.on('error',reject);req.end(payload);
  });
}
const login=async(web,stay=false)=>web('/session',{method:'POST',headers:intent,body:{code:credentials.code,stay}});
const webFor=(t,snapshot,canPublish=false)=>serve(t,remoteHandler({origin,verifier:credentials.verifier,snapshot,canPublish}));

test('device codes are random, normalized and verified without storing the code',async()=>{
  const {code,verifier}=credentials;
  assert.match(code,/^[A-HJ-NP-Z2-9]{5}(?:-[A-HJ-NP-Z2-9]{5}){4}$/);
  assert.notEqual((await createAccess()).code,code);
  assert(!verifier.includes(code));
  assert.throws(()=>accessControl(code));
  const auth=accessControl(verifier);
  const s=await auth.login('one',code.toLowerCase().replaceAll('-',' '),false);
  assert.equal(s.status,204);
  assert.match(s.cookie,/^__Host-stardust=[a-f0-9]{64}; Path=\/; Secure; HttpOnly; SameSite=Strict$/);
  assert(auth.check(s.cookie));
  assert(!auth.check(s.cookie+'; '+s.cookie));
  assert(!auth.check(s.cookie.replace('__Host-','')));
  assert.equal((await auth.login('two',code,null)).status,400);
});
test('session rotation, expiry and revocation bound remembered devices',async()=>{
  let now=100;
  const auth=accessControl(credentials.verifier,()=>now);
  const first=(await auth.login('one',credentials.code,false)).cookie;
  const other=(await auth.login('two',credentials.code,false)).cookie;
  const second=(await auth.login('one',credentials.code,true,first)).cookie;
  assert(!auth.check(first));
  assert.match(second,/Max-Age=1209600/);
  now+=12*3600_000;
  assert(!auth.check(other));assert(auth.check(second));
  now+=14*24*3600_000;
  assert(!auth.check(second));
  const third=(await auth.login('one',credentials.code,false)).cookie;
  assert.match(auth.logout(third),/Max-Age=0/);
  assert(!auth.check(third));
});
test('login retries are bounded per device and globally',async()=>{
  let now=0;
  const auth=accessControl(credentials.verifier,()=>now);
  for(let i=0;i<6;i++)assert.equal((await auth.login('one','',false)).status,401);
  assert.deepEqual(await auth.login('one',credentials.code,false),{status:429,seconds:300});
  for(let i=0;i<30;i++)assert.equal((await auth.login('other-'+i,'',false)).status,401);
  assert.equal((await auth.login('two',credentials.code,false)).status,429);
  now+=301_000;
  assert.equal((await auth.login('one',credentials.code,false)).status,204);
});
test('the unencrypted port accepts a fixed redirect and a proof, never a console request',async t=>{
  const dir=createTemp(t);
  const token=randomBytes(24).toString('base64url');
  const proof=token+'.'+randomBytes(32).toString('base64url');
  writeFileSync(join(dir,token),proof);
  const web=await serve(t,plainHandler(origin,dir),false);
  const r=await web('/');
  assert.equal(r.status,302);assert.equal(r.headers.location,origin+'/');assert.equal(r.text,'');
  assert.equal((await web('/',{headers:{host:'other.invalid'}})).status,400);
  const path='/.well-known/acme-challenge/'+token;
  assert.equal((await web(path)).text,proof);
  assert.equal((await web(path,{method:'HEAD'})).text,'');
  writeFileSync(join(dir,token),'wrong');
  assert.equal((await web(path)).status,404);
  for(const url of ['/api/overview','/session','/index.html',path+'?extra','/art/gemini.png']){
    assert.equal((await web(url)).status,404);
    assert.equal((await web(url,{method:'POST'})).status,400);
  }
});
test('private aggregate is only readable through an exact, authenticated HTTPS origin',async t=>{
  const report=await fixture(t);
  let reads=0;
  const web=await webFor(t,async update=>{assert(!update);reads++;return Buffer.from(JSON.stringify(report));});
  const sign=await web('/');
  assert.equal(sign.status,200);assert.match(sign.text,/登录控制台/);
  assert.doesNotMatch(sign.text,/console\.js|overview|\/art\//);
  assert(!sign.text.includes(credentials.code));
  assert.match(sign.headers['cache-control'],/no-store/);
  assert.match(sign.headers['content-security-policy'],/frame-ancestors 'none'/);
  assert.equal((await web('/api/overview')).status,401);
  for(const path of ['/api/overview?session=1','/overview.json','/preview.key','/app.mjs','/console.js','/session?extra','/api/lab','/art/gemini.png'])
    assert.equal((await web(path)).status,404,path);
  const body={code:credentials.code,stay:true};
  for(const headers of [{origin},{...intent,origin:'https://second.invalid'},{...intent,host:'other.invalid'},
      {...intent,forwarded:'opaque'},{...intent,'sec-fetch-site':'cross-site'}])
    assert.equal((await web('/session',{headers,method:'POST',body})).status,403);
  assert.equal((await web('/session',{method:'POST',headers:intent,body:{...body,extra:true}})).status,400);
  assert.equal(reads,0);
  const session=await login(web,true);
  assert.equal(session.status,204);
  const cookie=session.headers['set-cookie'][0].split(';')[0];
  const headers={cookie};
  assert.equal((await web('/session',{headers,method:'HEAD'})).status,204);
  const app=await web('/',{headers});
  assert.match(app.text,/data-remote="true"/);
  assert.doesNotMatch(app.text,/__Host-stardust/);
  assert.equal((await web('/api/overview',{headers:{cookie,origin:'null'}})).status,403);
  const r=await web('/api/overview',{headers});
  assert.equal(r.status,200);assert.deepEqual(JSON.parse(r.text),report);
  assert.match(r.headers['cache-control'],/no-store/);
  assert.equal(r.headers['content-encoding'],undefined);
  assert.equal((await web('/api/overview',{headers:{cookie,...intent},method:'POST'})).status,405);
  assert.equal((await web('/api/snapshot',{headers:{cookie,...intent},method:'POST'})).status,404);
  assert.equal((await web('/logout',{headers,method:'POST'})).status,403);
  assert.equal((await web('/logout',{headers:{cookie,...intent},method:'POST'})).status,204);
  assert.equal((await web('/api/overview',{headers})).status,401);
  assert.equal(reads,1);
});
test('secure handler refuses plaintext even with a correct origin',async t=>{
  const web=await serve(t,remoteHandler({origin,verifier:credentials.verifier}),false);
  assert.equal((await web('/')).status,403);
  assert.equal((await login(web)).status,403);
});
test('snapshot publication is explicit, has no parameters and cannot race another publication',async t=>{
  const report=await fixture(t);
  let actions=0,release;
  const wait=new Promise(done=>{release=done;});
  let started;
  const entering=new Promise(done=>{started=done;});
  const web=await webFor(t,async update=>{
    if(update){actions++;started();await wait;}
    return Buffer.from(JSON.stringify(report));
  },true);
  const path='/api/snapshot',method='POST';
  assert.equal((await web(path)).status,405);
  assert.equal((await web(path,{headers:intent,method})).status,401);
  const cookie=(await login(web)).headers['set-cookie'][0].split(';')[0];
  const headers={cookie,...intent};
  assert.equal((await web(path,{method,headers:{cookie}})).status,403);
  assert.equal((await web(path,{method,headers,body:{anything:true}})).status,400);
  assert.equal(actions,0);
  const first=web(path,{method,headers});
  await entering;
  assert.equal((await web(path,{method,headers})).status,429);
  await web('/logout',{headers,method});
  release();
  assert.equal((await first).status,401);
  assert.equal(actions,1);
});
test('a published snapshot shares the actual remaining wait across devices without extending it on reads',async t=>{
  const report=await fixture(t);
  let now=1000,writes=0;
  const web=await serve(t,remoteHandler({origin,verifier:credentials.verifier,clock:()=>now,canPublish:true,
    snapshot:async update=>{
      if(update){writes++;now+=6500;}
      return Buffer.from(JSON.stringify(report));
    }}));
  const first=(await login(web)).headers['set-cookie'][0].split(';')[0];
  const second=(await login(web)).headers['set-cookie'][0].split(';')[0];
  const publish=cookie=>web('/api/snapshot',{method:'POST',headers:{...intent,cookie}});
  const read=cookie=>web('/api/overview',{headers:{cookie}});
  assert.equal((await read(first)).headers['x-stardust-wait'],'0');
  assert.equal((await publish(first)).headers['x-stardust-wait'],'54');
  now+=20_000;
  assert.equal((await read(second)).headers['x-stardust-wait'],'34');
  const blocked=await publish(second);
  assert.equal(blocked.status,429);
  assert.equal(blocked.headers['retry-after'],'34');
  assert.equal(blocked.text,'');
  assert.equal((await web('/api/overview')).headers['x-stardust-wait'],undefined);
  assert.equal(writes,1);
  now+=33_500;
  assert.equal((await read(second)).headers['x-stardust-wait'],'0');
  assert.equal((await publish(second)).status,200);
  assert.equal(writes,2);
});
test('the web process respects an existing bridge cooldown after restart',async t=>{
  const report=await fixture(t);
  let now=1000,attempts=0;
  const web=await serve(t,remoteHandler({origin,verifier:credentials.verifier,clock:()=>now,canPublish:true,
    snapshot:async update=>{
      if(update&&++attempts===1)throw Object.assign(new Error('Busy'),{code:'BUSY',seconds:9});
      return Buffer.from(JSON.stringify(report));
    }}));
  const cookie=(await login(web)).headers['set-cookie'][0].split(';')[0];
  const publish=()=>web('/api/snapshot',{method:'POST',headers:{...intent,cookie}});
  assert.equal((await publish()).headers['retry-after'],'9');
  now+=8_999;
  assert.equal((await publish()).headers['retry-after'],'1');
  assert.equal(attempts,1);
  now++;
  assert.equal((await publish()).status,200);
  assert.equal(attempts,2);
});
test('a remote response cannot include raw values, demos, stale reports or conflicting revisions',async t=>{
  const report=await fixture(t);
  let next=report;
  const web=await webFor(t,async()=>Buffer.from(JSON.stringify(next)));
  const headers={cookie:(await login(web)).headers['set-cookie'][0].split(';')[0]};
  assert.equal((await web('/api/overview',{headers})).status,200);
  for(const change of [{raw:'private'},{demo:true},{at:report.at-1},{preferences:{...report.preferences,hold:!report.preferences.hold}}]){
    next={...report,...change};
    const r=await web('/api/overview',{headers});
    assert.equal(r.status,503);assert.equal(r.text,'');
  }
});
test('only an authenticated overview can receive the optional connection result, without changing its snapshot',async t=>{
  const report=await fixture(t);
  const bytes=Buffer.from(JSON.stringify(report));
  let reads=0,link='connected';
  const web=await serve(t,remoteHandler({origin,verifier:credentials.verifier,snapshot:async()=>bytes,
    connection:()=>{reads++;if(!link)throw new Error('offline');return link;}}));
  for(const path of ['/','/session','/api/overview']){
    assert.equal((await web(path)).headers['x-stardust-link'],undefined);
  }
  const headers={cookie:(await login(web)).headers['set-cookie'][0].split(';')[0]};
  await web('/api/overview',{method:'HEAD',headers});
  assert.equal(reads,0);
  for(const [value,expected] of [['connected','connected'],['disconnected','disconnected'],['private-value','unknown'],[null,'unknown']]){
    link=value;
    const response=await web('/api/overview',{headers});
    assert.equal(response.headers['x-stardust-link'],expected);
    assert.equal(response.status,200);
    assert.deepEqual(JSON.parse(response.text),report);
  }
  assert.equal(reads,4);
});
test('health source is fixed to loopback, time bounded, anonymous and fails closed on stale or malformed results',async t=>{
  for(const bad of [0,99,65536,'localhost','/other','443/main','https://example.invalid'])assert.throws(()=>connectionCheck(bad));
  const now=Date.now();
  const valid={ok:true,timestamp:now,onebotConnected:true};
  let answer=valid,status=200;
  const paths=[];
  const server=createServer((req,res)=>{
    paths.push(req.url);
    assert.equal(req.method,'GET');
    assert.equal(req.headers.cookie,undefined);
    assert.equal(req.headers.authorization,undefined);
    if(answer===null)return;
    res.writeHead(status,{'Content-Type':'application/json','Location':'/other'});
    res.end(JSON.stringify(answer));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>new Promise(done=>server.close(done)));
  const check=connectionCheck(server.address().port,{clock:()=>now,deadline:600});
  assert.deepEqual(await Promise.all([check(),check()]),['connected','connected']);
  assert.equal(paths.length,1);
  answer={...valid,onebotConnected:false};
  assert.equal(await check(),'disconnected');
  for(const candidate of [{...valid,ok:false},{...valid,timestamp:now-16_000},
    {...valid,onebotConnected:1},{...valid,name:'x'.repeat(3000)},null]){
    answer=candidate;assert.equal(await check(),'unknown');
  }
  status=302;answer=valid;
  assert.equal(await check(),'unknown');
  assert(paths.every(path=>path==='/healthz'));
});
test('private bridge enforces its own update limit and rejects unreadable data',{skip:process.platform==='win32'},async t=>{
  let report=await fixture(t),now=0,calls=0;
  const path=join(createTemp(t),'read.sock');
  const bridge=snapshotBridge({clock:()=>now,read:()=>Buffer.from(JSON.stringify(report)),
    publish:async()=>{calls++;report.at++;}});
  bridge.listen(path);await once(bridge,'listening');
  t.after(()=>new Promise(done=>bridge.close(done)));
  const read=async update=>JSON.parse(await requestSnapshot(path,update));
  assert.deepEqual(await read(false),report);
  assert.equal((await read(true)).at,report.at);
  await assert.rejects(read(true),{code:'BUSY',seconds:60});
  now+=49_999;
  await assert.rejects(read(true),{code:'BUSY',seconds:11});
  now+=10_000;
  await assert.rejects(read(true),{code:'BUSY',seconds:1});
  now+=1;
  assert.equal((await read(true)).at,report.at);
  assert.equal(calls,2);
  report={...report,raw:'not allowed'};
  await assert.rejects(read(false));
});
