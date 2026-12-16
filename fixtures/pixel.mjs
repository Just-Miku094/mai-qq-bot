import { crc32,deflateSync } from 'node:zlib';

// Synthetic one-pixel PNG. Non-default dimensions are for rejection tests only.
export function png(width=1,height=1,shade=150) {
  const chunk=(name,data)=>{
    const part=Buffer.alloc(12+data.length);
    part.writeUInt32BE(data.length,0);
    part.write(name,4);
    data.copy(part,8);
    part.writeUInt32BE(crc32(part.subarray(4,-4)),part.length-4);
    return part;
  };
  const head=Buffer.alloc(13);
  head.writeUInt32BE(width);
  head.writeUInt32BE(height,4);
  head[8]=8;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',head),
    chunk('IDAT',deflateSync(Buffer.from([0,shade]))),chunk('IEND',Buffer.alloc(0))]);
}
