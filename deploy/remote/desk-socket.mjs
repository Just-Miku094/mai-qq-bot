// The only endpoint is a local stream socket. A single bounded JSON envelope
// per connection prevents request mixing. No commands, file paths or credentials.
import {createConnection,createServer} from 'node:net';
import {chmodSync,chownSync,lstatSync,realpathSync,unlinkSync} from 'node:fs';
import {dirname,isAbsolute} from 'node:path';
import {once} from 'node:events';

export const reads=['summary','rooms','thread','messages.search','members','roster','room.status','voice.status','events','profile','notes','versions','people','stickers','sticker'];
export const writes=['room.seen','room.mode','room.settings','pause','life.pause','settings','profile.save','profile.restore','note.edit','note.archive',
  'note.restore','sticker.hide','sticker.show','text.preview','text.send','receipt'];
const commands=new Set([...reads,...writes]);
const plain=o=>o!==null&&typeof o==='object'&&!Array.isArray(o)&&Object.getPrototypeOf(o)===Object.prototype;
const valid=p=>plain(p)&&Object.entries(p).length<=16&&Object.entries(p).every(([key,v])=>
  /^[a-z][a-zA-Z]{0,31}$/.test(key)&&!['constructor','prototype'].includes(key)&&
  (typeof v==='string'&&v.length<=13000||typeof v==='boolean'||Number.isSafeInteger(v)));
export const validAction=packet=>plain(packet)&&Object.keys(packet).sort().join(' ')==='op params'&&
  commands.has(packet.op)&&valid(packet.params);
export const validPacket=packet=>plain(packet)&&Object.keys(packet).sort().join(' ')==='actor op params'&&
  typeof packet.actor==='string'&&/^[a-f0-9]{64}$/.test(packet.actor)&&validAction({op:packet.op,params:packet.params});
export const requestBytes=64*1024;
export const responseBytes=op=>op==='sticker'?5*1024*1024:1024*1024;
const codes=new Set(['invalid','stale','busy','offline','limited','missing','expired','unavailable','uncertain']);
const encode=value=>Buffer.from(JSON.stringify(value));
function readBody(socket,limit){
  return new Promise((resolve,reject)=>{
    let size=0;
    const parts=[];
    const bad=()=>{socket.destroy();reject(new Error('Incomplete control response'));};
    socket.once('error',bad);
    socket.once('close',()=>{if(!socket.readableEnded)bad();});
    socket.on('data',chunk=>{
      size+=chunk.length;
      if(size>limit)return bad();
      parts.push(chunk);
    });
    socket.once('end',()=>{
      try{resolve(JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(Buffer.concat(parts))));}
      catch{bad();}
    });
  });
}

export function controlBridge(dispatch){
  const server=createServer({allowHalfOpen:true},async socket=>{
    socket.on('error',()=>socket.destroy());
    socket.setTimeout(3500,()=>socket.destroy());
    try{
      const packet=await readBody(socket,requestBytes+256);
      if(!validPacket(packet)||socket.destroyed)return socket.destroy();
      socket.setTimeout(27_000);
      try{
        const value=await dispatch(packet);
        if(!plain(value))throw new Error();
        const body=encode({ok:true,value});
        if(body.length>responseBytes(packet.op))throw new Error();
        if(!socket.destroyed)socket.end(body);
      }catch(e){
        const code=codes.has(e?.code)?e.code:'invalid';
        if(!socket.destroyed)socket.end(encode({ok:false,code}));
      }
    }catch{socket.destroy();}
  });
  server.maxConnections=12;
  return server;
}

export async function listenControl(path,gid,dispatch){
  if(!isAbsolute(path)||path.length>104||!Number.isSafeInteger(gid)||gid<1||!process.getgroups().includes(gid))
    throw new Error('Bad management socket');
  const dir=dirname(path),stat=lstatSync(dir);
  if(realpathSync(dir)!==dir||!stat.isDirectory()||stat.uid!==process.getuid()||stat.mode&0o022)
    throw new Error('Invalid management parent');
  const old=lstatSync(path,{throwIfNoEntry:false});
  if(old){
    if(!old.isSocket()||old.uid!==process.getuid())throw new Error('Bad management path');
    unlinkSync(path);
  }
  const server=controlBridge(dispatch);
  const ready=once(server,'listening');
  server.listen(path);
  await ready;
  try{
    chownSync(path,process.getuid(),gid);
    chmodSync(path,0o660);
  }catch(e){server.close();throw e;}
  return server;
}
export async function requestControl(path,packet){
  if(!isAbsolute(path)||!validPacket(packet))throw new Error('Invalid desk request');
  const payload=encode(packet);
  if(payload.length>requestBytes+256)throw new Error('Long request');
  const socket=createConnection(path);
  socket.on('error',()=>socket.destroy());
  socket.setTimeout(26_000,()=>socket.destroy());
  socket.once('connect',()=>socket.end(payload));
  let result;
  try{result=await readBody(socket,responseBytes(packet.op));}
  finally{socket.destroy();}
  if(result?.ok===true&&plain(result.value))return result.value;
  const code=codes.has(result?.code)?result.code:'unavailable';
  throw Object.assign(new Error('Desk request not completed'),{code});
}
