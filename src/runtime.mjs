// Explicit composition root. Importing it never opens sockets, sends messages or reads credentials.
import { check, id, atomic, parse } from './foundation.mjs';
import { property,verifyStorage } from './storage.mjs';
import { createPorts } from './ports/index.mjs';
import { gateway } from './ingress.mjs';
import { createEngine,recover } from './engine.mjs';
import { imageFor,stickerFor,pruneImages } from './library.mjs';
import { stopService,suspended } from './limits.mjs';
import { usageOverview,measurePorts,meter } from './usage.mjs';
import { advanceHome,planReminder,cancelReminder,takeDue,finishReminder } from './routine/index.mjs';
import {outreachStatus} from './routine/outreach.mjs';

export function bindAccount(db,{selfId,now=Date.now()}) {
  const account=id(selfId);
  check(account && Number.isSafeInteger(now) && now>0,'Invalid runtime binding');
  check(account!==property(db,'policy')?.owner,'Owner and bot identities must differ');
  check(property(db,'policy')?.owner && property(db,'persona')?.role,'Owner and persona required');
  if(property(db,'at')!=null){
    const work=parse(db.prepare("SELECT value FROM service_notes WHERE key='runtime:workspace'").get()?.value);
    check(work?.offline===false,'A snapshot or rehearsal cannot bind an account');
    const gates=property(db,'integration');
    check(!gates?.timeControl&&!gates?.costGuard,'Configure equivalent quiet and spending limits before binding');
  }
  const other=db.prepare("SELECT 1 FROM entries WHERE mine=1 AND sender NOT IN ('self','',?) LIMIT 1").get(account);
  check(!other,'Historical identity mismatch');
  verifyStorage(db);
  return atomic(db,()=>{
    const info=parse(db.prepare("SELECT value FROM service_notes WHERE key='runtime:account'").get()?.value);
    if(info){check(account===info.account,'Identity mismatch');return false;}
    db.prepare("INSERT INTO service_notes VALUES('runtime:account',?)").run(JSON.stringify({account,created:now}));
    return true;
  });
}

const inUse=new WeakSet();
export function createRuntime({db,selfId,secret,services,fetchImpl,readMedia,clock=Date.now,quiet=()=>false,
  random,capacity=1,maxQueue,enableReminders=false}={}){
  check(!inUse.has(db),'This connection already has an engine');
  const bound=parse(db.prepare("SELECT value FROM service_notes WHERE key='runtime:account'").get()?.value);
  check(bound?.account===id(selfId)&&id(selfId),'Separate account binding required');
  if(property(db,'at')!=null)check(parse(db.prepare("SELECT value FROM service_notes WHERE key='runtime:workspace'").get()?.value)?.offline===false,'Offline workspace');
  check(typeof fetchImpl==='function' && services?.gemini?.model && services?.gemini?.key &&
    services?.onebot?.baseUrl && services.onebot.token && typeof secret==='string' && secret.length>=16,'Explicit services required');
  check(typeof quiet==='function','Invalid quiet period');
  const plain=createPorts(services,{
    now:clock,fetchImpl,resolveImage:ref=>imageFor(db,ref,clock()),resolveSticker:token=>stickerFor(db,token,clock()),
    reportUsage:sample=>{try{meter(db,'gemini',clock(),'usage',sample);}catch{}}
  });
  const fish=services.fish;
  const ports=measurePorts(db,{...plain,speak:fish?.key&&fish.model&&fish.referenceId?plain.speak:undefined},clock);
  const engine=createEngine({db,ports,selfId,clock,quiet,readMedia,random,capacity,maxQueue});
  const inbound=gateway({engine,secret,selfId,clock});
  const startup=recover(db,clock());
  inUse.add(db);
  let dispatching=false,stopping=null;
  function reminder(request){
    check(enableReminders&&!engine.status().closing,'Reminders disabled');
    return planReminder(db,{...request,now:clock()});
  }
  async function tick({weather,quietWindow=false}={}){
    check(!engine.status().closing&&!dispatching,'Runtime is busy or shutting down');
    dispatching=true;
    try{
      const now=clock();
      const home=advanceHome(db,{now,weather});
      const expired=pruneImages(db,now);
      const result={changes:home.events.length,expired,reminder:'idle'};
      const blocked=()=>engine.status().closing||suspended(db,'onebot',clock())||suspended(db,'gemini',clock())||engine.status().active;
      if(!enableReminders||blocked()||quiet({kind:'reminder',at:now}))return result;
      const [due]=takeDue(db,{now,quiet:quietWindow,limit:1});
      if(!due)return result;
      if(blocked())return {...result,reminder:'held'};
      try{
        const receipt=await ports.send({room:due.room,text:'提醒一下，'+due.text});
        if(!receipt?.id)return {...result,reminder:'held'};
      }catch(error){
        stopService(db,'onebot',error,clock());
        if(['denied','verification','limited','invalid'].includes(error?.code)){
          finishReminder(db,{task:due.task,sent:false});
          return {...result,reminder:'failed'};
        }
        return {...result,reminder:'held'};
      }
      finishReminder(db,{task:due.task,sent:true});
      return {...result,reminder:'sent'};
    }finally{dispatching=false;}
  }
  function close(){
    if(stopping)return stopping;
    engine.close();
    stopping=(async()=>{
      if(inbound.listening)await new Promise(resolve=>inbound.close(resolve));
      while(engine.status().active||engine.status().waiting||dispatching)await new Promise(resolve=>setTimeout(resolve,15));
      inUse.delete(db);
    })();
    return stopping;
  }
  return Object.freeze({
    startup,reminder,tick,close,cancel:ref=>cancelReminder(db,ref),status:engine.status,
    usage:room=>usageOverview(db,{room,now:clock()}),
    outreach:(room,optedIn=false)=>outreachStatus(db,{room,now:clock(),optedIn,
      quiet:engine.status().closing||engine.status().active>0||quiet({room,kind:'outreach',at:clock()})}),
    listen:port=>new Promise((resolve,reject)=>{
      check(Number.isInteger(port)&&port>=0&&port<=65535&&!inbound.listening&&!engine.status().closing,'Invalid listener');
      const fail=err=>reject(err);
      inbound.once('error',fail);
      inbound.listen(port,'127.0.0.1',()=>{inbound.off('error',fail);resolve(inbound.address().port);});
    })
  });
}
