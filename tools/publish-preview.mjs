// Operator-only file handoff. This module must never be imported into preview/.
import { existsSync, lstatSync, realpathSync, readFileSync, writeFileSync, renameSync, unlinkSync,
  openSync, fsyncSync, closeSync } from 'node:fs';
import { join, resolve, relative, sep, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { check } from '../src/foundation.mjs';
import { verifyPreview } from './verify.mjs';
import { readSecret } from '../preview/ticket.mjs';
import { decodeReport, MAX_REPORT } from '../preview/shape.mjs';

function privateInput(file,dir=false) {
  const st=lstatSync(file);
  check(dir?st.isDirectory():st.isFile() && st.nlink===1,'Invalid preview target');
  check(process.platform==='win32'||(st.mode&0o077)===0,'Unsafe preview permissions');
  return st;
}
function separate(a,b) {
  const part=relative(a,b);
  return part==='..'||part.startsWith('..'+sep)||isAbsolute(part);
}
export function publishPreview({folder,destination,statisticsOnly=false}) {
  const source=realpathSync(folder),dir=realpathSync(destination);
  check(resolve(destination)===dir&&separate(source,dir)&&separate(dir,source),'Keep the preview isolated');
  privateInput(dir,true);
  check(!existsSync(join(dir,'stardust.sqlite')) && lstatSync(join(dir,'site','http.mjs')).isFile(),'Not a staged preview');
  const secret=join(dir,'preview.key');
  privateInput(secret);
  readSecret(secret);
  const target=join(dir,'overview.json');
  const temp=join(dir,'.overview.next');
  // An exclusive file in the same directory is both the publication lock and
  // the replacement. Never delete a temporary file owned by another publisher.
  let owned=false;
  try {
    const next=verifyPreview(source,{statisticsOnly});
    const body=Buffer.from(JSON.stringify(next)+'\n');
    decodeReport(body);
    const fd=openSync(temp,'wx',0o600);
    owned=true;
    try{writeFileSync(fd,body);fsyncSync(fd);}finally{closeSync(fd);}
    const prior=privateInput(target);
    check(prior.size<=MAX_REPORT,'Preview too large');
    const old=decodeReport(readFileSync(target));
    check(!old.demo&&next.at>old.at&&next.format>=old.format,'Expected a newer snapshot');
    check(privateInput(target).ino===prior.ino,'Concurrent preview change');
    renameSync(temp,target);
    owned=false;
    return {at:next.at,previousAt:old.at,events:next.totals.events,checks:next.verification.checks};
  }finally{
    if(owned)unlinkSync(temp);
  }
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  process.umask(0o077);
  try{
    const [folder,destination,flag]=process.argv.slice(2);
    check(process.argv.length===4||(process.argv.length===5&&flag==='--statistics-only'),'Unexpected preview arguments');
    console.log(JSON.stringify(publishPreview({folder,destination,statisticsOnly:flag==='--statistics-only'})));
  }catch{
    console.error('Preview publication failed. Check the snapshot, age, pending work, target and publication lock.');
    process.exitCode=1;
  }
}
