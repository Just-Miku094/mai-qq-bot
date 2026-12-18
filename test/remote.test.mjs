import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { createServer, request } from 'node:http';
import { connectionCheck } from '../deploy/remote/health.mjs';
import { chmodSync, linkSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildExample } from '../fixtures/source.mjs';
import { migrate } from '../tools/migrate.mjs';
import { createAccess, accessControl, maxSessions } from '../deploy/remote/access.mjs';
import { deviceStore } from '../deploy/remote/devices.mjs';
import { remoteHandler } from '../deploy/remote/web.mjs';
import { plainHandler } from '../deploy/remote/edge.mjs';
import { requestSnapshot, requestReplyState, snapshotBridge } from '../deploy/remote/snapshot.mjs';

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
  assert.match(second,/Max-Age=15552000/);
  now+=12*3600_000;
  assert(!auth.check(other));assert(auth.check(second));
  now=100+180*24*3600_000-1;
  assert(auth.check(second));
  now++;
  assert(!auth.check(second));
  const third=(await auth.login('one',credentials.code,false)).cookie;
  assert.match(auth.logout(third),/Max-Age=0/);
  assert(!auth.check(third));
});
test('only remembered logins survive restarts and the original deadline never moves',async t=>{
  const dir=createTemp(t);
  const file=join(dir,'devices.json');
  const {code,verifier}=credentials;
  let now=Date.UTC(2026,0,1);
  const until=now+180*86400_000;
  const restart=()=>accessControl(verifier,()=>now,deviceStore(dir,verifier,origin));
  const first=restart();
  const temporary=(await first.login('browser',code,false)).cookie;
  assert.deepEqual(readdirSync(dir),[]);
  const phone=(await first.login('phone',code,true)).cookie;
  assert.equal(first.rememberedUntil(temporary),0);
  assert.equal(first.rememberedUntil(phone),until);
  assert.deepEqual(readdirSync(dir),['devices.json']);
  if(process.platform!=='win32')assert.equal(statSync(file).mode&0o777,0o600);
  const body=readFileSync(file,'utf8');
  for(const s of [code,code.replaceAll('-',''),verifier,phone.split(';')[0].split('=')[1],'phone','browser',origin])
    assert(!body.includes(s));
  const {rows}=JSON.parse(body);
  assert.equal(rows.length,1);
  assert.match(rows[0][0],/^[a-f0-9]{64}$/);
  assert.equal(rows[0][1],until);
  now++;
  const second=restart();
  assert(second.check(phone));
  assert(!second.check(temporary));
  assert(!second.check(phone+'; '+phone));
  now+=15*86400_000;
  assert.equal(second.rememberedUntil(phone),until);
  assert.equal(readFileSync(file,'utf8'),body);
  now=until-1;
  assert(restart().check(phone));
  now=until;
  assert(!second.check(phone));
  assert(!restart().check(phone));
  assert.deepEqual(JSON.parse(readFileSync(file)).rows,[]);
});
test('replacing a remembered login with a temporary one revokes the old cookie on disk',async t=>{
  const dir=createTemp(t);
  const {code,verifier}=credentials;
  const restart=()=>accessControl(verifier,Date.now,deviceStore(dir,verifier,origin));
  const auth=restart();
  const first=(await auth.login('first',code,true)).cookie;
  const last=(await auth.login('last',code,true)).cookie;
  const temporary=(await auth.login('first',code,false,first)).cookie;
  const again=restart();
  assert(!again.check(first)&&!again.check(temporary)&&again.check(last));
  assert.match(again.logout(last),/Max-Age=0/);
  assert(!restart().check(last));
});
test('verifier changes, origin changes, corrupt files and altered deadlines retire device records',async t=>{
  const dir=createTemp(t);
  const file=join(dir,'devices.json');
  const {code,verifier}=credentials;
  const restart=(v=verifier,url=origin)=>accessControl(v,Date.now,deviceStore(dir,v,url));
  const phone=(await restart().login('phone',code,true)).cookie;
  const raw=readFileSync(file,'utf8');
  const modified=JSON.parse(raw);
  modified.rows[0][1]--;
  for(const body of ['invalid',JSON.stringify(modified),'{}','null','{"rows":[null]}']){
    writeFileSync(file,body);
    assert(!restart().check(phone));
  }
  writeFileSync(file,raw);
  assert(!restart((await createAccess()).verifier).check(phone));
  assert(!restart().check(phone));
  writeFileSync(file,raw);
  assert(!restart(verifier,'https://other.invalid').check(phone));
  assert(!restart().check(phone));
});
test('device store rejects unexpected sizes, duplicate identifiers and unsafe filesystem permissions',t=>{
  const dir=createTemp(t);
  const file=join(dir,'devices.json');
  const store=()=>deviceStore(dir,credentials.verifier,origin);
  const row=['a'.repeat(64),1];
  for(const rows of [[row,row],[[{},1]],[['wrong',1]],[[row[0],-1]],[[row[0],1.5]],Array(maxSessions+1).fill(row)])
    assert.throws(()=>store().write(rows));
  assert.throws(()=>deviceStore('.',credentials.verifier,origin));
  store().write([]);
  writeFileSync(file,' '.repeat(4097));
  assert.throws(()=>store().read());
  if(process.platform!=='win32'){
    chmodSync(dir,0o755);
    assert.throws(store);
    chmodSync(dir,0o700);
    writeFileSync(file,'{}',{mode:0o600});
    chmodSync(file,0o644);
    assert.throws(()=>store().read());
    chmodSync(file,0o600);
    linkSync(file,join(dir,'alias'));
    assert.throws(()=>store().read());
  }
});
test('eviction persists across restarts and keeps the newest devices',async t=>{
  const dir=createTemp(t);
  const {verifier,code}=credentials;
  const restart=()=>accessControl(verifier,Date.now,deviceStore(dir,verifier,origin));
  const auth=restart(),tokens=[];
  for(let i=0;i<=maxSessions;i++)tokens.push((await auth.login('device',code,true)).cookie);
  const next=restart();
  assert(!next.check(tokens[0]));
  assert(tokens.slice(1).every(s=>next.check(s)));
  assert.equal(deviceStore(dir,verifier,origin).read().length,maxSessions);
});
test('revoking every device requires an authenticated, intentional same-origin request',async t=>{
  const dir=createTemp(t);
  const report=await fixture(t);
  const {verifier}=credentials;
  const restart=()=>serve(t,remoteHandler({origin,verifier,devices:deviceStore(dir,verifier,origin),
    snapshot:async()=>Buffer.from(JSON.stringify(report))}));
  const web=await restart();
  const phone=(await login(web,true)).headers['set-cookie'][0].split(';')[0];
  const laptop=(await login(web,true)).headers['set-cookie'][0].split(';')[0];
  const guest=(await login(web,false)).headers['set-cookie'][0].split(';')[0];
  const read=cookie=>web('/api/overview',{headers:{cookie}});
  const path='/logout-all',method='POST',headers={cookie:phone,...intent};
  assert.equal((await web(path,{method,headers:intent})).status,401);
  assert.equal((await web(path,{method,headers:{...intent,cookie:phone+'; '+laptop}})).status,401);
  assert.equal((await web(path,{method,headers:{cookie:phone}})).status,403);
  assert.equal((await web(path,{method,headers:{...headers,'sec-fetch-site':'cross-site'}})).status,403);
  assert.equal((await web(path,{method,headers,body:{}})).status,400);
  assert.equal((await web(path,{headers})).status,404);
  assert.equal((await web('/api/overview')).headers['x-stardust-remembered-until'],undefined);
  assert.equal((await read(guest)).headers['x-stardust-remembered-until'],'0');
  assert(Number((await read(laptop)).headers['x-stardust-remembered-until'])>Date.now()+179*86400_000);
  const out=await web(path,{method,headers});
  assert.equal(out.status,204);
  assert.match(out.headers['set-cookie'][0],/Max-Age=0/);
  const again=await restart();
  for(const cookie of [phone,laptop,guest]){
    assert.equal((await read(cookie)).status,401);
    assert.equal((await again('/session',{headers:{cookie}})).status,401);
  }
});
test('all-device logout also invalidates a concurrent sign-in still checking its code',async()=>{
  const {code,verifier}=credentials;
  const auth=accessControl(verifier);
  const first=(await auth.login('a',code,true)).cookie;
  const pending=auth.login('b',code,true);
  auth.logout(first,true);
  assert.equal((await pending).status,401);
  assert.equal((await auth.login('b',code,true)).status,204);
});
test('a persistence error never acknowledges logout or grants an unrecorded remembered login',async t=>{
  let broken=false;
  const devices={read:()=>[],write:()=>{if(broken)throw new Error('unavailable');}};
  const web=await serve(t,remoteHandler({origin,verifier:credentials.verifier,devices}));
  const cookie=(await login(web,true)).headers['set-cookie'][0].split(';')[0];
  broken=true;
  const failed=await login(web,true);
  assert.equal(failed.status,503);
  assert.equal(failed.headers['set-cookie'],undefined);
  for(const path of ['/logout','/logout-all']){
    const r=await web(path,{method:'POST',headers:{...intent,cookie}});
    assert.equal(r.status,503);
    assert.equal(r.headers['set-cookie'],undefined);
    assert.equal((await web('/session',{headers:{cookie}})).status,204);
  }
  broken=false;
  assert.equal((await web('/logout',{method:'POST',headers:{...intent,cookie}})).status,204);
  assert.equal((await web('/session',{headers:{cookie}})).status,401);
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
  assert.match(sign.text,/保持登录 180 天/);
  assert.doesNotMatch(sign.text,/id="stay"[^>]*checked/);
  assert.doesNotMatch(sign.text,/data-resume/);
  const outside=await web('/',{headers:{'sec-fetch-site':'cross-site','sec-fetch-mode':'navigate'}});
  assert.equal(outside.status,200);
  assert.match(outside.text,/data-resume="true"/);
  assert.doesNotMatch(outside.text,/console\.js|overview|\/art\//);
  assert.equal((await web('/resume')).status,404);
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
test('reply mode is private, independent of old connectivity and never echoes untrusted values',async t=>{
  const report=await fixture(t);
  let reads=0,old=0,mode='legacy-paused';
  const web=await serve(t,remoteHandler({origin,verifier:credentials.verifier,snapshot:async()=>Buffer.from(JSON.stringify(report)),
    connection:()=>{old++;return 'connected';},replyState:()=>{reads++;if(mode===null)throw new Error();return mode;}}));
  assert.equal((await web('/api/overview')).headers['x-stardust-replies'],undefined);
  const headers={cookie:(await login(web)).headers['set-cookie'][0].split(';')[0]};
  await web('/api/overview',{method:'HEAD',headers});
  assert.equal(reads,0);
  for(const [value,link] of [['legacy-paused','connected'],['active','connected'],['stale','disconnected'],
    ['degraded','unknown'],['private-value','unknown'],[null,'unknown']]){
    mode=value;
    const result=await web('/api/overview',{headers});
    assert.equal(result.headers['x-stardust-replies'],!value||value==='private-value'?'unknown':value);
    assert.equal(result.headers['x-stardust-link'],link);
  }
  assert.equal(old,1);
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
  let mode='legacy-paused',checks=0;
  const bridge=snapshotBridge({clock:()=>now,read:()=>Buffer.from(JSON.stringify(report)),
    replyState:()=>{checks++;return mode;},
    publish:async()=>{calls++;report.at++;}});
  bridge.listen(path);await once(bridge,'listening');
  t.after(()=>new Promise(done=>bridge.close(done)));
  const read=async update=>JSON.parse(await requestSnapshot(path,update));
  assert.equal(await requestReplyState(path),'legacy-paused');
  mode='private-data';
  assert.equal(await requestReplyState(path),'legacy-paused');
  assert.equal(checks,1);
  now+=2000;
  assert.equal(await requestReplyState(path),'unknown');
  assert.equal(calls,0);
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

test('previous remembered logins require individual unlock, rotate credentials and retain their exact expiry',async t=>{
  const dir=createTemp(t);
  const {code,verifier}=credentials;
  let now=Date.now();
  const store=deviceStore(dir,verifier,origin);
  const old=accessControl(verifier,()=>now,store);
  const phone=(await old.login('phone',code,true)).cookie.split(';')[0];
  const computer=(await old.login('pc',code,true)).cookie.split(';')[0];
  const deadline=old.rememberedUntil(phone);
  now+=300000;
  const records=[];
  const restart=()=>serve(t,remoteHandler({origin,verifier,clock:()=>now,devices:store,desk:async v=>{
    records.push(v);return {ok:true};
  }}));
  const web=await restart();
  const request=(web,cookie,path,body)=>web(path,{method:'POST',body,headers:{...intent,cookie}});
  const view=(server,cookie)=>request(server,cookie,'/api/manage',{op:'rooms',params:{}});
  assert.equal((await web('/session',{headers:{cookie:phone}})).headers['x-stardust-access'],'view');
  assert.equal((await view(web,phone)).status,403);
  assert.equal((await view(web,computer)).status,403);
  assert.equal((await request(web,phone,'/unlock',{code:'NOT-A-CODE'})).status,401);
  assert.equal((await request(web,phone,'/unlock',{code,stay:true})).status,400);
  assert.equal((await view(web,phone)).status,403);
  const ok=await request(web,phone,'/unlock',{code});
  assert.equal(ok.status,204);
  assert.match(ok.headers['set-cookie'][0],/Max-Age=15551700/);
  const fresh=ok.headers['set-cookie'][0].split(';')[0];
  assert.notEqual(fresh,phone);
  assert.equal((await view(web,phone)).status,401);
  assert.equal((await view(web,fresh)).status,200);
  assert.equal((await view(web,computer)).status,403);
  const again=await restart();
  assert.equal((await view(again,computer)).status,403);
  assert.equal((await view(again,fresh)).status,200);
  assert.equal(records[0].actor,records[1].actor);
  assert.match(records[0].actor,/^[0-9a-f]{64}$/);
  assert(!JSON.stringify(records).includes(fresh.slice(-50)));
  assert.equal(+(await again('/session',{headers:{cookie:fresh}})).headers['x-stardust-until'],deadline);
  now=deadline;
  assert.equal((await view(again,fresh)).status,401);
  assert.equal((await request(again,computer,'/unlock',{code})).status,401);
});
test('new console sign-in grants one device, old snapshot service stays isolated and input cannot inject a role',async t=>{
  const received=[];
  const handler=remoteHandler({origin,verifier:credentials.verifier,desk:async packet=>{
    received.push(packet);
    if(packet.op==='settings')throw Object.assign(new Error('internal reason'),{code:'stale'});
    return {name:'虚构可见内容'};
  }});
  const web=await serve(t,handler);
  const unprotected=await web('/');
  assert.match(unprotected.text,/远程管理/);
  assert.match(unprotected.text,/<div class="mail" aria-hidden="true">/);
  assert.doesNotMatch(unprotected.text,/letter\.(?:js|css)/);
  assert(!unprotected.text.includes('inbox.js'));
  for(const path of ['/letter.css','/letter.js','/console-control.js','/inbox.js','/collections.css'])assert.equal((await web(path)).status,404);
  const request=(cookie,body,headers=intent,path='/api/manage')=>web(path,{body,method:'POST',headers:{...headers,cookie}});
  const view={op:'summary',params:{}};
  assert.equal((await request('',view)).status,401);
  const result=await login(web);
  const cookie=result.headers['set-cookie'][0].split(';')[0];
  assert.equal((await web('/session',{headers:{cookie}})).headers['x-stardust-access'],'manage');
  const shell=await web('/',{headers:{cookie}});
  assert.match(shell.text,/data-desk="true"/);
  for(const asset of ['letter.css','letter.js']){
    assert(shell.text.includes('./'+asset));
    assert.equal((await web('/'+asset,{headers:{cookie}})).status,200);
  }
  for(const file of ['console-control','collections','inbox']){
    assert(shell.text.includes('/'+file+'.js'));
    assert.equal((await web('/'+file+'.css',{headers:{cookie}})).status,200);
  }
  assert.equal((await web('/api/manage',{headers:{cookie}})).status,405);
  assert.equal((await request(cookie,view,{})).status,403);
  assert.equal((await request(cookie,view,{...intent,origin:'https://other.invalid'})).status,403);
  assert.equal((await request(cookie,view,{...intent,'sec-fetch-site':'cross-site'})).status,403);
  for(const body of [{...view,actor:'other'},{...view,params:{room:{}}},{op:'send',params:{}},{op:'sql',params:{}}])
    assert.equal((await request(cookie,body)).status,400);
  assert.equal(received.length,0);
  const allowed=await request(cookie,view);
  assert.equal(allowed.status,200);
  assert.equal(allowed.headers['cache-control'],'private, no-store');
  assert.equal(allowed.headers.etag,undefined);
  assert.equal(allowed.headers['content-encoding'],undefined);
  assert.deepEqual(JSON.parse(allowed.text),{name:'虚构可见内容'});
  const stale=await request(cookie,{op:'settings',params:{revision:1}});
  assert.equal(stale.status,409);assert.equal(stale.text,'');
  const off=await serve(t,remoteHandler({origin,verifier:credentials.verifier}));
  const offCookie=(await login(off)).headers['set-cookie'][0].split(';')[0];
  assert.equal((await off('/inbox.js',{headers:{cookie:offCookie}})).status,404);
  assert.equal((await off('/api/manage',{headers:{...intent,cookie:offCookie},method:'POST',body:view})).status,400);
});
test('revoked devices cannot receive in-flight management content or keep access with a prior cookie',async t=>{
  let release,notify;
  const called=new Promise(resolve=>{notify=resolve;});
  const web=await serve(t,remoteHandler({origin,verifier:credentials.verifier,desk:async()=>{
    await new Promise(resolve=>{release=resolve;notify();});
    return {sample:'must not leave'};
  }}));
  const cookie=(await login(web)).headers['set-cookie'][0].split(';')[0];
  const req=web('/api/manage',{method:'POST',body:{op:'profile',params:{}},headers:{...intent,cookie}});
  await called;
  assert.equal((await web('/logout-all',{method:'POST',headers:{...intent,cookie}})).status,204);
  release();
  const answer=await req;assert.equal(answer.status,401);assert.equal(answer.text,'');
});
test('revocation racing an unlock cannot reissue access, even with the correct code',async()=>{
  const {code,verifier}=credentials;
  const manager=accessControl(verifier);
  const prior=(await manager.login('old',code,true)).cookie;
  const race=manager.login('old',code,false,prior,'unlock');
  manager.logout(prior);
  assert.equal((await race).status,401);
  assert.equal(manager.check(prior),false);
  assert.equal(manager.manager(prior),null);
});
