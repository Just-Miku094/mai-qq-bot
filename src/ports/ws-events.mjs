// A forward, event-only OneBot v11 receiver. Node core HTTP upgrade keeps the
// token in the header and lets us limit every frame before allocating its body.
import { request } from 'node:http';
import { createHash,randomBytes } from 'node:crypto';
import { check,id } from '../foundation.mjs';
import { admitEvent } from '../ingress.mjs';
import { credential,retryDeadline } from './transport.mjs';
import { eventFrames,controlFrame } from './ws-frames.mjs';

const guid='258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const cancelled=AbortSignal.abort();
const sameTime=(t,now)=>Number.isSafeInteger(t)&&Number.isSafeInteger(t*1000)&&
  t>0&&t*1000>=now-120_000&&t*1000<=now+5000;

function destination(config){
  const m=typeof config?.url==='string' &&
    /^ws:\/\/(127\.0\.0\.1|\[::1\]):([1-9]\d{0,4})(\/(?:event\/?)?)?$/.exec(config.url);
  check(m&&Number(m[2])<=65535,'Only a local OneBot event socket is supported');
  return {host:m[1][0]==='['?'::1':m[1],port:Number(m[2]),path:m[3]||'/'};
}

function handshake(response,key){
  const h=response.headers;
  const required=createHash('sha1').update(key+guid).digest('base64');
  return response.statusCode===101&&h.upgrade?.toLowerCase()==='websocket'&&
    h.connection?.toLowerCase().split(',').some(s=>s.trim()==='upgrade')&&
    h['sec-websocket-accept']===required&&!('sec-websocket-extensions' in h)&&
    !('sec-websocket-protocol' in h)&&!('transfer-encoding' in h)&&!('content-length' in h);
}

