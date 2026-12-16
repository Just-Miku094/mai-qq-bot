import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync, lstatSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const period=30*60*1000;
const isKey=k=>typeof k==='string' && /^[a-f0-9]{64}$/.test(k);
export function readSecret(file) {
  const info=lstatSync(file);
  if(!info.isFile()||info.size>128||(process.platform!=='win32'&&(info.mode&0o077)))throw new Error('Invalid key permissions');
  const key=readFileSync(file,'utf8').trim();
  if(!isKey(key))throw new Error('Invalid key file');
  return key;
}
// The long-term secret stays on the hosts where the protected snapshot lives.
export function ticket(key,now=Date.now()) {
  if(!isKey(key))throw new Error('Missing local key');
  return createHmac('sha256',Buffer.from(key,'hex')).update('stardust-preview-v1/'+Math.floor(now/period)).digest('hex');
}
export function authorized(key,value,now=Date.now()) {
  if(!key)return true; // Only possible for synthetic data.
  if(!isKey(value))return false;
  const token=Buffer.from(value,'hex');
  const current=timingSafeEqual(Buffer.from(ticket(key,now),'hex'),token);
  const previous=timingSafeEqual(Buffer.from(ticket(key,now-period),'hex'),token);
  return current||previous;
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  // Only the SSH helper consumes stdout. Never print credentials into a terminal.
  try{
    if(process.stdout.isTTY || process.argv[2]!=='--pipe')throw new Error();
    const key=readSecret(new URL('../preview.key',import.meta.url));
    process.stdout.write(ticket(key)+'\n');
    process.stdin.resume();
    process.stdin.once('end',()=>process.exit(0));
  }catch{process.exitCode=1;}
}
