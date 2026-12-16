import { createHash } from 'node:crypto';
import { closeSync,openSync,readSync,lstatSync } from 'node:fs';
import { check } from '../src/foundation.mjs';

// Hash the whole file as well as the logical rows. This covers schema and triggers.
export function fileHash(path){
  check(lstatSync(path).isFile(),'Unexpected snapshot file');
  const sha=createHash('sha256'),fd=openSync(path,'r'),part=Buffer.alloc(1024*1024);
  try{
    for(;;){
      const n=readSync(fd,part,0,part.length,null);
      if(!n)return sha.digest('hex');
      sha.update(part.subarray(0,n));
    }
  }finally{closeSync(fd);part.fill(0);}
}
