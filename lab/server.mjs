import {createServer} from 'node:http';
import {readFileSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {check,equal} from '../src/foundation.mjs';
import {createSample} from './sample.mjs';
import {sharedFiles} from '../preview/catalog.mjs';

const mime={
  'index.html':'text/html; charset=utf-8','desk.css':'text/css; charset=utf-8','desk.js':'text/javascript; charset=utf-8',
  ...sharedFiles
};
const head={
  'cache-control':'private, no-store',
  'x-content-type-options':'nosniff',
  'x-frame-options':'DENY',
  'cross-origin-opener-policy':'same-origin',
  'cross-origin-resource-policy':'same-origin',
  'permissions-policy':'camera=(), microphone=(), payment=(), geolocation=()',
  'referrer-policy':'no-referrer',
  'content-security-policy':"default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'; worker-src 'none'"
};
const max=12_288;
export async function startLab({port=0}={}){
  check(Number.isInteger(port)&&port>=0&&port<=65535,'Invalid lab port');
  const key=randomBytes(32).toString('hex');
  const content=new Map(Object.entries(mime).map(([file,type])=>{
    const src=(Object.hasOwn(sharedFiles,file)?'../preview/':'./')+file;
    return ['/'+file,{body:readFileSync(new URL(src,import.meta.url)),type}];
  }));
  const space=createSample();
  const server=createServer({headersTimeout:6000,requestTimeout:9000,maxHeaderSize:8192},async(req,res)=>{
    const send=(status,data=Buffer.alloc(0),type='application/json; charset=utf-8')=>{
      if(res.writableEnded||res.destroyed)return;
      const value=Buffer.isBuffer(data)?data:Buffer.from(JSON.stringify(data));
      res.writeHead(status,{...head,'content-type':type,'content-length':value.length});
      res.end(req.method==='HEAD'?undefined:value);
    };
    const deny=(status,error)=>send(status,{error});
    const host='127.0.0.1:'+req.socket.localPort;
    const h=req.headers;
    if(req.socket.remoteAddress!=='127.0.0.1'||host!==h.host||h.forwarded||h['x-forwarded-host']||
       h.origin&&h.origin!=='http://'+host||h['sec-fetch-site']&&!['same-origin','none'].includes(h['sec-fetch-site']))
      return deny(403,'请从本机演练入口打开。');
    if(req.url!=='/api/lab'){
      if(req.method!=='GET'&&req.method!=='HEAD')return deny(405,'此处只能读取。');
      const file=content.get(req.url==='/'?'/index.html':req.url);
      return file?send(200,file.body,file.type):deny(404,'未找到该页面。');
    }
    if(!equal(h['x-stardust-lab'],key))return deny(401,'本次演练已关闭或凭据无效。');
    if(req.method==='GET'&&!h['transfer-encoding']&&!Number(h['content-length']||0)){
      try{return send(200,space.read());}catch{return deny(500,'读取演练状态失败。');}
    }
    if(req.method!=='POST')return deny(405,'仅接受演练操作。');
    if(h.origin!=='http://'+host||h['sec-fetch-site']&&h['sec-fetch-site']!=='same-origin')return deny(403,'只能从演练页面修改。');
    if(!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(h['content-type']??'')||h['content-encoding'])
      return deny(415,'需要 JSON 数据。');
    if(h['transfer-encoding']||!(Number(h['content-length'])>0)||Number(h['content-length'])>max)
      return deny(413,'操作内容过长或为空。');
    let raw=[],size=0,data;
    try{
      for await(const c of req){size+=c.length;if(size>max)return deny(413,'操作内容过长。');raw.push(c);}
      data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(raw)));
    }catch{return deny(400,'请检查输入内容。');}
    try{return send(200,space.apply(data));}
    catch(error){
      if([400,409,422].includes(error?.status))return deny(error.status,error.message);
      return deny(500,'本次演练未能保存，原状态已保留。');
    }
  });
  server.maxConnections=20;
  server.maxRequestsPerSocket=120;
  server.keepAliveTimeout=3000;
  try{
    server.listen(port,'127.0.0.1');
    await once(server,'listening');
  }catch(err){space.close();throw err;}
  const origin='http://127.0.0.1:'+server.address().port;
  let stop;
  return Object.freeze({origin,openURL:()=>origin+'/#key='+key,close(){
    if(!stop)stop=new Promise(resolve=>{
      server.close(()=>{space.close();resolve();});
      server.closeIdleConnections();
    });
    return stop;
  }});
}
