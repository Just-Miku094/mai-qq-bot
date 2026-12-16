import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { decodeReport } from '../preview/shape.mjs';

async function portNumber(){
  const socket=createServer();
  socket.listen({host:'127.0.0.1',port:0,exclusive:true});
  await once(socket,'listening');
  const port=socket.address().port;
  await new Promise(resolve=>socket.close(resolve));
  return port;
}
export async function connect({host,base,remotePort=3202}){
  if(!/^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/.test(host||'') ||
     !/^\/[A-Za-z0-9_/.-]+$/.test(base||'') || base.includes('..') ||
     !Number.isInteger(remotePort)||remotePort<1024||remotePort>65535)throw new Error('Check SSH alias and path');
  const port=await portNumber();
  const origin='http://127.0.0.1:'+port;
  const ssh=spawn('ssh',['-T','-o','BatchMode=yes','-o','ExitOnForwardFailure=yes','-o','ConnectTimeout=10',
    '-o','ForwardAgent=no','-o','ForwardX11=no','-o','ServerAliveInterval=30','-o','ServerAliveCountMax=3',
    '-L','127.0.0.1:'+port+':127.0.0.1:'+remotePort,host,base+'/runtime/bin/node',base+'/preview/site/ticket.mjs','--pipe'],
    {stdio:['pipe','pipe','ignore'],windowsHide:true,shell:false});
  const lines=createInterface({input:ssh.stdout});
  const closed=new Promise(resolve=>{ssh.once('close',resolve);ssh.once('error',()=>resolve(-1));});
  ssh.stdin.on('error',()=>{});
  let finished=false,timer;
  const stop=async()=>{
    if(finished)return closed;
    finished=true;lines.close();ssh.stdin.end();
    const force=setTimeout(()=>ssh.kill(),1500);
    try {return await closed;} finally {clearTimeout(force);}
  };
  try{
    const key=await Promise.race([once(lines,'line').then(([line])=>line),closed.then(()=>''),
      new Promise(resolve=>{timer=setTimeout(()=>resolve(''),18000);})]);
    if(!/^[a-f0-9]{64}$/.test(key))throw new Error();
    const response=await fetch(origin+'/api/overview',{headers:{'x-stardust-preview':key},
      redirect:'error',signal:AbortSignal.timeout(8500)});
    if(!response.ok)throw new Error();
    const report=decodeReport(new Uint8Array(await response.arrayBuffer()));
    if(report.demo)throw new Error();
    return {origin,report,openURL:()=>origin+'/#key='+key,stop,closed};
  }catch{
    await stop();
    throw new Error('Private SSH preview unavailable');
  }finally{clearTimeout(timer);}
}
async function openBrowser(url){
  const [program,args]=process.platform==='win32'
    ?['rundll32.exe',['url.dll,FileProtocolHandler',url]]
    :process.platform==='darwin'?['open',[url]]:['xdg-open',[url]];
  const child=spawn(program,args,{stdio:'ignore',windowsHide:true,shell:false});
  await once(child,'spawn');
  child.unref();
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const [host,base,remotePort='3202',mode]=process.argv.slice(2);
  let session;
  try{
    session=await connect({host,base,remotePort:Number(remotePort)});
    if(mode==='--check')console.log('Preview verified. '+session.report.verification.checks+' checks.');
    else{
      await openBrowser(session.openURL());
      console.log('星尘只读预览已打开。按回车关闭隧道。浏览器凭据最长有效一小时。');
      const input=createInterface({input:process.stdin,output:process.stdout});
      try{
        await Promise.race([once(input,'line'),once(input,'close'),once(input,'SIGINT'),session.closed]);
      }finally{input.close();}
    }
  }catch{
    console.error('无法打开只读预览。请检查 SSH 别名、服务器路径和本机浏览器。');
    process.exitCode=1;
  }finally{if(session)await session.stop();}
}
