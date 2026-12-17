import { accessControl } from './access.mjs';
import { previewFiles } from '../../preview/catalog.mjs';
import { securityHeaders, staticFile, encodingFor } from '../../preview/http.mjs';
import { decodeReport } from '../../preview/shape.mjs';

const json='application/json; charset=utf-8';
const loginFiles={'login.html':'text/html; charset=utf-8','login.js':'text/javascript; charset=utf-8','login.css':'text/css; charset=utf-8'};
const publicPaths=new Set(['/login.js','/login.css']);
const isDocument=path=>path==='/'||path==='/index.html';

function assets(canPublish){
  const files=new Map();
  for(const [name,type] of Object.entries(previewFiles)){
    files.set('/'+name,staticFile(name,type,raw=>{
      if(name!=='index.html')return raw;
      const html=raw.toString('utf8').replace('<html lang="zh-CN">','<html lang="zh-CN" data-remote="true" data-publish="'+canPublish+'">');
      if(!html.includes('data-remote="true"'))throw new Error('Missing remote layout');
      return Buffer.from(html);
    }));
  }
  for(const [name,type] of Object.entries(loginFiles))
    files.set('/'+name,staticFile(new URL(name,import.meta.url),type));
  files.set('resume',staticFile(new URL('login.html',import.meta.url),loginFiles['login.html'],
    raw=>Buffer.from(raw.toString('utf8').replace('<html lang="zh-CN">','<html lang="zh-CN" data-resume="true">'))));
  return files;
}

async function input(req){
  const length=Number(req.headers['content-length']);
  if(!Number.isSafeInteger(length)||length<2||length>256||req.headers['content-type']!=='application/json')
    throw new Error('Invalid request');
  let body=Buffer.alloc(0);
  for await(const chunk of req){
    if(body.length+chunk.length>length)throw new Error('Invalid length');
    body=Buffer.concat([body,chunk]);
  }
  if(body.length!==length)throw new Error('Short body');
  const payload=JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(body));
  if(!payload||Object.keys(payload).sort().join(',')!=='code,stay')throw new Error('Invalid keys');
  return payload;
}

