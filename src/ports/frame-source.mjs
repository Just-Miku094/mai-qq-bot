// A decoder receives one bounded byte stream on a private Unix socket.
// No names, account data, file paths or network addresses enter its request.
import {connect} from 'node:net';
import {MAX_BYTES,imageType} from '../bridge/formats.mjs';

const MiB=1024*1024;
export const limits=Object.freeze({video:64*MiB,gif:12*MiB,picture:12*MiB});
export const headerSize=10;
const tags=['','picture','gif','video'];

export function sourceKind(bytes) {
  if(!Buffer.isBuffer(bytes)||bytes.length<20)return null;
  const match=(offset,tag)=>bytes.toString('latin1',offset,offset+tag.length)===tag;
  if(match(4,'ftyp')&&bytes.readUInt32BE(0)>=16&&bytes.readUInt32BE(0)<=bytes.length)return 'video';
  if((match(0,'GIF89a')||match(0,'GIF87a'))&&bytes.at(-1)===0x3b)return 'gif';
  if(match(0,'\x89PNG\r\n\x1a\n')||match(0,'\xff\xd8\xff')||match(0,'RIFF')&&match(8,'WEBP'))return 'picture';
  return null;
}
export function validLayout(kind,frames,columns,ms){
  if(![frames,columns,ms].every(Number.isInteger)||ms<0||ms>600_000)return false;
  if(kind==='picture')return frames===1&&columns===1&&ms===0;
  if(kind==='gif')return (frames===1&&columns===1||frames>=2&&frames<=4&&columns===2||frames===6&&columns===3);
  if(kind!=='video'||!ms)return false;
  return ms<=8000?frames===6&&columns===3:ms<=40000?frames===9&&columns===3:frames===12&&columns===4;
}
export function decodeHeader(h){
  if(h.length!==headerSize||h[0]!==1)return null;
  const kind=tags[h[1]],size=h.readUInt32BE(2);
  if(!kind||size<20||size>limits[kind]||h.readUInt32BE(6)!==0)return null;
  return {kind,size};
}
export function framePacket({bytes,kind,frames,columns,ms}){
  if(!validLayout(kind,frames,columns,ms)||imageType(bytes)!=='image/jpeg')throw Error('Invalid frame output');
  const h=Buffer.alloc(headerSize);
  h[0]=frames;h[1]=columns;h.writeUInt32BE(bytes.length,2);h.writeUInt32BE(ms,6);
  return Buffer.concat([h,bytes]);
}

export function frameSource(path){
  if(typeof path!=='string'||!path.startsWith('/')||path.length>100||path.includes('\0'))throw Error('Invalid decoder path');
  return async(bytes,signal)=>{
    const kind=sourceKind(bytes);
    if(!kind||bytes.length>limits[kind]||signal?.aborted)return null;
    const h=Buffer.alloc(headerSize);
    h[0]=1;h[1]=tags.indexOf(kind);h.writeUInt32BE(bytes.length,2);
    return new Promise(resolve=>{
      const socket=connect({path});
      let done=false,total=0;
      const chunks=[];
      const stop=(value=null)=>{
        if(done)return;
        done=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);
        socket.destroy();resolve(value);
      };
      const abort=()=>stop();
      const timer=setTimeout(abort,15000);
      signal?.addEventListener('abort',abort,{once:true});
      socket.once('error',abort);socket.once('close',abort);
      socket.once('connect',()=>{socket.write(h);socket.end(bytes);});
      socket.on('data',data=>{
        total+=data.length;
        if(total>headerSize+MAX_BYTES)return stop();
        chunks.push(data);
      });
      socket.once('end',()=>{
        if(done||total<headerSize)return stop();
        const data=Buffer.concat(chunks,total),bytes=data.subarray(headerSize);
        const frames=data[0],columns=data[1],ms=data.readUInt32BE(6);
        if(data.readUInt32BE(2)!==bytes.length||!validLayout(kind,frames,columns,ms)||imageType(bytes)!=='image/jpeg')return stop();
        stop({bytes,frames,columns,ms});
      });
    });
  };
}
