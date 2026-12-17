import { get } from 'node:http';

// Optional, operator-configured, on-demand check. Only an unauthenticated
// loopback health endpoint can be read. No browser input, redirects, cookies,
// upstream text, version or account details are passed through.
export function connectionCheck(port,{clock=Date.now,deadline=850}={}){
  if(!/^[1-9]\d{3,4}$/.test(String(port))||Number(port)<1024||Number(port)>65535)
    throw new Error('Expected a local status port');
  let pending;
  const read=()=>new Promise(resolve=>{
    let finished=false,req;
    const done=value=>{
      if(finished)return;
      finished=true;
      clearTimeout(timer);
      req?.destroy();
      resolve(value);
    };
    const timer=setTimeout(()=>done('unknown'),deadline);
    try{
      req=get({host:'127.0.0.1',port:Number(port),path:'/healthz',agent:false,maxHeaderSize:8192,
        headers:{Accept:'application/json',Connection:'close'}},res=>{
        res.on('error',()=>done('unknown'));
        if(res.statusCode!==200||!/^application\/json(?:;|$)/i.test(res.headers['content-type']||'')||
           res.headers['content-encoding']||Number(res.headers['content-length'])>2048)return done('unknown');
        const bytes=[];
        let length=0;
        res.on('data',chunk=>{
          length+=chunk.length;
          if(length>2048)return done('unknown');
          bytes.push(chunk);
        });
        res.on('end',()=>{
          try{
            const result=JSON.parse(Buffer.concat(bytes).toString('utf8'));
            if(!res.complete||result?.ok!==true||!Number.isSafeInteger(result.timestamp)||
              Math.abs(clock()-result.timestamp)>15_000||typeof result.onebotConnected!=='boolean')
              return done('unknown');
            done(result.onebotConnected?'connected':'disconnected');
          }catch{done('unknown');}
        });
      });
      req.on('error',()=>done('unknown'));
    }catch{done('unknown');}
  });
  return ()=>pending??=(read().finally(()=>{pending=undefined;}));
}
