// A human-initiated, single-sample assessment. Never sign in, list models, switch
// provider, request balance, fall back to chat credentials or contact a QQ API.
import { randomBytes } from 'node:crypto';
import { closeSync,constants,existsSync,fstatSync,fsyncSync,lstatSync,openSync,readFileSync,
  realpathSync,renameSync,unlinkSync,writeFileSync } from 'node:fs';
import { dirname,isAbsolute,join,relative,resolve,sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { check,day,parse } from '../src/foundation.mjs';
import { createPorts,PortError } from '../src/ports/index.mjs';
import { checkScenarios,evaluateScene,scenes,sceneImages } from './dialogue-check.mjs';
import { ownerNames } from '../src/dialogue/address.mjs';

const source=dirname(dirname(fileURLToPath(import.meta.url)));
const requireCheck=ok=>check(ok,'Invalid private assessment settings');
const locked=['denied','verification','interrupted'];
const failures=[...locked,'limited','invalid','timeout','unavailable'];
const exact=(x,keys)=>x&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).sort().join(' ')===keys;
const time=x=>Number.isSafeInteger(x)&&x>=0;
const owner=s=>s.uid===process.getuid()&&(s.mode&0o077)===0;
const safeModel=x=>typeof x==='string'&&/^gemini-[a-zA-Z0-9][a-zA-Z0-9.-]{0,100}$/.test(x);
const privatePath=(folder,name)=>join(folder,name);

function location(folder){
  requireCheck(process.platform==='linux'&&typeof folder==='string'&&isAbsolute(folder)&&
    folder===resolve(folder)&&realpathSync(folder)===folder);
  const route=relative(source,folder);
  requireCheck(route==='..'||route.startsWith('..'+sep));
  const root=lstatSync(folder);
  requireCheck(root.isDirectory()&&owner(root));
  return folder;
}
function read(folder,name,optional=false){
  const path=privatePath(folder,name);
  const stat=lstatSync(path,{throwIfNoEntry:false});
  if(!stat&&optional)return null;
  requireCheck(stat?.isFile()&&owner(stat)&&stat.nlink===1&&stat.size>0&&stat.size<=64*1024);
  const fd=openSync(path,constants.O_NOFOLLOW|constants.O_NONBLOCK|constants.O_RDONLY);
  try{
    const actual=fstatSync(fd);
    requireCheck(actual.ino===stat.ino&&actual.dev===stat.dev&&actual.nlink===1&&
      actual.isFile()&&owner(actual)&&actual.size===stat.size);
    const b=readFileSync(fd);
    requireCheck(b.length===stat.size);
    const output=parse(new TextDecoder('utf-8',{fatal:true}).decode(b));
    requireCheck(output&&typeof output==='object');
    return output;
  }finally{closeSync(fd);}
}
function durable(folder,name,value,unique=false){
  const path=privatePath(folder,name);
  const file=unique?path:privatePath(folder,'.write-'+randomBytes(12).toString('hex'));
  const fd=openSync(file,'wx',0o600);
  try{writeFileSync(fd,JSON.stringify(value)+'\n');fsyncSync(fd);}finally{closeSync(fd);}
  if(!unique)renameSync(file,path);
  const dir=openSync(folder,constants.O_RDONLY|constants.O_DIRECTORY);
  try{fsyncSync(dir);}finally{closeSync(dir);}
}
function config(folder){
  const persona=read(folder,'profile.json',true);
  const service=read(folder,'provider.json',true);
  const local=read(folder,'owner-aliases.json',true);
  if(local)requireCheck(Array.isArray(local)&&local.length>0);
  const ownerAliases=ownerNames(local??[]);
  if(persona){
    requireCheck(exact(persona,'name role rules')&&['name','role','rules'].every(k=>typeof persona[k]==='string')&&
      persona.name.trim()&&persona.name.length<=48&&persona.role.trim()&&persona.role.length<=6000&&persona.rules.length<=4200);
    const raw=[persona.name,persona.role,persona.rules].join('\n').normalize('NFKC').replace(/\p{Cf}/gu,'');
    requireCheck(!/(?:https?:\/\/|[\w.+-]+@[\w.-]+\.[a-z]+|\d{5,}|(?:\d[ .-]?){7}\d|(?:bearer|api.?key|access.?token|password)\b|密钥|口令|私钥|-----BEGIN|[a-z0-9_-]{28,})/iu.test(raw));
  }
  if(service){
    const assistant=exact(service,'agent model')&&service.agent==='correspondence';
    requireCheck(safeModel(service.model)&&(assistant||(exact(service,'key model')&&typeof service.key==='string'&&
      /^[a-zA-Z0-9._~-]{16,4096}$/.test(service.key))));
    if(!assistant)requireCheck(!persona||!JSON.stringify(persona).includes(service.key));
  }
  return {persona,service,ownerAliases};
}