// Each connection owns its signal. Work derived from a lost or unhealthy stream
// must stay cancelled even after a subsequent connection becomes healthy.
export function forwardEvents({config,verifyIdentity,engine,selfId,clock=Date.now,onFriend,history,
  onBlocked=()=>{},monotonic=()=>performance.now()}) {
  const endpoint=destination(config);
  const token=credential(config.token,'onebot');
  const me=id(selfId);
  check(me&&typeof verifyIdentity==='function'&&typeof engine?.accept==='function','Invalid event stream');
  let state='idle',reason=null,attempts=0,generation=0,heartbeat=null;
  let timer,live,controller,initial,verification,closed=false;
  let cancelRecovery=null;
  const ready=()=>state==='ready'&&!!controller&&!controller.signal.aborted;
  // Session-only observations. Never treat an earlier heartbeat as permission
  // to send, and never retain transport payloads or an account identifier.
  const changes=[];
  let code='idle',since=0,lastGood=0;
  const status=()=>({state,reason,attempts,heartbeat,link:{code,since,lastGood,changes:changes.map(x=>({...x}))}});
  function transition(next,why=null,observed=next){
    if(next!=='ready'){
      controller?.abort();
      controller=null;
    }else if(!controller)controller=new AbortController();
    state=next;reason=why;
    const at=clock();
    if(observed!==code){
      code=observed;since=at;
      changes.unshift({code,at});
      if(changes.length>6)changes.pop();
    }
    if(next==='ready')lastGood=at;
  }
  function settle(error){
    if(!initial)return;
    if(error)initial.reject(new Error('OneBot event stream '+error));
    else initial.resolve();
    initial=null;
  }
  function stopAttempt(){
    generation++;
    clearTimeout(timer);
    cancelRecovery?.();
    cancelRecovery=null;
    verification?.abort();
    verification=null;
    live?.destroy();
    live=null;
  }
  function lost(why,retry=false,retryAt=0){
    stopAttempt();
    if(closed)return;
    if(!retry||attempts>=5){
      if(['denied','verification','limited'].includes(why)){
        try{onBlocked({code:why,retryAt});}catch{why='storage';}
      }
      transition('blocked',why);
      settle(why);
      return;
    }
    transition('retry',why);
    const delay=Math.min(30_000,1000*2**attempts);
    attempts++;
    timer=setTimeout(connect,delay);
  }

  function stream(socket,head,epoch,initialHealth){
    const current=()=>!closed&&epoch===generation;
    let accepted=false,ping=null,confirmedAt=0,partialAt=null,lastBeat=null,period=0,lastTime=0;
    const start=monotonic();
    let lastRead=start;
    let healthGap=false,wasReady=false,initialIdle=initialHealth.online&&initialHealth.good===false,probe=null,nextProbe=0;
    cancelRecovery=()=>{
      healthGap=false;
      probe?.request.abort();
      probe=null;
    };
    // Only a fresh, addressed, already admitted message may request a check.
    // The message itself is never proof that the login and send path recovered.
    function checkRecovery(at){
      const now=clock();
      if(!current()||!healthGap||state!=='degraded'||at<=lastTime*1000||at>now||now-at>3000)return null;
      if(probe)return probe.result;
      if(monotonic()<nextProbe)return null;
      nextProbe=monotonic()+10_000;
      const request=new AbortController();
      const task={request};
      probe=task;
      const limit=setTimeout(()=>request.abort(),2000);
      const stopped=new Promise(resolve=>request.signal.addEventListener('abort',()=>resolve(null),{once:true}));
      const run=async()=>{
        try{
          const health=await verifyIdentity(request.signal);
          if(!current()||request.signal.aborted||probe!==task||!healthGap||state!=='degraded'||
            health?.online!==true||health.good!==true||engine.status?.().closing)return null;
          const checked=clock();
          if(checked<now||checked-at>5000||checked-now>2000)return null;
          try{history?.observe(false,true);}catch{lost('storage');return null;}
          healthGap=false;
          transition('ready');
          return controller.signal;
        }catch(error){
          if(!current()||request.signal.aborted)return null;
          const code=error?.code;
          if(['denied','verification','identity','limited','invalid','suspended'].includes(code))
            lost(code,false,error.retryAt);
          return null;
        }
      };
      task.result=Promise.race([stopped,run()]).finally(()=>{
        clearTimeout(limit);
        if(probe===task)probe=null;
      });
      return task.result;
    }
    function sendControl(opcode,data){
      if(socket.destroyed||socket.writableLength>4096){lost('congestion');return false;}
      socket.write(controlFrame(opcode,data));
      return true;
    }
    function watchdog(){
      if(!current())return;
      const now=monotonic();
      if(!accepted && now-start>=12_000)return lost('unconfirmed',true);
      if(partialAt!==null && now-partialAt>=12_000)return lost('incomplete',true);
      if(ping && now-ping.sent>=10_000)return lost('unresponsive',true);
      if(lastBeat!==null && now-lastBeat>Math.max(45_000,period*3))return lost('heartbeat',true);
      if(accepted && now-confirmedAt>=60_000)attempts=0;
      if(!ping && now-lastRead>=30_000){
        ping={sent:now,nonce:randomBytes(8)};
        if(!sendControl(9,ping.nonce))return;
      }
      timer=setTimeout(watchdog,1000);
    }
    function receive(data){
      if(!current())return false;
      if(engine.status?.().closing){lost('closed');return false;}
      // API responses are never events. The root endpoint can carry both.
      if(!Object.hasOwn(data,'post_type'))return;
      if(id(data.self_id)!==me){lost('identity');return false;}
      if(data.post_type==='meta_event'){
        if(!sameTime(data.time,clock())||data.time<lastTime)return;
        if(data.meta_event_type==='lifecycle'){
          if(data.sub_type==='disable'){lost('disabled');return false;}
          if(data.sub_type!=='connect'||accepted)return;
          if(initialHealth.online && initialHealth.good!==false)transition('ready');
          else {
            healthGap=initialIdle;
            transition('degraded','status',initialHealth.online?'unstable':'offline');
          }
        }else if(data.meta_event_type==='heartbeat'){
          if(!Number.isSafeInteger(data.interval)||data.interval<100||data.interval>600_000||
            typeof data.status?.online!=='boolean'||(data.status.good!==undefined&&typeof data.status.good!=='boolean')){
            lost('protocol');return false;
          }
          // Same-second failure wins. A replay cannot restore permission or extend the watchdog.
          if(lastBeat!==null&&data.time===lastTime){
            if(!data.status.online||data.status.good===false){
              cancelRecovery();
              if(!data.status.online)wasReady=initialIdle=false;
              transition('degraded','heartbeat',!data.status.online||code==='offline'?'offline':'unstable');
              try{history?.observe(false,false);}catch{lost('storage');return false;}
            }
            return;
          }
          heartbeat=clock();lastBeat=monotonic();period=data.interval;
          cancelRecovery();
          if(!data.status.online)wasReady=initialIdle=false;
          // Some bridges start with online=true, good=false after a quiet
          // interval. Only a new identity + healthy status may lift this gate.
          healthGap=(wasReady||initialIdle)&&data.status.online&&data.status.good===false;
          if(!data.status.online || data.status.good===false)transition('degraded','heartbeat',data.status.online?'unstable':'offline');
          else transition('ready');
        }else return;
        if(ready())wasReady=true;
        lastTime=data.time;
        try{history?.observe(!accepted,ready());}catch{lost('storage');return false;}
        if(!accepted){accepted=true;confirmedAt=monotonic();}
        settle();
        return;
      }
      if(!accepted){lost('unconfirmed');return false;}
      const failed=()=>{if(current())lost('storage');};
      if(data.post_type==='message'&&(data.recalled||data.hidden||data.deleted||
         (data.sender?.user_id!==undefined&&id(data.user_id)!==id(data.sender.user_id))))return;
      // Delayed pre-connection events are never treated as new commands. A genuine
      // recall may still need to remove an existing row within its freshness limit.
      if(history?.late(data.time)&&!(data.post_type==='notice'&&
        ['group_recall','friend_recall'].includes(data.notice_type)))return;
      // While degraded, history and recalls continue. A prior healthy session
      // signal can never be reused, including after an explicit health check.
      if(!ready() && data.post_type==='request')return;
      try{
        const result=admitEvent(data,{engine,selfId:me,clock,onFriend,onFailure:failed},
          {connection:controller?.signal??cancelled,checkRecovery:healthGap?checkRecovery:undefined,identity:true});
        if(result===204&&ready()&&sameTime(data.time,clock()))history?.observe();
        void Promise.resolve(result).then(code=>{if(code!==204)failed();},failed);
      }catch{failed();return false;}
    }
    const frames=eventFrames({onText:receive,onControl(opcode,data){
      if(!current())return;
      if(opcode===8){
        const code=data.length?data.readUInt16BE(0):1005;
        sendControl(8,data.subarray(0,2));
        if(current())lost('remote-close',[1000,1001,1005,1011,1012,1013,1014].includes(code));
      }else if(opcode===9)sendControl(10,data);
      else if(ping&&data.equals(ping.nonce))ping=null;
    }});
    const dropped=()=>{if(current())lost('disconnected',true);};
    const read=bytes=>{
      if(!current())return;
      lastRead=monotonic();
      try{
        frames.push(bytes);
        partialAt=frames.partial()?(partialAt??lastRead):null;
      }catch{if(current())lost('protocol');}
    };
    socket.on('error',dropped);
    socket.on('end',dropped);
    socket.on('close',dropped);
    socket.on('data',read);
    if(head.length)read(head);
    if(current())watchdog();
  }

  async function connect(){
    if(closed)return;
    const epoch=++generation;
    const current=()=>!closed&&epoch===generation;
    transition('checking');
    heartbeat=null;
    let initialHealth;
    try{
      verification=new AbortController();
      initialHealth=await verifyIdentity(verification.signal);
      if(!current())return;
      verification=null;
      if(typeof initialHealth?.online!=='boolean'||(initialHealth.good!=null&&typeof initialHealth.good!=='boolean')){
        lost('identity');return;
      }
    }
    catch(error){
      if(!current())return;
      const code=error?.code;
      if(['denied','verification','identity','limited','invalid','suspended'].includes(code))lost(code,false,error.retryAt);
      else lost('check-failed',true);
      return;
    }
    transition('connecting');
    const key=randomBytes(16).toString('base64');
    let req;
    try{
      req=request({...endpoint,agent:false,maxHeaderSize:8192,method:'GET',headers:{
        Connection:'Upgrade',Upgrade:'websocket','Sec-WebSocket-Version':'13','Sec-WebSocket-Key':key,
        Authorization:'Bearer '+token
      }});
      live=req;
      timer=setTimeout(()=>{if(current())lost('timeout',true);},8000);
      req.on('error',()=>{if(current()&&live===req)lost('unreachable',true);});
      req.once('response',res=>{
        res.destroy();
        if(!current())return;
        if([401,403].includes(res.statusCode))lost('denied');
        else if(res.statusCode===429)lost('limited',false,retryDeadline(res.headers['retry-after'],clock()));
        else lost('handshake',res.statusCode>=500);
      });
      req.once('upgrade',(response,socket,head)=>{
        if(!current()){socket.destroy();return;}
        clearTimeout(timer);
        live=socket;
        if(!handshake(response,key)){lost('handshake');return;}
        const advertised=response.headers['x-self-id'];
        if(advertised!==undefined&&id(advertised)!==me){lost('identity');return;}
        transition('confirming');
        stream(socket,head,epoch,initialHealth);
      });
      req.end();
    }catch{if(current())lost('configuration');}
  }
  function start(){
    check(!closed&&state==='idle','Event stream already started or closed');
    return new Promise((resolve,reject)=>{
      initial={resolve,reject};
      void connect();
    });
  }
  function close(){
    if(closed)return;
    closed=true;
    transition('closed');
    stopAttempt();
    settle('closed');
  }
  return Object.freeze({start,close,ready,status,signal:()=>controller?.signal});
}
