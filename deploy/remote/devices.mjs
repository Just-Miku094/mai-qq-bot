import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fsyncSync, lstatSync, openSync, realpathSync,
  renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { secureRead } from '../../preview/http.mjs';
import { maxSessions } from './access.mjs';

function valid(rows){
  return Array.isArray(rows)&&rows.length<=maxSessions&&rows.every(r=>
    Array.isArray(r)&&(r.length===2||r.length===3&&r[2]===1)&&typeof r[0]==='string'&&/^[a-f0-9]{64}$/.test(r[0])&&
    Number.isSafeInteger(r[1])&&r[1]>0)&&new Set(rows.map(r=>r[0])).size===rows.length;
}

// One edge process owns this directory. Only digest/expiry pairs survive a
// restart. A change of verifier or HTTPS origin retires the whole set.
export function deviceStore(directory,verifier,origin){
  if(!isAbsolute(directory)||realpathSync(directory)!==resolve(directory))
    throw new Error('Invalid device directory');
  const stat=lstatSync(directory);
  if(!stat.isDirectory()||(process.platform!=='win32'&&
    ((stat.mode&0o077)||stat.uid!==process.getuid())))throw new Error('Unsafe device directory');
  const path=join(directory,'devices.json');
  const sign=rows=>createHmac('sha256',verifier).update('stardust-devices-v1\0')
    .update(origin).update('\0').update(JSON.stringify(rows)).digest();
  function write(rows){
    if(!valid(rows))throw new Error('Invalid remembered devices');
    const tmp=join(directory,'.devices-'+randomBytes(12).toString('hex'));
    const body=JSON.stringify({rows,tag:sign(rows).toString('hex')});
    const fd=openSync(tmp,'wx',0o600);
    try{
      try{writeFileSync(fd,body);fsyncSync(fd);}finally{closeSync(fd);}
      renameSync(tmp,path);
    }catch(err){
      try{unlinkSync(tmp);}catch{}
      throw err;
    }
    if(process.platform!=='win32'){
      // After rename the new file is authoritative, even if synchronizing
      // its directory fails. Never replay the old map into that file.
      try{
        const dir=openSync(directory,constants.O_RDONLY|constants.O_DIRECTORY);
        try{fsyncSync(dir);}finally{closeSync(dir);}
      }catch{console.error('Device directory sync unavailable');}
    }
  }
  function read(){
    let buffer;
    try{buffer=secureRead(path,4096,true);}
    catch(err){if(err.code==='ENOENT')return [];throw err;}
    let stored;
    try{stored=JSON.parse(buffer.toString('utf8'));}catch{}
    if(valid(stored?.rows)&&typeof stored.tag==='string'&&/^[a-f0-9]{64}$/.test(stored.tag)&&
      timingSafeEqual(Buffer.from(stored.tag,'hex'),sign(stored.rows)))return stored.rows;
    write([]);
    return [];
  }
  return {read,write};
}