export function remoteHandler({origin,verifier,devices,snapshot,clock=Date.now,canPublish=false,connection,replyState}){
  const url=new URL(origin);
  if(url.protocol!=='https:'||url.origin!==origin)throw new Error('An exact HTTPS origin is required');
  const auth=accessControl(verifier,clock,devices);
  const files=assets(canPublish===true);
  let pending,latest,opensAt=0;
  // All devices share the same publisher. A read can show its remaining
  // wait without starting or extending it. The bridge guards restarts.
  const remaining=()=>Math.min(60,Math.max(pending?1:0,Math.ceil((opensAt-clock())/1000)));
  const fetchSnapshot=async update=>{
    const bytes=await snapshot(update);
    const value=decodeReport(bytes);
    const body=Buffer.from(JSON.stringify(value));
    if(value.demo||latest&&(value.format<latest.format||value.at<latest.at||
        (value.at===latest.at&&!latest.body.equals(body))))throw new Error('Unsafe snapshot');
    latest={at:value.at,format:value.format,body};
    return body;
  };
  return async function web(req,res){
    const h=req.headers,path=req.url,method=req.method;
    function send(code,body=Buffer.alloc(0),type='text/plain; charset=utf-8',extra={}){
      if(res.destroyed||res.writableEnded)return;
      const noBody=code===204||code===304;
      const headers={...securityHeaders,'Content-Type':type,
        'X-Robots-Tag':'noindex, nofollow, noarchive',...extra};
      if(!noBody)headers['Content-Length']=body.length;
      res.writeHead(code,headers);
      res.end(noBody||method==='HEAD'?undefined:body);
    }
    try{
      if(!req.socket.encrypted||h.host!==url.host||req.headersDistinct.host?.length!==1||
          h.forwarded||h['x-forwarded-host']||(h.origin&&h.origin!==origin)||
          h['transfer-encoding']||h['content-encoding'])return send(403);
      const cross=h['sec-fetch-site']&&!['same-origin','none'].includes(h['sec-fetch-site']);
      if(cross&&!(isDocument(path)&&method==='GET'&&h['sec-fetch-mode']==='navigate'))return send(403);
      const post=method==='POST';
      if(!post&&!['GET','HEAD'].includes(method))return send(405);
      if(post&&(h.origin!==origin||h['x-stardust-intent']!=='console'))return send(403);
      if((!post||path!=='/session')&&Number(h['content-length']||0)!==0)return send(400);
      if(post&&path==='/session'){
        let params;
        try{params=await input(req);}catch{return send(400);}
        const result=await auth.login(req.socket.remoteAddress,params.code,params.stay,h.cookie);
        return send(result.status,undefined,undefined,result.cookie?{'Set-Cookie':result.cookie}:
          result.seconds?{'Retry-After':result.seconds}:{});
      }
      if(post&&path==='/logout')return send(204,undefined,undefined,{'Set-Cookie':auth.logout(h.cookie)});
      if(post&&path==='/logout-all'){
        const cookie=auth.logout(h.cookie,true);
        if(!cookie)return send(401);
        return send(204,undefined,undefined,{'Set-Cookie':cookie});
      }
      const active=auth.check(h.cookie);
      if(path==='/session'&&!post)return send(active?204:401);
      const update=path==='/api/snapshot';
      if(path==='/api/overview'||update){
        if(post!==update)return send(405);
        if(!active)return send(401);
        if(update&&canPublish!==true)return send(404);
        const left=remaining();
        if(update&&left)return send(429,undefined,undefined,{'Retry-After':left});
        if(update)res.setTimeout(145_000);
        let body;
        try{
          if(update){
            opensAt=clock()+60_000;
            pending=fetchSnapshot(true);
          }
          body=await (update?pending:fetchSnapshot(false));
        }catch(e){
          if(e.code==='BUSY'){
            const seconds=Number.isInteger(e.seconds)&&e.seconds>0&&e.seconds<=60?e.seconds:60;
            if(update)opensAt=clock()+seconds*1000;
            return send(429,undefined,undefined,{'Retry-After':seconds});
          }
          return send(503);
        }finally{if(update)pending=null;}
        if(!auth.check(h.cookie))return send(401);
        const extra={};
        if((connection||replyState)&&method!=='HEAD'){
          let state,mode;
          try{mode=await replyState?.();}catch{}
          if(replyState){
            const safe=['legacy-paused','legacy-open','paused','checking','active','degraded','limited','blocked','stale'];
            extra['X-Stardust-Replies']=safe.includes(mode)?mode:'unknown';
          }
          if(mode==='active')state='connected';
          else if(['paused','blocked','stale'].includes(mode))state='disconnected';
          else if(!replyState||['legacy-open','legacy-paused'].includes(mode)){
            try{state=await connection?.();}catch{}
          }
          extra['X-Stardust-Link']=['connected','disconnected'].includes(state)?state:'unknown';
          if(!auth.check(h.cookie))return send(401);
        }
        extra['X-Stardust-Remembered-Until']=auth.rememberedUntil(h.cookie);
        if(canPublish===true)extra['X-Stardust-Wait']=remaining();
        return send(200,body,json,extra);
      }
      if(post)return send(404);
      if(path==='/favicon.ico')return send(204);
      const doc=isDocument(path);
      const asset=doc?(active?'/index.html':'/login.html'):path;
      if(!doc&&!active&&!publicPaths.has(path))return send(404);
      if(path==='/login.html')return send(404);
      const resume=doc&&!active&&(cross||(!h['sec-fetch-site']&&h['sec-fetch-mode']==='navigate'));
      const file=files.get(resume?'resume':asset);
      if(!file)return send(404);
      const encoding=encodingFor(h['accept-encoding'],file.variants);
      if(!encoding)return send(406);
      const {body,tag}=file.variants.get(encoding);
      const extra={'Vary':'Accept-Encoding'};
      if(encoding!=='identity')extra['Content-Encoding']=encoding;
      if(!doc){
        extra['Cache-Control']='private, no-cache';
        extra.ETag=tag;
        if(h['if-none-match']===tag)return send(304,undefined,file.type,extra);
      }
      return send(200,body,file.type,extra);
    }catch{return send(503);}
  };
}
