// Anonymous aggregate for a bound working copy. A frozen import remains the
// separate authority for migration counts and provenance.
import {readFileSync,lstatSync,renameSync,writeFileSync,unlinkSync} from 'node:fs';
import {join,dirname,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {randomBytes} from 'node:crypto';
import {open} from '../src/storage.mjs';
import {check,parse,id} from '../src/foundation.mjs';
import {operatingOverview} from '../src/review.mjs';
import {validateReport,decodeReport} from '../preview/shape.mjs';
import {fileHash} from './receipt.mjs';
import {verify} from './verify.mjs';

export function reportFromCopy({folder,work,now=Date.now()}){
  const evidence=join(folder,'stardust.sqlite');
  const origin=join(work,'origin.json');
  const path=join(work,'data.sqlite');
  check([evidence,origin,path].every(x=>lstatSync(x).isFile()),'Expected local files');
  const source=verify(folder);
  const info=parse(readFileSync(origin,'utf8'));
  check(info?.source===fileHash(evidence)&&source.at===info.at,'Migration changed');
  const db=open(path,{readOnly:true});
  try{
    const selfId=id(parse(db.prepare("SELECT value FROM service_notes WHERE key='runtime:account'").get()?.value)?.account);
    return validateReport(operatingOverview(db,{at:now,prepared:info.prepared,source,selfId}));
  }finally{db.close();}
}
export function publishReport({folder,work,output,now}){
  check(![resolve(folder),resolve(work)].includes(resolve(dirname(output)))&&
    output.endsWith('overview.json')&&lstatSync(output).isFile(),'Separate report required');
  const previous=decodeReport(readFileSync(output));
  const report=reportFromCopy({folder,work,now});
  check(!previous.demo&&report.at>previous.at&&
    (previous.operation?.migrated??previous.at)===report.operation.migrated&&
    (!previous.operation||previous.operation.prepared===report.operation.prepared),'Mismatched dashboard');
  const temp=output+'.'+randomBytes(10).toString('hex');
  const body=Buffer.from(JSON.stringify(report)+'\n');
  decodeReport(body);
  writeFileSync(temp,body,{mode:0o600,flag:'wx'});
  try{renameSync(temp,output);}catch(e){unlinkSync(temp);throw e;}
  return {at:report.at,format:report.format};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  process.umask(0o077);
  try{
    check(process.argv.length===5,'Invalid command');
    const [folder,work,output]=process.argv.slice(2);
    console.log(JSON.stringify(publishReport({folder,work,output})));
  }catch{
    console.error('Cannot verify the operating report. Previous snapshot retained.');
    process.exitCode=1;
  }
}