function previous(folder,now){
  const state=read(folder,'assessment.json',true);
  if(!state)return {last:0,next:0,attempts:[],reason:null};
  requireCheck(exact(state,'attempts last next reason')&&time(state.last)&&state.last<=now&&time(state.next)&&
    (state.reason===null||failures.includes(state.reason))&&Array.isArray(state.attempts)&&
    state.attempts.length<=scenes.length&&state.attempts.every(s=>scenes.includes(s))&&
    state.attempts.length===new Set(state.attempts).size);
  if(day(state.last)!==day(now))state.attempts=[];
  return state;
}

function readiness(folder,settings,state,now){
  const profile=!!settings.persona,provider=!!settings.service;
  const waiting=existsSync(privatePath(folder,'assessment.lock'));
  const blocked=waiting?'busy':locked.includes(state.reason)?state.reason:
    state.next>now?state.reason??'cooldown':!profile?'profile-missing':!provider?'provider-missing':null;
  return {profile,provider,blocked,started:state.last,next:state.next,used:state.attempts.length};
}

export async function preflight(folder,now=Date.now()){
  if(folder===undefined)return {...await checkScenarios(),profile:false,provider:false,blocked:'not-configured'};
  const dir=location(folder);
  const settings=config(dir);
  const status=readiness(dir,settings,previous(dir,now),now);
  return {...await checkScenarios(settings.persona??undefined,settings.ownerAliases),...status};
}

function exclusive(folder){
  const path=privatePath(folder,'assessment.lock');
  const fd=openSync(path,'wx',0o600);
  closeSync(fd);
  return ()=>unlinkSync(path);
}

export function resumeAssessment(folder,started,now=Date.now()){
  const dir=location(folder);
  const release=exclusive(dir);
  try{
    const state=previous(dir,now);
    requireCheck(time(started)&&state.last===started&&locked.includes(state.reason));
    durable(dir,'assessment.json',{...state,reason:null});
    return {mode:'acknowledged',requests:0,next:state.next};
  }finally{release();}
}

