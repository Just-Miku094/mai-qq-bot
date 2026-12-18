import { createServer } from 'node:http';
import { check, id, digest } from './foundation.mjs';
import { normalizeEvent,normalizeFriend,verifyWebhook,MAX_WEBHOOK_BYTES } from './ports/index.mjs';
import {recoveryShape} from './ports/onebot.mjs';

// Called only by a verified webhook or an authenticated loopback connection.
// Commit before acknowledging, but do not serialize subsequent messages behind generation.
export function admitEvent(data,{engine,selfId,clock=Date.now,onFailure=()=>{},onRecall,onFriend},
  {signedBody,connection,checkRecovery,identity=false}={}) {
  const now=clock();
  if(engine.status?.().closing)return 503;
  if(data?.post_type==='request'){
    const request=onFriend&&normalizeFriend(data,{selfId,now});
    if(request)return Promise.resolve(onFriend(request)).then(()=>204);
    return 204;
  }
  const event=normalizeEvent(data,{selfId,now});
  if(!event)return 204;
  if(identity&&event.kind==='message'&&id(data.sender?.user_id)===event.sender){
    const name=[data.sender?.card,data.sender?.nickname].find(s=>typeof s==='string'&&s.trim());
    if(name&&name.length<=64&&!/[\p{Cc}\p{Cf}\p{Cs}]|https?:|[<>]|密码|密钥|令牌|口令|验证码|bearer|token|[A-Za-z0-9_=-]{24}/iu.test(name))
      event.contactName=name.trim();
  }
  if(signedBody&&event.media.some(m=>m.kind==='image'))event.eventDigest=digest(signedBody);
  if(connection)event.connection=connection;
  const probe=checkRecovery&&event.kind==='message'&&recoveryShape(data.message,selfId)?checkRecovery:undefined;
  const task=engine.accept(event,probe);
  if(event.kind==='recall'&&onRecall){
    return task.then(async result=>{
      if(result?.reason==='recall-mismatch')return 204;
      if(result?.reason!=='recalled')return 500;
      try{await onRecall({room:event.room,upstream:event.upstream});}catch{onFailure('cleanup');}
      return 204;
    });
  }
  void task.then(x=>{if(x?.reason==='storage'||x?.reason==='internal')onFailure('storage');},
    ()=>onFailure('admission')).catch(()=>{});
  return 204;
}

// The preview process does not import this module and never opens a OneBot endpoint.
export function gateway(options) {
  const {engine,secret,selfId}=options;
  check(typeof engine?.accept==='function'&&id(selfId)&&typeof secret==='string'&&secret.length>=16,'Webhook configuration required');
  const handler=async (req,res)=>{
    const end=code=>res.writeHead(code,{'cache-control':'no-store','content-length':'0'}).end();
    if(!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress))return end(403);
    if(req.method!=='POST'||req.url!=='/onebot')return end(404);
    if(!/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))return end(415);
    if(req.headers['content-encoding']||Number(req.headers['content-length'])>MAX_WEBHOOK_BYTES)return end(413);
    const raw=[];let size=0;
    try{
      for await(const chunk of req){size+=chunk.length;if(size>MAX_WEBHOOK_BYTES)return end(413);raw.push(chunk);}
      const payload=Buffer.concat(raw);
      if(!verifyWebhook(payload,req.headers['x-signature'],secret))return end(403);
      let data;
      try {data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(payload));}catch{return end(400);}
      return end(await admitEvent(data,options,{signedBody:payload}));
    }catch{return end(500);}
  };
  return createServer({headersTimeout:8000,requestTimeout:12000,maxHeaderSize:8192},handler);
}
