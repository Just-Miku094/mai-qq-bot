import {createServer,request} from 'node:http';
import {strict as assert} from 'node:assert';
import {createAccess,accessControl} from './access.mjs';
import {consoleHandler} from './console.mjs';
import {once} from 'node:events';
import {randomBytes} from 'node:crypto';
import {test} from 'node:test';

test('device access, streaming, login, logout and local permissions',async t=>{
 const origin='https://console.example:8443';
 const host=new URL(origin).host;
 const secret=randomBytes(24).toString('hex');
 let forwarded=0;const calls=[];
 const app=createServer((req,res)=>{
  forwarded++;
  calls.push([req.headers['x-console-token']===secret,req.headers.cookie===undefined,req.headers.host===host]);
  res.setHeader('set-cookie','private=not-public');
  if(req.url==='/'){
   res.setHeader('content-type','text/html');
   res.end('<html><head></head><body><div class="side-title"><strong>Console</strong></div></body></html>');
  }else if(req.url==='/api/events'){
   res.setHeader('content-type','text/event-stream');res.write('event: hello\ndata: {}\n\n');
  }else if(req.url==='/api/redirect'){res.writeHead(302,{location:'https://external.invalid/'});res.end();}
  else if(req.method==='POST'){req.pipe(res);}
  else res.end('test-stub');
 });
 app.listen(0,'127.0.0.1');await once(app,'listening');
 t.after(()=>{app.closeAllConnections();app.close()});
 let now=Date.now();const clock=()=>now;
 const {code,verifier}=await createAccess();
 let rows=[];
 const devices={read:()=>structuredClone(rows),write:x=>{rows=structuredClone(x)}};
 const init=()=>consoleHandler({origin,secret,verifier,devices,port:app.address().port,clock});
 const view=(await accessControl(verifier,clock,devices).login('local',code,true,'','view')).cookie.split(';')[0];
 let handle=init();
 const web=createServer((req,res)=>{req.socket.encrypted=true;handle(req,res);});
 web.listen(0,'127.0.0.1');await once(web,'listening');
 t.after(()=>{web.closeAllConnections();web.close()});
 function call(path,method='GET',cookie='',data,extra={}){
  const body=data===undefined?'':JSON.stringify(data);
  const headers={host,cookie,...(method==='POST'?{origin,'x-stardust-intent':'console','content-length':Buffer.byteLength(body),
    'content-type':'application/json'}:{}),...extra};
  return new Promise((resolve,reject)=>{
   const req=request({path,hostname:'127.0.0.1',port:web.address().port,method,headers},res=>{
    if(path==='/api/events'&&res.statusCode===200){res.once('data',()=>resolve(res));return;}
    const parts=[];res.on('data',x=>parts.push(x));res.on('end',()=>resolve({status:res.statusCode,cookie:res.headers['set-cookie']?.[0],body:Buffer.concat(parts).toString()}));
   });req.on('error',reject);req.end(body);
  });
 }
 const login=async stay=>{
  const result=await call('/session','POST','',{code,stay});
  assert.equal(result.status,204);assert.match(result.cookie,/Secure; HttpOnly; SameSite=Strict/);
  assert.equal(result.cookie.includes('Max-Age='),stay);
  return result.cookie.split(';')[0];
 };
 assert.match((await call('/')).body,/登录控制台/);
 assert.equal((await call('/api/status')).status,401);
 assert.equal((await call('/api/status','GET',view)).status,401);
 assert.equal((await call('/session','HEAD',view)).status,401);
 assert.equal((await call('/session','POST','',{code,stay:true},{origin:'https://external.invalid'})).status,403);
 assert.equal((await call('/session','POST','',{code,stay:true},{'x-stardust-intent':'other'})).status,403);
 assert.equal((await call('/api/status','GET','',undefined,{'x-console-token':secret})).status,403);
 const one=await login(true);
 assert.equal((await call('/api/status','GET',one,undefined,{'sec-fetch-site':'cross-site'})).status,403);
 assert.equal((await call('/api/status','GET',one,undefined,{host:'wrong.invalid'})).status,403);
 assert.equal((await call('/api/status','GET',one+'; '+one)).status,401);
 assert.equal((await call('/api/config','POST',one,{server:{host:'test'}})).status,403);
 for(const path of ['/api/console-token','/api/onebot-key','/api/providers/key','/api/login','/api/search-key','/api/tts/key'])assert.equal((await call(path,'GET',one)).status,403);
 assert.equal(forwarded,0);
 const index=await call('/','GET',one);
 assert.equal(index.status,200);assert.match(index.body,/device-exit/);assert.match(index.body,/device-tools/);assert.equal(index.cookie,undefined);
 const data={ui:{refreshMs:5000}};
 assert.deepEqual(JSON.parse((await call('/api/config','POST',one,data)).body),data);
 assert.equal((await call('/api/status','GET',one)).body,'test-stub');
 assert.equal((await call('/api/redirect','GET',one)).status,502);
 handle=init();
 assert.equal((await call('/session','HEAD',one)).status,204);
 const two=await login(false);
 const stream=await call('/api/events','GET',two);
 const ended=new Promise(resolve=>stream.once('close',resolve));
 assert.equal((await call('/logout','POST',two)).status,204);await ended;
 assert.equal((await call('/session','HEAD',two)).status,401);
 assert.equal((await call('/session','HEAD',one)).status,204);
 assert.equal((await call('/logout-all','POST',view)).status,401);
 const more=await login(true);
 assert.equal((await call('/logout-all','POST',more)).status,204);
 assert.equal((await call('/session','HEAD',one)).status,401);
 const last=await login(false);now+=13*3600000;
 assert.equal((await call('/api/status','GET',last)).status,401);
 assert.ok(calls.every(row=>row.every(Boolean)));
});
