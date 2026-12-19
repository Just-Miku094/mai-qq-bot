// Fixed test pattern. No source image, disk input, metadata or network.
import {crc32,deflateSync} from 'node:zlib';
export function scaleModel(alternate=false){
  const w=640,h=380,stride=w*3+1,pixels=Buffer.alloc(stride*h);
  const box=(x,y,a,b,color)=>{
    for(let j=y;j<y+b;j++)for(let i=x;i<x+a;i++)pixels.writeUIntBE(color,j*stride+1+i*3,3);
  };
  box(0,0,w,h,0xf2f4f8);
  box(88,286,470,12,0xa9b6bd);
  box(64,318,515,18,0x515765);
  for(const x of [147,457]){
    box(x,240,53,78,0x29354d);
    box(x+12,267,29,27,0x808592);
  }
  box(123,112,405,154,alternate?0x984313:0x226894);
  box(92,144,454,92,alternate?0xc46b2c:0x3280ae);
  box(499,101,31,117,0x0e435d);
  box(499,82,31,17,0xf4af32);
  box(160,70,162,72,0x226894);
  box(179,86,123,36,0x98ddfb);
  box(128,163,55,33,0xfcaa2a);
  box(243,125,202,117,0x1f374d);
  // Two large stencilled letters, chosen solely for this fixture.
  if(alternate){
    box(260,143,17,82,0xffffff);
    box(260,209,74,16,0xffffff);
  }else for(let i=0;i<82;i++){
    box(260+Math.floor(i*0.72),143+i,15,1,0xffffff);
    box(319-Math.floor(i*0.72),143+i,15,1,0xffffff);
  }
  box(349,143,76,16,0xffffff);
  box(379,143,17,82,0xffffff);
  return encode(w,h,pixels);
}

// Six synthetic frames with a single color change. The answer is in the
// pixels alone, separate from the lettering in the companion still.
export function sequence(){
  const w=768,h=288,stride=w*3+1,pixels=Buffer.alloc(stride*h);
  for(let row=0;row<h;row++){
    for(let col=0;col<w;col++){
      const x=col%256,y=row%144;
      if(x<2||x>=254||y<2||y>=142)continue;
      pixels.writeUIntBE(row<144?0xed2020:0x1848ef,row*stride+1+col*3,3);
    }
  }
  return encode(w,h,pixels);
}
function encode(w,h,pixels){
  const chunk=(name,data)=>{
    const track=Buffer.alloc(data.length+12);
    track.writeUInt32BE(data.length);track.write(name,4);data.copy(track,8);
    track.writeUInt32BE(crc32(track.subarray(4,-4)),track.length-4);
    return track;
  };
  const head=Buffer.alloc(13);head.writeUInt32BE(w);head.writeUInt32BE(h,4);head[8]=8;head[9]=2;
  return {mimeType:'image/png',bytes:Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),
    chunk('IHDR',head),chunk('IDAT',deflateSync(pixels)),chunk('IEND',Buffer.alloc(0))])};
}
