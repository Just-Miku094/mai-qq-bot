import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, get } from 'node:http';
import { get as getSecure } from 'node:https';
import { connect } from 'node:http2';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { createEdge, tlsIdentity } from './edge.mjs';
import { createAccess } from './access.mjs';
import { consoleHandler } from './console.mjs';

function certificate(t) {
  const dir = mkdtempSync(join(tmpdir(),'edge-test-'));
  t.after(() => rmSync(dir, { recursive:true, force:true }));
  try {
    execFileSync('openssl', ['req','-x509','-newkey','rsa:2048','-nodes','-days','1',
      '-keyout','key','-out','cert','-subj','/CN=localhost','-addext','subjectAltName=IP:127.0.0.1,DNS:localhost'],
      { cwd:dir, stdio:'ignore' });
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  return tlsIdentity(readFileSync(join(dir,'cert')),readFileSync(join(dir,'key')),'127.0.0.1');
}

test('HTTP/2 sign-in, multiplexing, event revocation and HTTP/1.1 fallback', { timeout:25000 }, async t => {
  const identity = certificate(t);
  if (!identity) return t.skip('OpenSSL executable unavailable for the disposable TLS fixture');
  const secret = randomBytes(24).toString('hex');
  const text = '.card{color:navy}\n'.repeat(800);
  const app = createServer((req,res) => {
    assert.equal(req.headers['x-console-token'], secret);
    assert.equal(req.headers.cookie, undefined);
    if (req.url === '/') {
      res.writeHead(200,{'content-type':'text/html'});
      return res.end('<html><head></head><body><div class="side-title">Test</div></body></html>');
    }
    if (req.url === '/api/events') {
      res.writeHead(200,{'content-type':'text/event-stream'});
      return res.write('data: test\n\n');
    }
    if (req.url === '/api/status') {
      res.writeHead(200,{'content-type':'application/json'});
      return res.end('{"status":"ok"}');
    }
    if (req.url === '/api/config') return req.pipe(res);
    if (req.headers['if-none-match'] === 'W/"version"') {
      res.writeHead(304, {etag:'"version"'});
      return res.end();
    }
    res.writeHead(200,{'content-type':'text/css','content-length':Buffer.byteLength(text),etag:'"version"'});
    res.end(text);
  });
  app.listen(0,'127.0.0.1');
  await once(app, 'listening');
  t.after(() => {app.closeAllConnections();app.close()});
  const {code,verifier} = await createAccess();
  let handler;
  const listener = createEdge({origin:'https://127.0.0.1',identity,handler:(...args)=>handler(...args)});
  listener.listen(0,'127.0.0.1');
  await once(listener,'listening');
  t.after(()=>listener.shutdown());
  const port = listener.address().port;
  const origin = 'https://127.0.0.1:' + port;
  handler = consoleHandler({origin,verifier,secret,port:app.address().port});
  const client = connect(origin, { ca:identity.cert, servername:'localhost' });
  t.after(()=>client.destroy());
  await once(client,'connect');
  assert.equal(client.alpnProtocol,'h2');
  function call(path,opts={}) {
    return new Promise((resolve,reject) => {
      const data = opts.data && JSON.stringify(opts.data);
      const req = client.request({':path':path, ':authority':new URL(origin).host, ...data && {
        ':method':'POST', origin, 'content-length':Buffer.byteLength(data),
        'content-type':'application/json','x-stardust-intent':'console'
      }, ...opts.headers });
      let headers;
      const pieces = [];
      req.on('error',reject);
      req.on('response',h=>{headers=h});
      req.on('data',c=>pieces.push(c));
      req.on('end',()=>resolve({status:headers?.[':status'],headers,body:Buffer.concat(pieces)}));
      req.end(data || undefined);
    });
  }
  assert.equal((await call('/api/status')).status, 401);
  const result = await call('/session',{data:{code,stay:false}});
  assert.equal(result.status,204);
  const cookie = result.headers['set-cookie'][0].split(';')[0];
  const headers = {cookie,'accept-encoding':'gzip, br'};
  assert.equal((await call('/api/status',{headers:{...headers,':authority':'wrong.invalid'}})).status,403);
  const index = await call('/',{headers});
  assert.equal(index.headers['content-encoding'],'br');
  assert.match(brotliDecompressSync(index.body).toString(),/id="device-exit"/);
  const stream = client.request({':path':'/api/events',':authority':new URL(origin).host,...headers});
  const event = once(stream,'data');
  stream.end();
  assert.match(String((await event)[0]), /data: test/);
  const burst = await Promise.all(Array.from({length:24},(_,i)=>call('/test'+i+'.css',{headers})));
  for (const row of burst) {
    assert.equal(row.status,200);
    assert.equal(row.headers.etag,'W/"version"');
    assert.equal(row.headers['content-encoding'],'br');
    assert.equal(row.headers['content-length'],undefined);
    assert.equal(brotliDecompressSync(row.body).toString(),text);
  }
  const cached = await call('/test.css',{headers:{...headers,'if-none-match':'W/"version"'}});
  assert.equal(cached.status,304);
  assert.equal(cached.body.length,0);
  const status = await call('/api/status',{headers});
  assert.equal(status.headers['content-encoding'],undefined);
  assert.equal(status.headers['cache-control'],'private, no-store');
  assert.equal(JSON.parse(status.body).status,'ok');
  const data = {ui:{refreshMs:6000}};
  assert.deepEqual(JSON.parse((await call('/api/config',{data,headers})).body),data);
  const legacy = await new Promise((resolve,reject)=>{
    getSecure(origin+'/test.css',{ca:identity.cert,servername:'localhost',ALPNProtocols:['http/1.1'],
      headers:{cookie,'accept-encoding':'gzip'}},res=>{
      const chunks=[];
      res.on('data',c=>chunks.push(c));
      res.on('end',()=>resolve({res,body:Buffer.concat(chunks)}));
    }).on('error',reject);
  });
  assert.equal(legacy.res.httpVersion,'1.1');
  assert.equal(legacy.res.headers['content-encoding'],'gzip');
  assert.equal(gunzipSync(legacy.body).toString(),text);
  const plain = await new Promise((resolve,reject)=>{
    get('http://127.0.0.1:'+port+'/api/status',{headers:{host:'127.0.0.1'}},res=>{res.resume();resolve(res.statusCode)}).on('error',reject);
  });
  assert.equal(plain,404);
  const closed = new Promise(resolve=>stream.once('close',resolve));
  assert.equal((await call('/logout',{headers,data:{}})).status,204);
  await closed;
  assert.equal((await call('/api/status',{headers})).status,401);
});
