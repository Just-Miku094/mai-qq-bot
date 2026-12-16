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
export async function connect({host,base,remotePort=3202,operator=false}){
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
    const read=async()=>{
      const response=await fetch(origin+'/api/overview',{headers:{'x-stardust-preview':key},
        redirect:'error',signal:AbortSignal.timeout(8500),cache:'no-store'});
      if(response.status===401||response.status===403)throw Object.assign(new Error('Preview expired'),{code:'PREVIEW_DENIED'});
      if(!response.ok)throw new Error();
      const report=decodeReport(new Uint8Array(await response.arrayBuffer()));
      if(report.demo)throw new Error();
      return report;
    };
    // Only the optional terminal controller gets this callback. No address,
    // query string or browser storage contains the server command.
    const session={origin,report:await read(),read,openURL:()=>origin+'/#key='+key,stop,closed};
    if(operator===true)session.publish=()=>update(host,base);
    return session;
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
// Optional, operator-installed command. Never initiated by the page. No typed
// text is passed to SSH, and all subprocess output stays out of this console.
async function update(host,base){
  const job=spawn('ssh',['-T','-o','BatchMode=yes','-o','ConnectTimeout=10','-o','ForwardAgent=no',
    '-o','ForwardX11=no','-o','ClearAllForwardings=yes',host,base+'/bin/update-preview'],
    {stdio:'ignore',windowsHide:true,shell:false,timeout:120000});
  const [code]=await once(job,'close');
  if(code!==0)throw new Error('Update failed');
}
const describe=report=>'数据截至北京时间 '+new Date(report.at).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hourCycle:'h23'})+
  '，共 '+report.totals.events.toLocaleString('zh-CN')+' 条消息记录。';
export async function waitForInput({session,input,publish,print=console.log}){
  let pending=null,finished=false;
  const close=()=>input.close();
  const handle=line=>{
    if(finished)return;
    const choice=line.trim().toLowerCase();
    if(!publish||!choice){close();return;}
    if(choice!=='u'){print('输入 U 并按回车更新，直接回车关闭。');return;}
    if(pending){print('正在更新，请稍候。');return;}
    print('正在核对新快照，当前预览仍可使用。');
    pending=Promise.resolve().then(async()=>{
      try{
        const before=await session.read();
        await publish();
        const after=await session.read();
        if(after.at<=before.at)throw new Error();
        if(!finished)print(describe(after)+' 请在页面点击刷新。');
      }catch{
        if(!finished)print('暂时无法确认更新。请检查连接，重新打开预览并核对时间。');
      }finally{pending=null;}
    });
  };
  const exit=once(input,'close');
  input.on('line',handle);
  input.once('SIGINT',close);
  try{
    print(describe(session.report));
    print((publish?'输入 U 并按回车重新取数。':'')+'直接回车关闭连接。浏览器凭据最长有效一小时。');
    await Promise.race([exit,session.closed]);
  }finally{
    finished=true;
    input.off('line',handle);
    input.off('SIGINT',close);
    close();
    if(pending)await pending;
  }
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const [host,base,remotePort='3202',...flags]=process.argv.slice(2);
  let session,desk;
  try{
    if(flags.some(f=>!['--check','--operator','--desktop'].includes(f))||new Set(flags).size!==flags.length)throw new Error();
    const check=flags.includes('--check');
    const operator=!check&&flags.includes('--operator')&&process.stdin.isTTY===true;
    if(!check)console.log('正在连接主机并核验快照，请保持此窗口开启。');
    session=await connect({host,base,remotePort:Number(remotePort),operator});
    if(flags.includes('--desktop')){
      const {startDesktop}=await import('./desktop.mjs');
      desk=await startDesktop(session);
    }
    if(check){
      if(desk)await desk.check();
      console.log((desk?'Desktop':'Preview')+' verified. '+session.report.verification.checks+' checks.');
    }
    else{
      await openBrowser((desk??session).openURL());
      console.log(desk?'星尘桌面只读预览已打开，数据来自主机。':'星尘只读预览已打开。');
      if(desk?.fallback)console.log('常用端口已占用。本次使用临时端口，外观偏好可能不同。');
      const input=createInterface({input:process.stdin,output:process.stdout});
      await waitForInput({session,input,publish:session.publish});
    }
  }catch{
    console.error('无法打开只读预览。请检查 SSH 别名、服务器路径和本机浏览器。');
    process.exitCode=1;
  }finally{
    try{await desk?.stop();}finally{await session?.stop();}
  }
}
