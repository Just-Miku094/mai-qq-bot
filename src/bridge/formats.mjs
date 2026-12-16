import { crc32 } from 'node:zlib';

export const MAX_BYTES = 3*1024*1024;
const fits = (w,h) => w>0 && h>0 && w<=8192 && h<=8192 && w*h<=16_777_216;
const depths = {0:[1,2,4,8,16],2:[8,16],3:[1,2,4,8],4:[8,16],6:[8,16]};

// Container checks only. The bridge does not decompress pictures or execute codecs.
function png(b) {
  let data = false;
  for (let i=8; i+12<=b.length;) {
    const n=b.readUInt32BE(i), tag=b.toString('latin1',i+4,i+8);
    const end=i+8+n;
    if (end+4>b.length || crc32(b.subarray(i+4,end))!==b.readUInt32BE(end)) return false;
    if (tag==='IHDR') {
      if (i!==8 || n!==13 || !fits(b.readUInt32BE(i+8),b.readUInt32BE(i+12))) return false;
      if (!depths[b[i+17]]?.includes(b[i+16]) || b[i+18]!==0 || b[i+19]!==0 || b[i+20]>1) return false;
    } else if (i===8 || ['acTL','fcTL','fdAT'].includes(tag)) return false;
    if (tag==='IDAT' && n) data=true;
    if (tag==='IEND') return data && !n && end+4===b.length;
    i=end+4;
  }
  return false;
}

function jpeg(b) {
  if (b.at(-2)!==255 || b.at(-1)!==217) return false;
  let frame=false;
  for (let i=2; i+4<b.length;) {
    if (b[i++]!==255) return false;
    while (b[i]===255) i++;
    if (i+3>b.length) return false;
    const mark=b[i++], n=b.readUInt16BE(i);
    if (n<2 || i+n>b.length-2) return false;
    if ([0xc0,0xc1,0xc2].includes(mark)) {
      if (frame || n<11 || n!==8+3*b[i+7] || !fits(b.readUInt16BE(i+5),b.readUInt16BE(i+3))) return false;
      frame=true;
    }
    if (mark===0xda) return frame && n>=8 && i+n<b.length-2;
    i+=n;
  }
  return false;
}

function webp(b) {
  if (b.readUInt32LE(4)!==b.length-8) return false;
  let canvas,frame;
  let i=12;
  while (i+8<=b.length) {
    const tag=b.toString('latin1',i,i+4), n=b.readUInt32LE(i+4);
    const p=i+8;
    if (p+n>b.length) return false;
    if (tag==='VP8X') {
      if (i!==12 || n!==10 || (b[p]&2)) return false;
      canvas=[1+b.readUIntLE(p+4,3),1+b.readUIntLE(p+7,3)];
    } else if (tag==='VP8L') {
      if (frame || n<=5 || b[p]!==47) return false;
      const bits=b.readUInt32LE(p+1);
      frame=[1+(bits&16383),1+((bits>>>14)&16383)];
    } else if (tag==='VP8 ') {
      if (frame || n<=10 || b.readUIntLE(p+3,3)!==0x2a019d) return false;
      frame=[b.readUInt16LE(p+6)&16383,b.readUInt16LE(p+8)&16383];
    } else if (!['ICCP','EXIF','XMP ','ALPH'].includes(tag)) return false;
    i=p+n+(n&1);
  }
  return i===b.length && frame && fits(...frame) &&
    (!canvas || (canvas[0]===frame[0] && canvas[1]===frame[1]));
}

export function imageType(b) {
  if (!Buffer.isBuffer(b) || b.length<20 || b.length>MAX_BYTES) return null;
  if (b.toString('hex',0,8)==='89504e470d0a1a0a' && png(b)) return 'image/png';
  if (b.readUInt16BE(0)===0xffd8 && jpeg(b)) return 'image/jpeg';
  if (b.toString('latin1',0,4)==='RIFF' && b.toString('latin1',8,12)==='WEBP' && webp(b)) return 'image/webp';
  return null;
}
