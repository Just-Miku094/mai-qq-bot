import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { desktopView } from '../preview/http.mjs';
import { ticket } from '../preview/ticket.mjs';
import { decodeReport } from '../preview/shape.mjs';

// Local static assets, one fixed upstream read function and no persistent
// copies of the credential or report. Only the caller owns the SSH process.
export async function startDesktop({report,read,closed},{port=13202}={}){
  if(!Number.isInteger(port)||port<0||port>65535||(port>0&&port<1024)||typeof read!=='function')
    throw new Error('Invalid desktop options');
  const key=randomBytes(32).toString('hex');
  const initial=decodeReport(Buffer.from(JSON.stringify(report)));
  // Reuse the just-validated initial response once. A delayed browser, reload
  // or any later refresh goes through the authenticated connection again.
  const until=performance.now()+10000;
  let first=true;
  const server=desktopView({key,report:initial,read:()=>{
    const fresh=first&&performance.now()<until;
    first=false;
    return fresh?initial:read();
  }});
  const bind=async n=>{
    server.listen({port:n,host:'127.0.0.1',exclusive:true});
    await once(server,'listening');
  };
  try{await bind(port);}
  catch(error){
    if(!port||!['EADDRINUSE','EACCES'].includes(error.code))throw error;
    await bind(0);
  }
  const address=server.address();
  const origin='http://127.0.0.1:'+address.port;
  const token=ticket(key);
  let stopping;
  const stop=()=>stopping??=new Promise(resolve=>{
    server.close(()=>resolve());
    server.closeAllConnections();
  });
  closed?.then(stop,stop);
  const check=async()=>{
    const response=await fetch(origin+'/api/overview',{headers:{'x-stardust-preview':token},
      cache:'no-store',redirect:'error',signal:AbortSignal.timeout(10000)});
    if(!response.ok)throw new Error('Desktop check failed');
    const current=decodeReport(new Uint8Array(await response.arrayBuffer()));
    if(current.demo||current.at<initial.at)throw new Error('Unexpected local snapshot');
    return current;
  };
  return {origin,openURL:()=>origin+'/#key='+token,check,stop,fallback:port!==0&&port!==address.port};
}
