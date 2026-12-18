import { accessControl } from './access.mjs';
import { previewFiles } from '../../preview/catalog.mjs';
import { securityHeaders, staticFile, encodingFor } from '../../preview/http.mjs';
import { decodeReport } from '../../preview/shape.mjs';
import { validAction, writes, requestBytes, responseBytes } from './desk-socket.mjs';

const json='application/json; charset=utf-8';
const loginFiles={'login.html':'text/html; charset=utf-8','login.js':'text/javascript; charset=utf-8','login.css':'text/css; charset=utf-8'};
const publicPaths=new Set(['/login.js','/login.css']);
const isDocument=path=>path==='/'||path==='/index.html';

function assets(canPublish,manage){
  const files=new Map();
  const styles=['console-control','inbox','collections'];
  const modules=styles.map(name=>'<link rel="stylesheet" href="/'+name+'.css">').join('')+
    styles.map(name=>'<script src="/'+name+'.js" defer></script>').join('');
  if(manage)for(const name of styles){
    for(const suffix of ['css','js']){
      const file=name+'.'+suffix;
      files.set('/'+file,staticFile(new URL(file,import.meta.url),suffix==='css'?loginFiles['login.css']:loginFiles['login.js']));
    }
  }
  for(const [name,type] of Object.entries(previewFiles)){
    files.set('/'+name,staticFile(name,type,raw=>{
      if(name!=='index.html')return raw;
      const html=raw.toString('utf8').replace('<html lang="zh-CN">','<html lang="zh-CN" data-remote="true" data-publish="'+canPublish+'"'+(manage?' data-desk="true"':'')+'>')
        .replace('<script src="./console.js"',(manage?modules:'')+'<script src="./console.js"');
      if(!html.includes('data-remote="true"'))throw new Error('Missing remote layout');
      return Buffer.from(html);
    }));
  }
  const login=(raw,resume=false)=>{
    const flags=(resume?' data-resume="true"':'')+(manage?' data-desk="true"':'');
    let html=raw.toString('utf8').replace('<html lang="zh-CN">','<html lang="zh-CN"'+flags+'>');
    if(manage)html=html.replace('只读预览','远程管理').replace('输入访问卡上的口令，查看匿名统计。','用访问卡口令管理会话和回复设置。请在自己的设备上登录。');
    return Buffer.from(html);
  };
  for(const [name,type] of Object.entries(loginFiles))
    files.set('/'+name,staticFile(new URL(name,import.meta.url),type,name==='login.html'?login:undefined));
  files.set('resume',staticFile(new URL('login.html',import.meta.url),loginFiles['login.html'],raw=>login(raw,true)));
  return files;
}

async function input(req,limit=256){
  const length=Number(req.headers['content-length']);
  if(!Number.isSafeInteger(length)||length<2||length>limit||req.headers['content-type']!=='application/json')
    throw new Error('Invalid request');
  let body=Buffer.alloc(0);
  for await(const chunk of req){
    if(body.length+chunk.length>length)throw new Error('Invalid length');
    body=Buffer.concat([body,chunk]);
  }
  if(body.length!==length)throw new Error('Short body');
  const payload=JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(body));
  if(!payload||typeof payload!=='object'||Array.isArray(payload))throw new Error('Invalid input');
  return payload;
}

export function remoteHandler({origin,verifier,devices,snapshot,clock=Date.now,canPublish=false,connection,replyState,desk}){
  const url=new URL(origin);
  if(url.protocol!=='https:'||url.origin!==origin)throw new Error('An exact HTTPS origin is required');
  const auth=accessControl(verifier,clock,devices);
  const enabled=typeof desk==='function';
  const files=assets(canPublish===true,enabled);
  let deskActive=0;
  const windows=new Map();
  function rate(actor,write){
    const now=clock();
    for(const [k,w] of windows)if(w.until<=now)windows.delete(k);
    if(!windows.has(actor))windows.set(actor,{until:now+60000,views:0,edits:0});
    const w=windows.get(actor);
    return deskActive>=8||(write?++w.edits>30:++w.views>140);
  }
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
      const unlock=enabled&&path==='/unlock',manage=enabled&&path==='/api/manage';
      if((!post||path!=='/session'&&!unlock&&!manage)&&Number(h['content-length']||0)!==0)return send(400);
      if(post&&(path==='/session'||unlock)){
        if(unlock&&!auth.check(h.cookie))return send(401);
        let params;
        try{params=await input(req);}catch{return send(400);}
        if(Object.keys(params).sort().join(',')!==(unlock?'code':'code,stay'))return send(400);
        const result=await auth.login(req.socket.remoteAddress,params.code,unlock?false:params.stay,h.cookie,
          unlock?'unlock':enabled?'manage':'view');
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
      if(path==='/session'&&!post)return send(active?204:401,undefined,undefined,enabled&&active?
        {'X-Stardust-Access':auth.manager(h.cookie)?'manage':'view','X-Stardust-Until':auth.deadline(h.cookie)}:{});
      if(manage){
        if(!post)return send(405);
        if(!active)return send(401);
        const actor=auth.manager(h.cookie);
        if(!actor)return send(403);
        let packet;
        try{packet=await input(req,requestBytes);}catch{return send(400);}
        if(!validAction(packet))return send(400);
        if(actor!==auth.manager(h.cookie))return send(401);
        if(rate(actor,writes.includes(packet.op)))return send(429);
        deskActive++;
        res.setTimeout(29000);
        try{
          const value=await desk({...packet,actor});
          if(auth.manager(h.cookie)!==actor)return send(401);
          const payload=Buffer.from(JSON.stringify(value));
          if(payload.length>responseBytes(packet.op))return send(503);
          return send(200,payload,json);
        }catch(e){
          const status={stale:409,invalid:400,busy:423,offline:503,limited:429,expired:410,uncertain:502,missing:404};
          return send(Object.hasOwn(status,e?.code)?status[e.code]:503);
        }finally{deskActive--;}
      }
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
        if(enabled){
          extra['X-Stardust-Access']=auth.manager(h.cookie)?'manage':'view';
          extra['X-Stardust-Until']=auth.deadline(h.cookie);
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
