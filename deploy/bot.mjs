// Private service entry point. Import, offline checks and readiness probes never
// subscribe to events, synthesize voice or send a message.
import {existsSync,lstatSync,readFileSync,realpathSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {connect} from 'node:net';
import {DatabaseSync} from 'node:sqlite';
import {randomBytes} from 'node:crypto';
import {check,id,parse} from '../src/foundation.mjs';
import {open,property,verifyStorage,writableRuntime} from '../src/storage.mjs';
import {checkSearch} from '../src/search.mjs';
import {createRuntime} from '../src/runtime.mjs';
import {correspondence} from '../src/ports/correspondence.mjs';
import {frameSource} from '../src/ports/frame-source.mjs';
import {credential} from '../src/ports/transport.mjs';
import {oneBotIdentity} from '../src/ports/index.mjs';
import {ownerNames} from '../src/dialogue/address.mjs';
import {suspended} from '../src/limits.mjs';
import {createEnoshimaWeather} from '../src/life/index.mjs';
import {globalGate} from '../src/control/gates.mjs';
import {createDesk} from '../src/control/desk.mjs';
import {directoryReader} from '../src/control/directory.mjs';
import {listenControl} from './remote/desk-socket.mjs';

const model='gemini-4-hydrogen';
const positive=x=>Number.isSafeInteger(x)&&x>0;
const exact=(o,keys)=>o&&Object.keys(o).sort().join(' ')===keys;
function local(path,kind='file'){
  const info=lstatSync(path);
  check((kind==='directory'?info.isDirectory():kind==='socket'?info.isSocket():info.isFile())&&
    realpathSync(path)===path&&(process.platform==='win32'||(info.mode&0o077)===0)&&
    (kind!=='file'||info.nlink===1),'Invalid private service path');
  return info;
}
function read(path){
  check(local(path).size<=16384,'Invalid service file');
  return parse(readFileSync(path,'utf8'));
}
function endpoint(value,scheme){
  const prefix=scheme+'://127.0.0.1:';
  check(typeof value==='string'&&value.startsWith(prefix)&&/^[1-9]\d{0,4}$/.test(value.slice(prefix.length))&&
    Number(value.slice(prefix.length))<=65535,'Invalid loopback endpoint');
}
function settings(root){
  local(root,'directory');
  const cfg=read(join(root,'settings.json'));
  check(exact(cfg,'account agent eventSocket fish onebot ownerAliases prepared source')||
    exact(cfg,'account agent eventSocket fish onebot ownerAliases pictures prepared source')&&typeof cfg.pictures==='boolean',
    'Invalid private switches');
  check(
    cfg.account===id(cfg.account)&&cfg.account&&cfg.agent===model&&positive(cfg.prepared)&&
    typeof cfg.source==='string'&&/^[a-f0-9]{64}$/.test(cfg.source)&&Array.isArray(cfg.ownerAliases)&&
    exact(cfg.onebot,'baseUrl token')&&exact(cfg.eventSocket,'token url'),'Invalid service configuration');
  ownerNames(cfg.ownerAliases);
  endpoint(cfg.onebot.baseUrl,'http');
  endpoint(cfg.eventSocket.url,'ws');
  credential(cfg.onebot.token,'onebot');
  credential(cfg.eventSocket.token,'onebot');
  if(cfg.fish!==null){
    check(exact(cfg.fish,'key model referenceId')&&['s3-pro-free','s3-pro'].includes(cfg.fish.model)&&
      typeof cfg.fish.referenceId==='string'&&/^[a-zA-Z0-9_-]{1,128}$/.test(cfg.fish.referenceId),'Invalid speech configuration');
    credential(cfg.fish.key,'fish');
  }
  return cfg;
}
function validateWorkspace(root,cfg,db,now){
  const origin=read(join(root,'work','origin.json'));
  check(origin?.source===cfg.source&&origin.prepared===cfg.prepared&&origin.prepared<=now&&
    origin.at===property(db,'at')&&positive(origin.at)&&origin.at<=origin.prepared+5000,'Wrong migration origin');
  const note=key=>parse(db.prepare('SELECT value FROM service_notes WHERE key=?').get('runtime:'+key)?.value);
  const policy=property(db,'policy'),gates=property(db,'integration');
  check(note('workspace')?.created===cfg.prepared&&note('account')?.created===cfg.prepared&&
    policy?.owner&&policy.owner!==cfg.account&&property(db,'persona')?.role&&
    !gates?.timeControl&&!gates?.costGuard&&(!policy.speech||cfg.fish),'Workspace not ready');
  writableRuntime(db,cfg.account);
  verifyStorage(db);
  checkSearch(db);
  check(!db.prepare("SELECT 1 FROM archive WHERE family='outbox' AND coalesce(json_extract(payload,'$.state'),'') NOT IN ('sent','failed') LIMIT 1").get(),'Review migration receipts first');
}

// The operator publishes an explicit permit outside the writable store, bound
// to this one migration. A removed or replaced permit revokes this process.
function permission(root,cfg,now){
  const path=join(root,'enabled.json');
  const initial=lstatSync(path,{bigint:true});
  const record=read(path);
  check(exact(record,'enabled prepared since source')&&record.enabled===true&&
    record.prepared===cfg.prepared&&record.source===cfg.source&&positive(record.since)&&
    record.since>=cfg.prepared&&record.since<=now,'No active permit');
  return ()=>{
    try{
      const s=lstatSync(path,{bigint:true});
      return s.ino===initial.ino&&s.dev===initial.dev&&s.ctimeNs===initial.ctimeNs&&s.mtimeNs===initial.mtimeNs&&
        s.size===initial.size&&!existsSync(join(root,'pause'));
    }catch{return false;}
  };
}
function exclusive(work){
  const path=join(work,'engine.lock');
  if(!existsSync(path))writeFileSync(path,'',{mode:0o600,flag:'wx'});
  local(path);
  const lease=new DatabaseSync(path,{allowExtension:false});
  try{lease.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE');}
  catch{lease.close();throw new Error('Another receiver owns this workspace');}
  return ()=>lease.close();
}
function publish(work,value){
  const path=join(work,'.status-'+randomBytes(10).toString('hex'));
  try{
    writeFileSync(path,JSON.stringify(value)+'\n',{mode:0o600,flag:'wx'});
    renameSync(path,join(work,'status.json'));
  }finally{if(existsSync(path))unlinkSync(path);}
}
function channel(root){
  const socket=join(root,'agent.sock');
  return correspondence({model,cwd:'/tmp/work',open:()=>{
    local(socket,'socket');
    return connect({path:socket});
  }});
}
function aggregate(db,rt,now,mode){
  const row=db.prepare("SELECT count(*) AS received,count(*) FILTER(WHERE state='sent') AS sent,"+
    "count(*) FILTER(WHERE state='held') AS held,count(*) FILTER(WHERE state='sent' AND chosen='audio') AS voices FROM ledger").get();
  const stream=rt.connection().state;
  const held=!!suspended(db,'onebot',now)||!!suspended(db,'gemini',now);
  return {at:now,state:mode??(globalGate(db).paused?'paused':held?'limited':stream==='ready'?'active':stream==='degraded'?'degraded':
    stream==='blocked'?'blocked':'checking'),...row};
}

export async function service(operation,folder,{fetchImpl=globalThis.fetch,clock=Date.now,signal,control}={}){
  check(['--check','--probe','--agent','--serve'].includes(operation),'Invalid service operation');
  const root=resolve(folder),work=join(root,'work'),file=join(work,'data.sqlite');
  const cfg=settings(root);
  local(work,'directory');
  local(file);
  const live=operation==='--serve';
  const permit=live?permission(root,cfg,clock()):()=>false;
  if(live)check(signal&&!signal.aborted&&permit(),'Service paused');
  let db,rt,release,timer,heartbeat,busy,stopping,bridge,approved;
  try{
    if(live)release=exclusive(work);
    db=open(file,{readOnly:!live});
    validateWorkspace(root,cfg,db,clock());
    if(control){
      const evidence=read(join(root,'approved.json'));
      check(evidence?.source===cfg.source&&evidence.at===cfg.prepared&&Array.isArray(evidence.approved)&&
        evidence.approved.length===evidence.count&&evidence.count<=500&&
        evidence.approved.every(x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x)),'Invalid approval list');
      approved=new Set(evidence.approved);
      check(approved.size===evidence.count,'Duplicate approval');
    }
    if(operation==='--check')return {verified:true,speech:!!cfg.fish,connected:false};
    check(!suspended(db,'onebot',clock())&&(live||!suspended(db,'gemini',clock())),'Resolve service hold before startup');
    if(operation==='--probe'){
      const health=await oneBotIdentity(cfg.onebot,fetchImpl,cfg.account)(signal);
      return {matched:true,online:health.online,healthy:health.good===true};
    }
    const assistant=channel(root);
    if(operation==='--agent')return assistant.check();
    const quiet=()=>signal.aborted||!permit()||!!stopping;
    check(!quiet(),'Service paused');
    rt=createRuntime({db,selfId:cfg.account,ownerAliases:cfg.ownerAliases,eventSocket:cfg.eventSocket,
      services:{onebot:cfg.onebot,fish:cfg.fish??undefined},assistant,fetchImpl,clock,quiet,capacity:1,maxQueue:16,
      enableFaces:true,receivePictures:cfg.pictures,convertMedia:cfg.pictures?frameSource('/run/stardust-media/frames.sock'):undefined});
    let done;
    const stopped=new Promise(resolve=>{done=resolve;});
    const stop=()=>{
      if(!stopping){
        stopping=rt.close();
        done();
      }
    };
    signal.addEventListener('abort',stop,{once:true});
    const write=mode=>publish(work,aggregate(db,rt,clock(),mode));
    const weather=createEnoshimaWeather({fetchImpl,now:clock});
    const advance=()=>{
      if(busy||quiet())return;
      busy=weather().then(sample=>quiet()?null:rt.tick({weather:sample})).catch(stop).finally(()=>{busy=null;});
    };
    try{
      write('checking');
      if(control){
        const dispatch=createDesk(db,{selfId:cfg.account,rt,clock,approved,permit:()=>!quiet(),
          directory:directoryReader({selfId:cfg.account,onebot:cfg.onebot,fetchImpl}),
          hasSpeech:!!cfg.fish,canSend:control.send===true});
        bridge=await listenControl(control.path,control.gid,dispatch);
        bridge.on('error',stop);
      }
      heartbeat=setInterval(()=>{
        try{if(quiet())stop();else write();}
        catch{stop();}
      },2000);
      if(!quiet())await rt.connect();
      if(!quiet()){
        write();advance();
        timer=setInterval(advance,60000);
        await stopped;
      }
    }finally{
      clearInterval(timer);clearInterval(heartbeat);
      signal.removeEventListener('abort',stop);
      stop();
      await Promise.all([stopping,busy,bridge&&new Promise(resolve=>bridge.close(resolve))]);
      write(!permit()||signal.aborted?'paused':'blocked');
    }
    check(signal.aborted||!permit(),'Service stopped unexpectedly');
    return {stopped:true};
  }finally{
    try{db?.close();}finally{release?.();}
  }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  process.umask(0o077);
  const controller=new AbortController();
  for(const name of ['SIGINT','SIGTERM'])process.once(name,()=>controller.abort());
  try{
    check(process.argv.length===4,'Invalid command');
    const path=process.env.STARDUST_CONTROL_SOCKET;
    const control=path?{path,gid:Number(process.env.STARDUST_CONTROL_GID),send:process.env.STARDUST_MANUAL_TEXT==='yes'}:undefined;
    const result=await service(process.argv[2],process.argv[3],{signal:controller.signal,control});
    process.stdout.write(JSON.stringify(result)+'\n');
  }catch{
    process.stderr.write('Service unavailable. Check the private workspace, permit and provider status.\n');
    process.exitCode=1;
  }
}
