import { createServer as httpServer } from 'node:http';
import { createServer as httpsServer } from 'node:https';
import { createServer as tcpServer, isIP } from 'node:net';
import { X509Certificate } from 'node:crypto';
import { join, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { secureRead, securityHeaders } from '../../preview/http.mjs';
import { remoteHandler } from './web.mjs';
import { requestSnapshot, requestReplyState } from './snapshot.mjs';
import { connectionCheck } from './health.mjs';
import { deviceStore } from './devices.mjs';
import { requestControl } from './desk-socket.mjs';

const limits={headersTimeout:6500,requestTimeout:9500,connectionsCheckingInterval:1500,maxHeaderSize:8192};
function challengeFile(folder,url){
  const token=/^\/\.well-known\/acme-challenge\/([A-Za-z0-9_-]{20,128})$/.exec(url)?.[1];
  if(!token||!folder)return;
  try{
    const body=secureRead(join(folder,token),512,false);
    const value=body.toString('utf8').trimEnd();
    if(value.startsWith(token+'.')&&/^[\w-]+\.[\w-]{43}$/.test(value))return body;
  }catch{}
}
export function plainHandler(origin,folder){
  const {hostname,host}=new URL(origin);
  return (req,res)=>{
    const h=req.headers;
    const send=(code,body=Buffer.alloc(0),extra={})=>{
      res.writeHead(code,{...securityHeaders,Connection:'close','Content-Type':'text/plain',
        'Content-Length':body.length,...extra});
      res.end(req.method==='HEAD'?undefined:body);
    };
    if(!['GET','HEAD'].includes(req.method)||![hostname,host,hostname+':80'].includes(h.host)||
        h['transfer-encoding']||Number(h['content-length']||0)!==0)return send(400);
    if(req.url==='/')return send(302,undefined,{Location:origin+'/'});
    const response=challengeFile(folder,req.url);
    return response?send(200,response):send(404);
  };
}

export function tlsIdentity(cert,key,hostname){
  const leaf=new X509Certificate(cert);
  const expires=leaf.validToDate.getTime();
  if(!Number.isFinite(expires)||!(leaf.validFromDate<=new Date())||
      !(isIP(hostname)?leaf.checkIP(hostname):leaf.checkHost(hostname)))throw new Error('Unusable identity');
  return {cert,key,expires};
}

// One public socket can also serve an HTTP-01 proof. Unencrypted requests
// never reach the sign-in form, the session handler or the report socket.
export function createEdge({origin,identity,handler,challenge,refresh}){
  const {hostname}=new URL(origin);
  let expires=identity.expires,renewing,next=0;
  const secure=httpsServer({...limits,key:identity.key,cert:identity.cert,minVersion:'TLSv1.2',
    handshakeTimeout:6000},handler);
  const plain=httpServer(limits,plainHandler(origin,challenge));
  const connections=new Set();
  async function maintain(){
    if(!refresh||expires-Date.now()>72*3600_000)return;
    if(renewing)return renewing;
    if(Date.now()<next)return;
    next=Date.now()+15*60_000;
    renewing=(async()=>{
      try{
        const replacement=await refresh();
        const checked=tlsIdentity(replacement.cert,replacement.key,hostname);
        if(checked.expires<=expires)throw new Error();
        secure.setSecureContext({key:checked.key,cert:checked.cert,minVersion:'TLSv1.2'});
        expires=checked.expires;
      }catch{console.error('TLS refresh unavailable');}
      finally{renewing=undefined;}
    })();
    return renewing;
  }
  secure.on('secureConnection',stream=>stream.disableRenegotiation());
  for(const server of [secure,plain]){
    server.maxHeadersCount=64;
    server.maxRequestsPerSocket=64;
    server.keepAliveTimeout=5000;
    server.setTimeout(12_000);
    server.on('checkContinue',(_req,res)=>{res.writeHead(417,{Connection:'close'});res.end();});
    server.on('connect',(_req,socket)=>socket.destroy());
    server.on('upgrade',(_req,socket)=>socket.destroy());
    server.on('clientError',(_err,socket)=>socket.destroy());
  }
  const listener=tcpServer(socket=>{
    connections.add(socket);
    socket.once('close',()=>connections.delete(socket));
    socket.on('error',()=>socket.destroy());
    const slow=()=>socket.destroy();
    socket.setTimeout(5500,slow);
    socket.once('readable',async()=>{
      const bytes=socket.read();
      if(!bytes||!bytes.length)return socket.destroy();
      const tls=bytes[0]===22;
      if(!tls&&bytes[0]!==71&&bytes[0]!==72)return socket.destroy();
      socket.removeListener('timeout',slow);
      socket.setTimeout(0);
      socket.unshift(bytes);
      if(tls){
        const maintenance=maintain();
        if(Date.now()>=expires){
          socket.setTimeout(35_000,slow);
          await maintenance;
          socket.removeListener('timeout',slow);
          socket.setTimeout(0);
          if(Date.now()>=expires)return socket.destroy();
        }
      }
      if(socket.destroyed)return;
      if(tls)secure.emit('connection',socket);
      else{
        plain.emit('connection',socket);
        socket.resume();
      }
    });
  });
  listener.maxConnections=96;
  listener.once('listening',()=>void maintain());
  listener.shutdown=()=>{
    listener.close();
    for(const socket of connections)socket.destroy();
  };
  return listener;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  process.umask(0o077);
  try{
    const {STARDUST_ORIGIN:origin,STARDUST_SOCKET:socket,STARDUST_VERIFIER:access,
      STARDUST_KEY:key,STARDUST_CHAIN:chain,STARDUST_CHALLENGE:challenge,STARDUST_RENEW:renew}=process.env;
    const {hostname,port}=new URL(origin);
    if(![socket,access,key,chain].every(isAbsolute)||(challenge&&!isAbsolute(challenge))||
        (renew&&!isAbsolute(renew)))throw new Error();
    const verifier=secureRead(access,150,true).toString('utf8').trim();
    const identity=()=>tlsIdentity(secureRead(chain,65536,false),secureRead(key,8192,true),hostname);
    const directory=process.env.STARDUST_DEVICE_DIRECTORY;
    const devices=directory?deviceStore(directory,verifier,origin):undefined;
    const desk=process.env.STARDUST_CONTROL_SOCKET;
    if(desk&&!isAbsolute(desk))throw new Error();
    const handler=remoteHandler({origin,verifier,devices,snapshot:update=>requestSnapshot(socket,update),
      desk:desk?packet=>requestControl(desk,packet):undefined,
      replyState:()=>requestReplyState(socket),
      connection:process.env.STARDUST_HEALTH_PORT?connectionCheck(process.env.STARDUST_HEALTH_PORT):undefined,
      canPublish:process.env.STARDUST_ALLOW_PUBLISH==='yes'});
    const refresh=renew?async()=>{
      const { execFile }=await import('node:child_process');
      const { promisify }=await import('node:util');
      await promisify(execFile)(renew,[],{timeout:95_000,maxBuffer:8192});
      return identity();
    }:undefined;
    const listener=createEdge({origin,identity:identity(),handler,challenge,refresh});
    listener.on('error',()=>{console.error('Listener unavailable');process.exitCode=1;});
    listener.listen(Number(port||443),'0.0.0.0');
    process.once('SIGTERM',listener.shutdown);
    process.once('SIGINT',listener.shutdown);
  }catch{console.error('Remote startup unavailable');process.exitCode=1;}
}
