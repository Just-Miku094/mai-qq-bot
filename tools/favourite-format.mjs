import { imageType,MAX_BYTES } from '../src/bridge/formats.mjs';

// Only the private favourites importer accepts GIF. The chat bridge stays static-only.
// Check the container and bound the cost of compositing. Never run an image decoder.
function gif(b) {
  const width=b.readUInt16LE(6),height=b.readUInt16LE(8);
  const canvas=width*height;
  if (!canvas || width>4096 || height>4096 || canvas>4_194_304) return false;
  const colours=packed=>(packed&128)?2<<(packed&7):0;
  const global=colours(b[10]);
  if (global && b[11]>=global) return false;
  let i=13+3*global,frames=0,control=false,transparent=-1;
  function blocks(needsData) {
    let found=false;
    while (i<b.length) {
      const n=b[i++];
      if (!n) return found||!needsData;
      found=true;
      i+=n;
    }
    return false;
  }
  while (i<b.length) {
    const mark=b[i++];
    if (mark===0x3b) return frames>0 && !control && i===b.length;
    if (mark===0x21) {
      const ext=b[i++];
      if (ext===0xf9) {
        if (control || b[i]!==4 || b[i+5]!==0 || (b[i+1]&0xe0) || (b[i+1]&28)>12) return false;
        control=true;
        transparent=b[i+1]&1?b[i+4]:-1;
        i+=6;
      } else if (ext===0xff || ext===0xfe) {
        if ((ext===0xff && b[i]!==11) || !blocks(ext===0xff)) return false;
      } else return false;
      continue;
    }
    if (mark!==0x2c || i+9>=b.length) return false;
    const x=b.readUInt16LE(i),y=b.readUInt16LE(i+2),w=b.readUInt16LE(i+4),h=b.readUInt16LE(i+6);
    const packed=b[i+8],local=colours(packed);
    if ((!global&&!local) || transparent>=(local||global) || (packed&24) || !w || !h ||
        x+w>width || y+h>height) return false;
    i+=9+3*local;
    if (++frames>512 || canvas*frames>100_000_000 || i>=b.length || b[i]<2 || b[i]>8) return false;
    i++;
    if (!blocks(true)) return false;
    control=false;
    transparent=-1;
  }
  return false;
}

export function favouriteType(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length<20 || bytes.length>MAX_BYTES) return null;
  if (['GIF87a','GIF89a'].includes(bytes.toString('latin1',0,6))) return gif(bytes)?'image/gif':null;
  return imageType(bytes);
}
