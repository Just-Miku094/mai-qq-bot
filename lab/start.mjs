import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {startLab} from './server.mjs';

let app;
try{
  app=await startLab();
  if(process.argv.includes('--check')){
    const url=new URL(app.openURL());
    const res=await fetch(app.origin+'/api/lab',{headers:{'x-stardust-lab':new URLSearchParams(url.hash.slice(1)).get('key')},redirect:'error'});
    if(!res.ok||!(await res.json()).demo)throw new Error();
    console.log('星尘管理演练正常。当前只使用内存中的虚构数据。');
  }else{
    const url=app.openURL();
    const [cmd,args]=process.platform==='win32'?['rundll32.exe',['url.dll,FileProtocolHandler',url]]:
      process.platform==='darwin'?['open',[url]]:['xdg-open',[url]];
    const child=spawn(cmd,args,{windowsHide:true,shell:false,stdio:'ignore'});
    await once(child,'spawn');child.unref();
    console.log('已打开星尘管理演练。本次操作只保留在内存里。请不要输入真实资料。');
    console.log('按回车关闭，演练数据会随之清空。');
    const input=createInterface({input:process.stdin,output:process.stdout});
    try{await Promise.race([once(input,'line'),once(input,'close'),once(input,'SIGINT'),once(process,'SIGTERM')]);}
    finally{input.close();}
  }
}catch{console.error('演练未能启动，请检查 Node.js 版本、浏览器和可用的本机端口。');process.exitCode=1;}
finally{await app?.close();}
