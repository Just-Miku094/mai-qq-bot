import { pathToFileURL } from 'node:url';
import { check } from '../src/foundation.mjs';
import { preflight,assess,resumeAssessment } from './model-guard.mjs';

export async function command(args,fetchImpl){
  const [mode,folder,name]=args;
  if(mode==='--check'&&(args.length===1||args.length===2))return preflight(folder);
  if(mode==='--acknowledge'&&args.length===3&&/^\d{13}$/.test(name))return resumeAssessment(folder,Number(name));
  check(mode==='--run'&&args.length===3&&process.platform==='linux'&&
    process.env.NODE_TLS_REJECT_UNAUTHORIZED!=='0'&&!process.env.NODE_USE_ENV_PROXY,
    'Invalid assessment request');
  return assess(folder,name,{fetchImpl});
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{
    const result=await command(process.argv.slice(2),globalThis.fetch);
    console.log(JSON.stringify(result));
    if(['stopped','blocked'].includes(result.mode))process.exitCode=2;
  }catch{
    console.error('Assessment stopped. Check mode, local permissions, settings and pending review.');
    process.exitCode=1;
  }
}
