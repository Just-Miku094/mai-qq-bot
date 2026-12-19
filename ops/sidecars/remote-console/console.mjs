import { request } from 'node:http';
import { Readable } from 'node:stream';
import { matchesOrigin, staticEncoding, writeStatic } from './transport.mjs';
import { accessControl } from './access.mjs';
import { securityHeaders, secureRead } from './files.mjs';

const blocked = /^\/api\/(?:login|console-token|api-key|fallback-key|onebot-key|search-key|asr-key|(?:tts|imagegen|providers)\/key)\/?$/i;
const fresh = { 'X-Content-Type-Options':'nosniff', 'X-Frame-Options':'DENY',
  'Referrer-Policy':'same-origin', 'Cross-Origin-Resource-Policy':'same-origin',
  'Content-Security-Policy':"frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'",
  'Cache-Control':'private, no-store', 'X-Robots-Tag':'noindex, nofollow, noarchive' };
const logoutButton='<button type="button" id="device-exit" class="btn btn-small" style="margin-inline-start:auto;flex:none" aria-haspopup="dialog" title="管理已登录设备">退出</button>';
export function addDevices(markup){
  if(!markup.includes('id="device-exit"')){
    markup=markup.replace(/(<div class="side-title"[^>]*>[\s\S]*?<\/div>)/,'$1'+logoutButton)
      .replace('</head>','<script src="/device-tools.js" defer></script></head>');
  }
  return markup;
}
async function jsonBody(req,limit){
  const length=Number(req.headers['content-length']);
  if(!/^application\/json(?:\s*;.*)?$/i.test(req.headers['content-type']||'')||
    !Number.isSafeInteger(length)||length<2||length>limit)throw Error('Invalid payload');
  const buffers=[];let size=0;
  for await (const part of req){
    size+=part.length;if(size>limit)throw Error('Too large');buffers.push(part);
  }
  if(size!==length)throw Error('Incomplete payload');
  const raw=Buffer.concat(buffers);
  const data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw));
  if(!data||typeof data!=='object'||Array.isArray(data))throw Error('Invalid object');
  return {data,raw};
}
export function consoleHandler({origin,verifier,devices,secret,clock=Date.now,port=3210}){
  const address=new URL(origin);
  if(address.protocol!=='https:'||address.origin!==origin||typeof secret!=='string'||!/^[\x21-\x7e]{12,1024}$/.test(secret))throw Error('Invalid settings');
  const auth=accessControl(verifier,clock,devices);
  const files=new Map(['login.html','login.css','login.js','device-tools.js'].map(name=>[
    '/'+name,secureRead(new URL(name,import.meta.url),128*1024,false)]));
  const open=new Set();
  const reap=()=>{ for(const item of open)if(auth.manager(item.cookie)!==item.who)item.stop(); };
  return async(req,res)=>{
    const {method,headers:h}=req;
    const read=method==='GET'||method==='HEAD';
    const send=(code,body='',more={})=>{
      if(res.destroyed)return;
      if(res.headersSent)return res.destroy();
      const raw=Buffer.from(body);
      res.writeHead(code,{...securityHeaders,'X-Robots-Tag':'noindex, nofollow, noarchive',
        'Content-Type':'text/plain; charset=utf-8',...more,...(code===204?{}:{'Content-Length':raw.length})});
      res.end(code===204||method==='HEAD'?undefined:raw);
    };
    const asset=path=>send(200,files.get(path),{'Content-Type':(path.endsWith('.js')?'text/javascript':
      path.endsWith('.css')?'text/css':'text/html')+'; charset=utf-8'});
    const reject=(message,code=403)=>send(code,JSON.stringify({error:message}),{'Content-Type':'application/json; charset=utf-8'});
    try{
      if(!matchesOrigin(req,address.host)||
        h.forwarded||h['x-forwarded-host']||h['x-forwarded-proto']||h['x-console-token']||
        h['transfer-encoding']||h['content-encoding']||h.upgrade||h.authorization||
        h.origin&&h.origin!==origin)return send(403);
      if(!read&&!['POST','PUT','DELETE','PATCH'].includes(method))return send(405);
      if(!read&&h.origin!==origin)return send(403);
      if(read&&Number(h['content-length']||0)!==0)return send(400);
      if(!req.url.startsWith('/')||req.url.startsWith('//')||/[\\#\x00-\x20]/.test(req.url))return send(400);
      const u=new URL(req.url,origin);
      const path=u.pathname;
      if(u.origin!==origin||u.searchParams.has('token')||/%(?:25|2f|5c|00)/i.test(path)||
        u.pathname+u.search!==req.url||/^\/api\//i.test(path)&&(/%[0-9a-f]{2}/i.test(path.split('/')[2])||path.includes('//')))return send(400);
      const doc=path==='/'||path==='/index.html';
      if(h['sec-fetch-site']&&!['same-origin','none'].includes(h['sec-fetch-site'])){
        if(doc&&method==='GET'&&h['sec-fetch-mode']==='navigate')return asset('/login.html');
        return send(403);
      }
      if(read&&(path==='/login.js'||path==='/login.css'))return asset(path);
      if(path==='/session'||path==='/logout'||path==='/logout-all'){
        if(path==='/session'&&read)return auth.manager(h.cookie)
          ?send(204,'',{'X-Stardust-Access':'manage','X-Stardust-Until':String(auth.deadline(h.cookie))}):send(401);
        if(method!=='POST'||h['x-stardust-intent']!=='console')return send(403);
        if(path==='/session'){
          let data;
          try{({data}=await jsonBody(req,512));}catch{return send(400);}
          if(Object.keys(data).sort().join()!=='code,stay')return send(400);
          const answer=await auth.login(req.socket.remoteAddress,data.code,data.stay,h.cookie,'manage');
          reap();
          return send(answer.status,'',answer.cookie?{'Set-Cookie':answer.cookie}:answer.seconds?{'Retry-After':String(answer.seconds)}:{});
        }
        if(path==='/logout-all'&&!auth.manager(h.cookie))return send(401);
        const cookie=auth.logout(h.cookie,path==='/logout-all');reap();return send(204,'',{'Set-Cookie':cookie});
      }
      const who=auth.manager(h.cookie);
      if(!who)return read&&doc?asset('/login.html'):reject('请重新登录控制台。',401);
      if(path==='/device-tools.js'&&read)return asset(path);
      if(blocked.test(path)||path==='/api/manage'||!read&&!path.startsWith('/api/'))return reject('此操作仅限主机本地控制台。');
      if(!read&&Number(h['content-length']||0)>40*1024*1024)return send(413);
      let input;
      if(path==='/api/config'&&method==='POST'){
        let data;
        try{({data,raw:input}=await jsonBody(req,8*1024*1024));}catch{return send(400);}
        if('server' in data||'__replace__' in data)return reject('远程入口的监听与凭据由主机管理。');
        if(auth.manager(h.cookie)!==who)return send(401);
      }
      // Never forward a client's credential, cookies, hop-by-hop headers or destination.
      const headers={host:address.host,'x-console-token':secret};
      for(const name of ['accept','content-length','content-type','range','origin','if-range','if-none-match','user-agent']){
        if(h[name]!==undefined&&!(doc&&name==='if-none-match'))headers[name]=h[name];
      }
      if(open.size>=80)return send(503);
      const api=path.startsWith('/api/');
      const event=path==='/api/events';
      const upstream=request({hostname:'127.0.0.1',port,path:req.url,method,headers,agent:false});
      const slot={cookie:h.cookie,who,stop(){upstream.destroy();res.destroy();}};
      open.add(slot);
      const timer=setInterval(reap,10_000);timer.unref();
      const expire=setTimeout(slot.stop,Math.min(2_147_000_000,Math.max(1,auth.deadline(h.cookie)-clock())));expire.unref();
      res.once('close',()=>{clearInterval(timer);clearTimeout(expire);open.delete(slot);upstream.destroy();});
      upstream.on('error',()=>send(502,'控制台暂时不可用，请稍后刷新。'));
      req.on('error',slot.stop);
      res.setTimeout(event?0:180_000,slot.stop);
      upstream.setTimeout(event?0:175_000,()=>upstream.destroy());
      upstream.on('response',r=>{
        r.on('error',()=>res.destroy());
        if(auth.manager(h.cookie)!==who){r.destroy();return send(401);}
        if(r.statusCode>=300&&r.statusCode<400&&r.statusCode!==304){r.destroy();return send(502);}
        const pass={...fresh};
        for(const name of ['content-type','content-disposition','content-range','accept-ranges','content-length','last-modified','etag','retry-after']){
          if(r.headers[name]!==undefined)pass[name]=r.headers[name];
        }
        if(!api&&!doc&&/\.(?:m?js|css|woff2?|png|svg|ico)$/i.test(path))pass['Cache-Control']='private, no-cache';
        if(doc&&method==='GET'&&r.statusCode===200&&r.headers['content-type']?.startsWith('text/html')){
          let bytes=0;const parts=[];
          r.on('data',part=>{bytes+=part.length;if(bytes>2*1024*1024)r.destroy(Error('HTML too large'));else parts.push(part);});
          r.once('end',()=>{
            if(res.destroyed)return;
            const body=Buffer.from(addDevices(Buffer.concat(parts).toString('utf8')));
            delete pass.etag;pass['content-length']=body.length;
            const coding=staticEncoding(req,r,path,pass,true);
            res.writeHead(200,pass);writeStatic(Readable.from([body]),res,coding);
          });
          return;
        }
        if(doc){delete pass.etag;delete pass['content-length'];}
        const coding=api||doc?'':staticEncoding(req,r,path,pass);
        res.writeHead(r.statusCode,pass);
        if(coding)writeStatic(r,res,coding);
        else r.pipe(res);
      });
      if(input)upstream.end(input);else req.pipe(upstream);
    }catch{send(500);}
  };
}
