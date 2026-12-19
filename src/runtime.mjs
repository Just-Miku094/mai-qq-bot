// Explicit composition root. Importing it never opens sockets, sends messages or reads credentials.
import { check, id, atomic, parse } from './foundation.mjs';
import { property,verifyStorage,writableRuntime } from './storage.mjs';
import { createPorts,oneBotIdentity,systemFaces } from './ports/index.mjs';
import { forwardEvents } from './ports/ws-events.mjs';
import { currentImage } from './ports/current-image.mjs';
import { historyMonitor } from './history.mjs';
import { gateway } from './ingress.mjs';
import { createEngine,recover } from './engine.mjs';
import { ownerNames } from './dialogue/address.mjs';
import { reminderText } from './dialogue/guard.mjs';
import { imageFor,stickerFor,pruneImages } from './library.mjs';
import { stopService,suspended } from './limits.mjs';
import { usageOverview,measurePorts,meter } from './usage.mjs';
import { advanceHome,planReminder,cancelReminder,takeDue,finishReminder } from './routine/index.mjs';
import {outreachStatus} from './routine/outreach.mjs';
import {installSocial,acceptFriend,recoverSocial,reviewSocial,ownerDesk,relationshipOverview} from './social/index.mjs';

export function bindAccount(db,{selfId,now=Date.now()}) {
  const account=id(selfId);
  check(account && Number.isSafeInteger(now) && now>0,'Invalid runtime binding');
  writableRuntime(db);
  check(account!==property(db,'policy')?.owner,'Owner and bot identities must differ');
  check(property(db,'policy')?.owner && property(db,'persona')?.role,'Owner and persona required');
  if(property(db,'at')!=null){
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
export function createRuntime({db,selfId,secret,eventSocket,services,assistant,fetchImpl,readMedia,mediaBridge,clock=Date.now,quiet=()=>false,
  random,capacity=1,maxQueue,ownerAliases,enableReminders=false,enableSocial=false,receivePictures=false,convertMedia,
  enableFaces=false}={}){
  check(!inUse.has(db),'This connection already has an engine');
  const bound=parse(db.prepare("SELECT value FROM service_notes WHERE key='runtime:account'").get()?.value);
  check(bound?.account===id(selfId)&&id(selfId),'Separate account binding required');
  writableRuntime(db,id(selfId));
  check(typeof enableSocial==='boolean'&&typeof enableReminders==='boolean','Explicit feature switches required');
  const socketMode=eventSocket!==undefined;
  check(typeof receivePictures==='boolean'&&(!receivePictures||socketMode),'Current pictures require the local protocol');
  check(typeof enableFaces==='boolean'&&(!enableFaces||socketMode),'Invalid face catalog setting');
  check(convertMedia===undefined||receivePictures&&typeof convertMedia==='function','Invalid visual converter');
  if(socketMode)check(secret===undefined && !mediaBridge && !readMedia && eventSocket?.token,
    'Choose one inbound transport. Signed media requires HTTP.');
  check(readMedia===undefined||typeof readMedia==='function','Invalid media reader');
  if(mediaBridge!==undefined){
    check(!readMedia&&['readMedia','recall','prune'].every(k=>typeof mediaBridge?.[k]==='function'),'Select one local media source');
    readMedia=(ref,options)=>options?.eventDigest?mediaBridge.readMedia(ref,options):null;
  }
  const delegated=assistant!==undefined;
  if(delegated)check(socketMode&&capacity===1&&services?.gemini===undefined&&
    assistant?.model==='gemini-4-hydrogen'&&typeof assistant.draft==='function','Choose one private correspondence agent');
  check(typeof fetchImpl==='function' && (delegated||services?.gemini?.model && services?.gemini?.key) &&
    services?.onebot?.baseUrl && services.onebot.token &&
    (socketMode || (typeof secret==='string' && secret.length>=16)),'Explicit services required');
  check(typeof quiet==='function','Invalid quiet period');
  let stream=null;
  const connected=()=>!socketMode||!!stream?.ready();
  const onebot={baseUrl:services.onebot.baseUrl,token:services.onebot.token};
  const plain=createPorts({...services,onebot},{
    allowSend:()=>connected()&&!quiet({kind:'delivery',at:clock()}),
    now:clock,fetchImpl,resolveImage:ref=>imageFor(db,ref,clock()),resolveSticker:token=>stickerFor(db,token,clock()),
    reportUsage:sample=>{try{meter(db,'gemini',clock(),'usage',sample);}catch{}}
  });
  const fish=services.fish;
  const ports=measurePorts(db,{...plain,
    ...(receivePictures?{images:currentImage({onebot,selfId,fetchImpl,clock,convert:convertMedia})}:{}),
    ...(delegated?{generate:undefined,draft:(task,signal)=>assistant.draft(task,signal)}:{}),
    speak:fish?.key&&fish.model&&fish.referenceId?plain.speak:undefined},clock);
  const aliases=ownerNames(ownerAliases);
  const owner=property(db,'policy')?.owner;
  let faces=null,loading=null;
  const faceName=sid=>faces?.get(sid)??'';
  function loadFaces(){
    if(!enableFaces||faces||loading||!stream?.ready()||engine.status().closing||suspended(db,'onebot',clock()))return;
    const signal=stream.signal();
    faces=new Map();
    loading=systemFaces(onebot,fetchImpl,signal).then(result=>{
      if(!signal.aborted)faces=result;
    }).catch(error=>{
      if(!signal.aborted&&['denied','verification','limited'].includes(error?.code))stopService(db,'onebot',error,clock());
    }).finally(()=>{loading=null;});
  }
  const engine=createEngine({db,ports,selfId,clock,quiet:e=>!connected()||quiet(e),readMedia,random,capacity,maxQueue,
    recoverPictures:receivePictures,ownerAliases:aliases,faceName:enableFaces?faceName:undefined});
  const admission={engine,selfId,clock,onFriend:enableSocial?request=>acceptFriend(db,request):undefined};
  const history=socketMode?historyMonitor(db,{selfId,clock}):null;
  if(socketMode){
    const verify=oneBotIdentity(onebot,fetchImpl,selfId);
    stream=forwardEvents({...admission,config:eventSocket,history,
      onBlocked:error=>stopService(db,'onebot',error,clock()),
      verifyIdentity:signal=>{
        const hold=suspended(db,'onebot',clock());
        if(hold&&['verification','denied','limited'].includes(hold.code))
          throw Object.assign(new Error('OneBot access paused'),{code:'suspended'});
        return verify(signal);
      }});
  }
  if(enableSocial){
    installSocial(db);
    recoverSocial(db,{now:clock()});
  }
  const inbound=socketMode?null:gateway({...admission,secret,
    onRecall:mediaBridge?ref=>mediaBridge.recall(ref):undefined});
  const startup=recover(db,clock());
  inUse.add(db);
  let dispatching=false,stopping=null,manual=false;
  const whileOpen=fn=>(actor,request={})=>{
    check(!engine.status().closing,'Runtime closing');
    return fn(db,{...request,actor,now:clock()});
  };
  // This local interface has no HTTP route. The embedding admin process supplies
  // an authenticated actor, never a role or account read from the submitted form.
  const social=enableSocial?Object.freeze({
    overview:whileOpen(ownerDesk),review:whileOpen(reviewSocial),relationships:whileOpen(relationshipOverview)
  }):null;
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
      loadFaces();
      const expired=pruneImages(db,now);
      const result={changes:home.events.length,expired,reminder:'idle'};
      if(mediaBridge)result.removed=await mediaBridge.prune();
      const blocked=()=>!connected()||engine.status().closing||suspended(db,'onebot',clock())||
        suspended(db,'gemini',clock())||engine.status().active||engine.status().waiting;
      if(!enableReminders||blocked()||quiet({kind:'reminder',at:now})||property(db,'policy')?.owner!==owner)return result;
      const [due]=takeDue(db,{now,quiet:quietWindow,limit:1});
      if(!due)return result;
      if(blocked()||property(db,'policy')?.owner!==owner)return {...result,reminder:'held'};
      const text=reminderText(db,due,aliases);
      if(!text)return {...result,reminder:'held'};
      try{
        const receipt=await ports.send({room:due.room,text:'提醒一下，'+text,...(stream?{connection:stream.signal()}:{})});
        if(!receipt?.id)return {...result,reminder:'held'};
      }catch(error){
        if(error?.code==='offline')return {...result,reminder:'held'};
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
    stream?.close();
    stopping=(async()=>{
      if(inbound?.listening)await new Promise(resolve=>inbound.close(resolve));
      if(loading)await loading;
      while(engine.status().active||engine.status().waiting||dispatching||manual)await new Promise(resolve=>setTimeout(resolve,15));
      inUse.delete(db);
    })();
    return stopping;
  }
  return Object.freeze({
    async sendConfirmed({room,text,authorize}){
      const ok=()=>stream?.ready()&&!engine.status().closing&&!dispatching&&!quiet({kind:'delivery',room})&&
        !suspended(db,'onebot',clock())&&authorize();
      if(typeof authorize!=='function'||manual||!ok())return null;
      const connection=stream.signal();
      manual=true;
      try{
        // A failed identity check cannot have delivered a message. Keep
        // uncertain receipts reserved for an actual delivery attempt.
        let status;
        try{status=await oneBotIdentity(onebot,fetchImpl,selfId)(connection);}
        catch(e){
          if(['verification','denied','limited'].includes(e?.code))throw e;
          return null;
        }
        if(status?.online!==true||status.good!==true||connection?.aborted||!ok())return null;
        return await ports.send({room,text,connection});
      }finally{manual=false;}
    },
    startup,reminder,tick,close,social,cancel:ref=>cancelReminder(db,ref),status:engine.status,faceName,
    usage:room=>usageOverview(db,{room,now:clock()}),
    outreach:(room,optedIn=false)=>outreachStatus(db,{room,now:clock(),optedIn,
      quiet:!connected()||engine.status().closing||engine.status().active>0||quiet({room,kind:'outreach',at:clock()})}),
    connection:()=>stream?.status()??{state:inbound.listening?'listening':engine.status().closing?'closed':'idle'},
    connectionSignal:()=>stream?.signal(),
    history:history?Object.freeze({
      status:history.status,
      review:(input,approval)=>{
        const q=engine.status();
        check(!q.closing&&!q.active&&!q.waiting&&!dispatching&&stream.ready(),'History review requires a healthy idle stream');
        return history.review(input,approval);
      }
    }):null,
    connect:async()=>{
      check(stream&&!engine.status().closing,'Forward event stream is not configured');
      await stream.start();
      loadFaces();
    },
    listen:port=>new Promise((resolve,reject)=>{
      check(inbound&&Number.isInteger(port)&&port>=0&&port<=65535&&!inbound.listening&&!engine.status().closing,'Invalid listener');
      const fail=err=>reject(err);
      inbound.once('error',fail);
      inbound.listen(port,'127.0.0.1',()=>{inbound.off('error',fail);resolve(inbound.address().port);});
    })
  });
}
