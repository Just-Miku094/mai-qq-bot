// Bounded OneBot text frames (RFC 6455). No extensions, compression or binary messages.
import { randomBytes } from 'node:crypto';
import { check } from '../foundation.mjs';
import { MAX_WEBHOOK_BYTES } from './onebot.mjs';

const valid=ok=>check(ok,'Invalid local event frame');
const utf8=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});

// The only outbound frames this receiver can write are Close, Ping and Pong.
export function controlFrame(opcode,bytes=Buffer.alloc(0)){
  valid([8,9,10].includes(opcode)&&Buffer.isBuffer(bytes)&&bytes.length<=125);
  const out=Buffer.allocUnsafe(6+bytes.length);
  out[0]=0x80|opcode;
  out[1]=0x80|bytes.length;
  const mask=randomBytes(4);
  mask.copy(out,2);
  for(let i=0;i<bytes.length;i++)out[i+6]=bytes[i]^mask[i%4];
  return out;
}

function validateClose(payload) {
  if(!payload.length)return;
  valid(payload.length>=2);
  const code=payload.readUInt16BE(0);
  valid((code>=1000&&code<=1014&&![1004,1005,1006].includes(code))||(code>=3000&&code<=4999));
  utf8.decode(payload.subarray(2));
}

export function eventFrames({onText,onControl}){
  const header=Buffer.alloc(10);
  let cursor=0,need=2,opcode,fin,payload,used=0;
  let parts=[],total=0,ended=false;
  function start(){
    const first=header[0],second=header[1];
    fin=!!(first&128);
    opcode=first&15;
    valid(!(first&112)&&!(second&128)&&[0,1,8,9,10].includes(opcode));
    let n=second;
    if(opcode>=8)valid(fin&&n<=125);
    if(n===126){
      n=header.readUInt16BE(2);
      valid(n>=126);
    }else if(n===127){
      valid(header.readUInt32BE(2)===0);
      n=header.readUInt32BE(6);
      valid(n>65535);
    }
    if(opcode<8){
      valid((opcode===0)===(parts.length>0));
      valid(parts.length<1024 && total+n<=MAX_WEBHOOK_BYTES);
    }
    payload=Buffer.allocUnsafe(n);
    used=0;
  }
  function finish(){
    const value=payload;
    cursor=0;need=2;payload=null;
    if(opcode>=8){
      if(opcode===8){validateClose(value);ended=true;}
      onControl(opcode,value);
      return;
    }
    parts.push(value);
    total+=value.length;
    if(!fin)return;
    const bytes=parts.length===1?value:Buffer.concat(parts,total);
    parts=[];total=0;
    const event=JSON.parse(utf8.decode(bytes));
    valid(event && typeof event==='object' && !Array.isArray(event));
    if(onText(event)===false)ended=true;
  }
  function push(chunk){
    valid(Buffer.isBuffer(chunk)&&!ended);
    let i=0;
    while(i<chunk.length&&!ended){
      if(!payload){
        const n=Math.min(need-cursor,chunk.length-i);
        chunk.copy(header,cursor,i,i+n);
        cursor+=n;i+=n;
        if(cursor<need)continue;
        if(need===2){
          need=header[1]===126?4:header[1]===127?10:2;
          if(cursor<need)continue;
        }
        start();
      }
      const n=Math.min(payload.length-used,chunk.length-i);
      chunk.copy(payload,used,i,i+n);
      used+=n;i+=n;
      if(used===payload.length)finish();
    }
  }
  return {push,partial:()=>!!(cursor||parts.length)};
}