export async function assess(folder,name,{clock=Date.now,fetchImpl,assistant}={}){
  const dir=location(folder);
  requireCheck(scenes.includes(name)&&(typeof fetchImpl==='function'||typeof assistant?.draft==='function'));
  const now=clock();
  requireCheck(time(now)&&now>0);
  const settings=config(dir);
  const {persona,service,ownerAliases}=settings;
  if(assistant!==undefined||service?.agent!==undefined){
    requireCheck(service?.agent==='correspondence'&&assistant?.model===service.model&&
      typeof assistant.draft==='function'&&fetchImpl===undefined);
  }
  if(name==='translation'){
    const local=await evaluateScene(name,{persona:persona??undefined,ownerAliases});
    return {mode:'local-translation',requests:0,qq:false,fish:false,...local.summary};
  }
  const status=readiness(dir,settings,previous(dir,now),now);
  if(status.blocked)return {mode:'blocked',requests:0,qq:false,fish:false,...status};
  const release=exclusive(dir);
  try{
    const old=previous(dir,now);
    requireCheck(!locked.includes(old.reason)&&old.next<=now);
    if(old.attempts.includes(name))return {mode:'blocked',blocked:'already-sampled',requests:0,qq:false,fish:false};
    await checkScenarios(persona,ownerAliases);
    const state={last:now,next:now+60_000,reason:'interrupted',attempts:[...old.attempts,name]};
    let requests=0,usage=null;
    const limitedFetch=(url,options)=>{
      requireCheck(!requests&&url==='https://generativelanguage.googleapis.com/v1beta/models/'+service.model+':generateContent'&&
        options.method==='POST'&&options.credentials==='omit'&&options.redirect==='error'&&
        exact(options.headers,'content-type x-goog-api-key')&&options.headers['x-goog-api-key']===service.key);
      const body=parse(options.body);
      const images=sceneImages(name),parts=body.contents?.[0]?.parts;
      requireCheck(exact(body,'contents generationConfig systemInstruction')&&body.contents.length===1&&
        body.contents[0].role==='user'&&parts.length===images.length+1&&exact(parts.at(-1),'text')&&
        images.every(({bytes,mimeType},i)=>exact(parts[i],'inlineData')&&exact(parts[i].inlineData,'data mimeType')&&
          parts[i].inlineData.mimeType===mimeType&&parts[i].inlineData.data===bytes.toString('base64'))&&
        body.systemInstruction.parts.length===1&&exact(body.systemInstruction.parts[0],'text')&&
        body.generationConfig.responseMimeType==='application/json'&&!options.body.includes(service.key));
      durable(dir,'assessment.json',state);
      requests++;
      return fetchImpl(url,options);
    };
    const {generate}=createPorts({gemini:service},{fetchImpl:limitedFetch,now:clock,reportUsage:u=>{
      if(time(u.total)&&u.total>0)usage=u.total;
    }});
    let result;
    try{
      result=await evaluateScene(name,{persona,ownerAliases,generate:async request=>{
        if(assistant){
          const images=sceneImages(name);
          requireCheck(!requests&&(images.length?exact(request,'images input system')&&request.images.length===images.length&&
            images.every(({bytes,mimeType},i)=>exact(request.images[i],'bytes mimeType')&&
              request.images[i].mimeType===mimeType&&bytes.equals(request.images[i].bytes)):exact(request,'input system')));
          durable(dir,'assessment.json',state);
          requests++;
          return assistant.draft(request);
        }
        const raw=await generate(request);
        // Scrubbing may turn an exposed identifier into an empty reply. Reject
        // credential echoes before that transformation and do not save a sample.
        requireCheck(!JSON.stringify(raw).includes(service.key));
        return raw;
      }});
      requireCheck(requests===1&&result.source==='candidate');
      requireCheck(assistant||!JSON.stringify(result.sample).includes(service.key));
    }catch(error){
      if(!requests)throw error;
      const code=error instanceof PortError&&failures.includes(error.code)?error.code:'invalid';
      state.reason=code;
      const retryAt=time(error?.retryAt)?error.retryAt:0;
      state.next=Math.max(state.next,retryAt,clock()+(code==='limited'?300_000:60_000));
      durable(dir,'assessment.json',state);
      return {mode:'stopped',requests,qq:false,fish:false,scene:name,reason:code,started:now,next:state.next};
    }
    state.reason=null;
    state.next=Math.max(state.next,clock()+60_000);
    const file='sample-'+now+'-'+name+'.json';
    durable(dir,file,{at:now,model:service.model,summary:result.summary,sample:result.sample},true);
    durable(dir,'assessment.json',state);
    return {mode:'sampled',requests,qq:false,fish:false,at:now,usage,...result.summary,needsHumanReview:true};
  }finally{release();}
}
