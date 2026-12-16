import { mkdtempSync,rmSync,writeFileSync,mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildExample } from '../fixtures/source.mjs';
import { migrate } from './migrate.mjs';

const scratch=mkdtempSync(join(tmpdir(),'stardust-demo-'));
try{
  const data=await migrate(buildExample(scratch));
  const target=process.argv[2]||'state/demo';
  mkdirSync(target,{mode:0o700,recursive:true});
  writeFileSync(join(target,'overview.json'),JSON.stringify({...data,demo:true},null,2),{mode:0o600});
  console.log('Created synthetic preview data.');
}finally{rmSync(scratch,{recursive:true,force:true});}
