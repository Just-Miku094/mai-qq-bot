import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { brotliCompressSync, gzipSync, constants as compression } from 'node:zlib';
import { readFileSync, lstatSync, openSync, fstatSync, closeSync, constants } from 'node:fs';
import { readSecret, authorized } from './ticket.mjs';
import { pathToFileURL } from 'node:url';
import { decodeReport, MAX_REPORT } from './shape.mjs';

import {previewFiles as types} from './catalog.mjs';
export const securityHeaders=Object.freeze({
  'X-Content-Type-Options':'nosniff',
  'X-Frame-Options':'DENY',
  'Cross-Origin-Opener-Policy':'same-origin',
  'Cross-Origin-Resource-Policy':'same-origin',
  'Permissions-Policy':'camera=(), microphone=(), geolocation=(), payment=()',
  'Referrer-Policy':'no-referrer',
  'Cache-Control':'private, no-store',
  'Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'none'; worker-src 'none'"
});
export function secureRead(file, limit, restricted) {
  if(!lstatSync(file).isFile())throw new Error('Invalid preview input');
  const fd=openSync(file,constants.O_RDONLY | (constants.O_NOFOLLOW??0) | (constants.O_NONBLOCK??0));
  try{
    const meta=fstatSync(fd);
    if(!meta.isFile() || meta.size>limit || (restricted && (meta.nlink!==1 ||
        (process.platform!=='win32' && (meta.mode&0o077)))))
      throw new Error('Invalid preview input permissions');
    return readFileSync(fd);
  }finally{closeSync(fd);}
}
// Precompute only the public UI at startup. Never mix the credentials or
// the operator's report with reusable or compressed content.
export function staticFile(file,type,transform=raw=>raw){
  const raw=transform(secureRead(new URL(file,import.meta.url),512*1024,false));
  const variants=new Map();
  const add=(encoding,body)=>{
    const tag='"'+createHash('sha256').update(body).digest('hex')+'"';
    variants.set(encoding,{body,tag});
  };
  if(type.startsWith('text/')){
    add('br',brotliCompressSync(raw,{params:{[compression.BROTLI_PARAM_QUALITY]:5}}));
    add('gzip',gzipSync(raw));
  }
  add('identity',raw);
  return {type,variants,cache:file!=='index.html'};
}
export function encodingFor(header,variants){
  if(!header)return 'identity';
  const weights=new Map();
  for(const field of header.toLowerCase().split(',')){
    const [name,...params]=field.trim().split(/\s*;\s*/);
    if(!name)continue;
    const q=params.length===1&&/^q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.exec(params[0]);
    weights.set(name,params.length?(q?Number(q[1]):0):1);
  }
  let chosen=null,best=0;
  for(const name of variants.keys()){
    const weight=weights.get(name)??(name==='identity'?0:weights.get('*')??0);
    if(weight>best){best=weight;chosen=name;}
  }
  if(chosen)return chosen;
  return (weights.get('identity')??weights.get('*'))===0?null:'identity';
}
export function preview({reportFile='state/demo/overview.json',keyFile}={}) {
  const read=()=>decodeReport(secureRead(reportFile,MAX_REPORT,true));
  const report=read();
  const key=keyFile?readSecret(keyFile):'';
  if((!report.demo||keyFile)&&!/^[0-9a-f]{64}$/.test(key))throw new Error('A local preview key is required');
  return serve(report,read,key,!key);
}
// The optional desktop viewer receives only anonymous reports. It has no
// access to the tunnel URL, terminal commands or production database.
export function desktopView({report,read,key}){
  const checked=value=>decodeReport(Buffer.from(JSON.stringify(value)));
  const initial=checked(report);
  if(initial.demo||typeof read!=='function'||typeof key!=='string'||!/^[0-9a-f]{64}$/.test(key))
    throw new Error('A private desktop session is required');
  let pending;
  const refresh=()=>{
    if(!pending)pending=Promise.resolve().then(read).then(checked).finally(()=>{pending=null;});
    return pending;
  };
  return serve(initial,refresh,key,true);
}
function serve(report,read,key,strictHost){
  let at=report.at,format=report.format,summary=Buffer.from(JSON.stringify(report));
  // No file watcher, database access or write route. Only an authenticated
  // request can pick up a new operator-published aggregate. Demos stay static.
  async function current(){
    if(report.demo)return summary;
    const next=await read();
    if(next.demo||next.at<at||next.format<format)throw new Error('Unexpected snapshot');
    const bytes=Buffer.from(JSON.stringify(next));
    if(next.at===at && !bytes.equals(summary))throw new Error('Conflicting snapshot');
    at=next.at;
    format=next.format;
    summary=bytes;
    return summary;
  }
  const assets=new Map(Object.entries(types).map(([file,type])=>['/'+file,staticFile(file,type)]));
  const server=createServer({headersTimeout:5000,requestTimeout:8000,maxHeaderSize:8192},async(req,res)=>{
    function send(status,body=Buffer.alloc(0),type='text/plain; charset=utf-8',extra={}) {
      res.writeHead(status,{...securityHeaders,'Content-Type':type,'Content-Length':body.length,...extra,...(status===405?{Allow:'GET, HEAD'}:{})});
      res.end(req.method==='HEAD'||status===304?undefined:body);
    }
    const h=req.headers;
    const host='127.0.0.1:'+req.socket.localPort;
    if(!['127.0.0.1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress) ||
        !/^127\.0\.0\.1:[1-9]\d{0,4}$/.test(h.host||'') ||
        Number(h.host.split(':')[1])>65535 ||
        (strictHost && h.host!==host) ||
        (h.origin && h.origin!=='http://'+h.host) ||
        (h['sec-fetch-site'] && !['same-origin','none'].includes(h['sec-fetch-site'])) ||
        h['x-forwarded-host'] || h.forwarded) return send(403);
    if(!['GET','HEAD'].includes(req.method))return send(405);
    if(h['transfer-encoding'] || Number(h['content-length']||0)!==0)return send(400);
    if(req.url==='/api/overview') {
      if(!authorized(key,h['x-stardust-preview']))return send(401);
      let body;
      try{body=await current();}catch(error){return send(error?.code==='PREVIEW_DENIED'?401:503);}
      if(res.destroyed)return;
      return send(200,body,'application/json; charset=utf-8');
    }
    const file=assets.get(req.url==='/'?'/index.html':req.url);
    if(!file)return send(404);
    const encoding=encodingFor(h['accept-encoding'],file.variants);
    if(!encoding)return send(406,undefined,undefined,{Vary:'Accept-Encoding'});
    const {body,tag}=file.variants.get(encoding);
    const extra={Vary:'Accept-Encoding'};
    if(encoding!=='identity')extra['Content-Encoding']=encoding;
    if(file.cache){
      extra['Cache-Control']='private, no-cache';
      extra.ETag=tag;
      const supplied=(h['if-none-match']||'').split(',').map(v=>v.trim().replace(/^W\//,''));
      if(supplied.includes(tag)||supplied.includes('*'))return send(304,body,file.type,extra);
    }
    return send(200,body,file.type,extra);
  });
  server.maxConnections=40;
  server.maxRequestsPerSocket=48;
  server.keepAliveTimeout=4000;
  return server;
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const {STARDUST_REPORT:reportFile,STARDUST_KEY_FILE:keyFile,STARDUST_PORT='3202'}=process.env;
  try {
    const port=Number(STARDUST_PORT);
    if(!Number.isInteger(port)||port<1024||port>65535)throw new Error();
    const app=preview({reportFile,keyFile});
    app.on('error',()=>{console.error('Preview socket unavailable.');process.exitCode=1;});
    app.listen(port,'127.0.0.1',()=>console.log('Stardust · read-only · http://127.0.0.1:'+port+'/'));
    const stop=()=>app.close();
    process.once('SIGINT',stop);
    process.once('SIGTERM',stop);
  }catch{
    console.error('Preview unavailable. Use npm run demo for a local sample, or check the private snapshot and key.');
    process.exitCode=1;
  }
}
