import { createServer } from 'node:http';
import { check, id, digest } from './foundation.mjs';
import { normalizeEvent,normalizeFriend,verifyWebhook,MAX_WEBHOOK_BYTES } from './ports/index.mjs';

// The preview process does not import this module and never opens a OneBot endpoint.
export function gateway({engine,secret,selfId,clock=Date.now,onFailure=()=>{},onRecall,onFriend}) {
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
      const now=clock();
      if(engine.status?.().closing)return end(503);
      if(data?.post_type==='request'){
        const request=onFriend&&normalizeFriend(data,{selfId,now});
        if(request)await onFriend(request);
        return end(204);
      }
      const event=normalizeEvent(data,{selfId,now});
      if(!event)return end(204);
      // Persist acceptance before acknowledging. Never return a OneBot quick-operation body.
      if(event.media.some(m=>m.kind==='image'))event.eventDigest=digest(payload);
      const task=engine.accept(event);
      if(event.kind==='recall'&&onRecall){
        const result=await task;
        if(result?.reason!=='recalled')return end(500);
        // The DB retraction already prevents new reads if local cleanup fails.
        try{await onRecall({room:event.room,upstream:event.upstream});}catch{onFailure('cleanup');}
        return end(204);
      }
      void task.then(x=>{if(x?.reason==='storage'||x?.reason==='internal')onFailure('storage');},()=>onFailure('admission')).catch(()=>{});
      return end(204);
    }catch{return end(500);}
  };
  return createServer({headersTimeout:8000,requestTimeout:12000,maxHeaderSize:8192},handler);
}
