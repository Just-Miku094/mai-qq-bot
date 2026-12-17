import { mkdirSync, writeFileSync, readFileSync, lstatSync, mkdtempSync, existsSync, rmSync, renameSync, realpathSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { verifyPreview } from './verify.mjs';
import { preview } from '../preview/http.mjs';
import { previewFiles } from '../preview/catalog.mjs';
import { check } from '../src/foundation.mjs';

// This command stages a *new* directory and never restarts or changes any service.
export function stagePreview({folder,destination,port=3202,statisticsOnly=false}){
  check(Number.isInteger(port)&&port>=1024&&port<=65535,'Unusable port');
  const report=verifyPreview(folder,{statisticsOnly});
  check(report.integrations.send===false&&!report.demo,'Use the demo task for examples');
  const target=resolve(destination);
  const base=realpathSync(dirname(target));
  check(!existsSync(target) && !existsSync(join(base,'stardust.sqlite')),'Select a fresh, isolated location');
  check(!target.startsWith(realpathSync(folder)) && dirname(target)===base,'Keep the preview away from the private snapshot');
  check(/^[a-zA-Z0-9_./-]+$/.test(base),'Select a simple absolute path');
  const temp=mkdtempSync(join(base,'.staging-'));
  const save=(name,contents,mode=0o600)=>writeFileSync(join(temp,name),contents,{mode,flag:'wx'});
  try {
    mkdirSync(join(temp,'site'),{mode:0o700});
    mkdirSync(join(temp,'site','art'),{mode:0o700});
    for(const name of ['http.mjs','shape.mjs','ticket.mjs','catalog.mjs','art/ATTRIBUTION.md',...Object.keys(previewFiles)]){
      const file=new URL('../preview/'+name,import.meta.url);
      check(lstatSync(file).isFile(),'Invalid release asset');
      save('site/'+name,readFileSync(file));
    }
    save('overview.json',JSON.stringify(report)+'\n');
    save('preview.key',randomBytes(32).toString('hex')+'\n');
    const unit=readFileSync(new URL('../deploy/stardust-preview.service.in',import.meta.url),'utf8')
      .replaceAll('@BASE@',base).replaceAll('@PORT@',String(port));
    save('stardust-preview.service',unit);
    const app=preview({reportFile:join(temp,'overview.json'),keyFile:join(temp,'preview.key')});
    check(!app.listening,'Unexpected listener');
    check(!existsSync(target),'Destination already exists');
    renameSync(temp,target);
    return {events:report.totals.events,at:report.at,port};
  }finally{
    if(existsSync(temp))rmSync(temp,{recursive:true,force:true});
  }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  process.umask(0o077);
  const [folder,destination,port='3202',flag]=process.argv.slice(2);
  try {
    check(process.platform==='linux','Linux deployment only');
    check(process.argv.length<=5||(process.argv.length===6&&flag==='--statistics-only'),'Unexpected preview arguments');
    console.log(JSON.stringify(stagePreview({folder,destination,port:Number(port),statisticsOnly:flag==='--statistics-only'})));
  }catch{console.error('Cannot stage preview. Check the source receipt, destination and permissions.');process.exitCode=1;}
}
