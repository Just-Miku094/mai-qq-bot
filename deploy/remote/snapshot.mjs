import { createServer, createConnection } from 'node:net';
import { chmodSync, lstatSync, unlinkSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isAbsolute } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { secureRead } from '../../preview/http.mjs';
import { decodeReport, MAX_REPORT } from '../../preview/shape.mjs';

const exec=promisify(execFile);

// Fixed one-byte requests over a private Unix socket. No paths, headers,
// arguments, output from a command or browser credentials cross this boundary.
const modes=['unknown','legacy-paused','legacy-open','paused','checking','active','degraded','limited','blocked','stale'];
export function snapshotBridge({read,publish,replyState,clock=Date.now}){
  let next=0,updating=false,last;
  let sample,expires=0;
  function checked(){
    const value=decodeReport(read());
    const body=Buffer.from(JSON.stringify(value));
    if(value.demo||last&&(value.format<last.format||value.at<last.at||
        (value.at===last.at&&!last.body.equals(body))))
      throw new Error('Unexpected snapshot');
    last={at:value.at,format:value.format,body};
    return body;
  }
  checked();
  async function respond(action){
    if(action===0)return checked();
    if(action===2){
      if(!replyState)return Buffer.of(0);
      if(!sample||clock()>=expires){
        expires=clock()+2000;
        sample=Promise.resolve().then(replyState).then(value=>Math.max(0,modes.indexOf(value)),()=>0);
      }
      return Buffer.of(await sample);
    }
    if(action!==1||!publish)throw new Error('Unknown operation');
    const now=clock();
    if(updating||now<next){
      // One bounded, unsigned byte after the busy marker, never a timestamp.
      const seconds=Math.min(60,Math.max(1,Math.ceil((next-now)/1000)));
      return Buffer.of(0x42,seconds);
    }
    next=now+60_000;
    updating=true;
    try{
      const before=checked();
      await publish();
      const result=checked();
      if(before.equals(result))throw new Error('Snapshot did not advance');
      return result;
    }finally{updating=false;}
  }
  const server=createServer({allowHalfOpen:true},socket=>{
    let action;
    socket.on('error',()=>socket.destroy());
    socket.setTimeout(3000,()=>socket.destroy());
    socket.on('data',chunk=>{
      if(action!==undefined||chunk.length!==1||chunk[0]>2)return socket.destroy();
      action=chunk[0];
    });
    socket.on('end',async()=>{
      if(socket.destroyed||action===undefined)return socket.destroy();
      socket.setTimeout(0);
      try{socket.end(await respond(action));}
      catch{socket.end('E');}
    });
  });
  server.maxConnections=12;
  return server;
}

export function requestReplyState(socketPath){
  return new Promise(resolve=>{
    const client=createConnection(socketPath);
    const finish=value=>{client.destroy();resolve(value);};
    let state;
    client.setTimeout(2200,()=>finish('unknown'));
    client.on('error',()=>finish('unknown'));
    client.on('connect',()=>client.end(Buffer.of(2)));
    client.on('data',chunk=>{
      if(state!==undefined||chunk.length!==1)return finish('unknown');
      state=modes[chunk[0]]??'unknown';
    });
    client.on('end',()=>finish(state??'unknown'));
    client.on('close',()=>resolve('unknown'));
  });
}

export function requestSnapshot(socketPath,update=false){
  return new Promise((resolve,reject)=>{
    const client=createConnection(socketPath);
    let size=0;
    const chunks=[];
    const fail=()=>{client.destroy();reject(new Error('Snapshot unavailable'));};
    client.setTimeout(update?135_000:4500,fail);
    client.on('error',fail);
    client.on('connect',()=>client.end(Buffer.of(update?1:0)));
    client.on('data',chunk=>{
      size+=chunk.length;
      if(size>MAX_REPORT)return fail();
      chunks.push(chunk);
    });
    client.on('end',()=>{
      const body=Buffer.concat(chunks);
      if(body[0]===0x42){
        if(body.length===1)return reject(Object.assign(new Error('Busy'),{code:'BUSY',seconds:60}));
        if(body.length!==2||body[1]<1||body[1]>60)return fail();
        return reject(Object.assign(new Error('Busy'),{code:'BUSY',seconds:body[1]}));
      }
      try{
        if(decodeReport(body).demo)return fail();
        resolve(body);
      }catch{fail();}
    });
  });
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const {STARDUST_REPORT:report,STARDUST_SOCKET:path,STARDUST_PUBLISH:program,STARDUST_REPLY_STATUS:status}=process.env;
  process.umask(0o077);
  try{
    if(!isAbsolute(report)||!isAbsolute(path)||(program&&!isAbsolute(program))||(status&&!isAbsolute(status)))throw new Error();
    const old=lstatSync(path,{throwIfNoEntry:false});
    if(old){
      if(!old.isSocket()||old.uid!==process.getuid())throw new Error();
      unlinkSync(path);
    }
    const bridge=snapshotBridge({read:()=>secureRead(report,MAX_REPORT,true),
      replyState:status?async()=>(await exec(status,[],{timeout:1500,maxBuffer:64,windowsHide:true})).stdout.trim():undefined,
      publish:program?()=>exec(program,[],{timeout:125_000,maxBuffer:4096,windowsHide:true}):undefined});
    bridge.on('error',()=>{console.error('Snapshot bridge unavailable');process.exitCode=1;});
    bridge.listen(path,()=>chmodSync(path,0o660));
    const stop=()=>bridge.close();
    process.once('SIGTERM',stop);
    process.once('SIGINT',stop);
  }catch{console.error('Snapshot bridge unavailable');process.exitCode=1;}
}
