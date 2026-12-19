// One connection, one conversion. Installed as a socket-activated Linux service
// under a temporary, unprivileged identity. No network or bot state is needed.
import {openSync,closeSync,writeFileSync,unlinkSync,existsSync,mkdtempSync,rmdirSync,realpathSync} from 'node:fs';
import {spawn} from 'node:child_process';
import {Socket} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {MAX_BYTES,imageType} from '../src/bridge/formats.mjs';
import {sourceKind,limits,headerSize,decodeHeader,framePacket} from '../src/ports/frame-source.mjs';

const font='/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf';
const codecs={picture:['mjpeg','png','webp'],gif:['gif'],video:['h264','hevc','mpeg4','av1','vp9']};
const safe=ok=>{if(!ok)throw Error('Invalid visual input');};
function ff(program,args,path,signal,limit){
  return new Promise((resolve,reject)=>{
    const fd=openSync(path,'r');
    let child;
    try{
      child=spawn('/usr/bin/'+program,args,{shell:false,stdio:['ignore','pipe','ignore',fd],
        env:{LANG:'C',OPENBLAS_NUM_THREADS:'1',OMP_NUM_THREADS:'1'},signal,killSignal:'SIGKILL'});
    }finally{closeSync(fd);}
    let length=0,failed=false;
    const pieces=[];
    child.on('error',()=>{failed=true;});
    child.stdout.on('error',()=>{failed=true;child.kill('SIGKILL');});
    child.stdout.on('data',chunk=>{
      if((length+=chunk.length)>limit){failed=true;child.kill('SIGKILL');}
      else pieces.push(chunk);
    });
    child.once('close',status=>{
      if(failed||status||!length||signal.aborted||status===null)reject(Error('Decode failed'));
      else resolve(Buffer.concat(pieces,length));
    });
  });
}

// Fixed layouts follow the existing video and GIF sampling policy. No filter
// argument is copied from the filename, message, video tags or probe strings.
export function layout(kind,stream){
  const {width:w,height:h,codec_name:codec,duration,nb_frames:count}=stream;
  safe(Object.hasOwn(codecs,kind)&&codecs[kind].includes(codec)&&!stream.disposition?.attached_pic&&
    [w,h].every(n=>Number.isInteger(n)&&n>=1&&n<=8192)&&w*h<=16777216&&Math.max(w,h)<=Math.min(w,h)*32);
  if(kind==='picture')return {frames:1,columns:1,ms:0,edge:2048};
  const n=Number(count);
  if(kind==='gif'){
    safe(Number.isInteger(n)&&n>0&&n<=1200&&w*h*n<=700_000_000);
    const frames=n>=16?6:Math.min(n,4);
    return {frames,columns:frames===1?1:frames>4?3:2,ms:0,edge:frames===1?1024:512};
  }
  const ms=Math.round(Number(duration)*1000);
  safe(Number.isSafeInteger(ms)&&ms>=1&&ms<=600000&&w*h<=8294400);
  if(ms<=8000)return {frames:6,columns:3,ms,edge:640};
  if(ms<=40000)return {frames:9,columns:3,ms,edge:640};
  return {frames:12,columns:4,ms,edge:540};
}
function format(kind,bytes){
  if(kind==='video')return 'mov';
  if(kind==='gif')return 'gif';
  if(bytes[0]===255)return 'jpeg_pipe';
  if(bytes[0]===137)return 'png_pipe';
  return 'webp_pipe';
}

export async function convert(bytes,signal=AbortSignal.timeout(12500)){
  const kind=sourceKind(bytes);
  safe(kind&&bytes.length<=limits[kind]&&!signal.aborted);
  const args=['-v','error','-max_alloc','67108864','-threads','1','-max_pixels','16777216',
    // MOV probes every stream before v:0 selection. Permit common audio
    // headers during probing, then explicitly discard every non-video stream.
    '-protocol_whitelist','fd','-codec_whitelist',codecs[kind].join(',')+(kind==='video'?',aac,mp3,opus,alac,amrnb,amrwb,pcm_s16le':''),
    '-f',format(kind,bytes),
    ...(kind==='video'?['-enable_drefs','0','-use_absolute_path','0']:[]),
    ...(kind==='gif'?['-ignore_loop','1']:[]),'-fd','3','-i','fd:'];
  const folder=mkdtempSync(join(tmpdir(),'frames-'));
  const path=join(folder,'input');
  try{
    writeFileSync(path,bytes,{mode:0o600,flag:'wx'});
    const meta=await ff('ffprobe',[...args,'-select_streams','v:0','-show_entries',
      'stream=codec_name,width,height,duration,nb_frames:stream_disposition=attached_pic:format=duration','-of','json'],path,signal,8192);
    const info=JSON.parse(meta);
    safe(info.streams?.length===1);
    const stream=info.streams[0];
    const plan=layout(kind,{...stream,duration:stream.duration??info.format?.duration});
    const {frames,columns,ms,edge}=plan;
    const chain=[];
    if(kind==='video'){
      chain.push('setpts=PTS-STARTPTS','fps='+Math.min(120,frames*1000/ms).toFixed(6)+':round=up:eof_action=pass');
    }else if(kind==='gif'&&frames>1){
      const selected=Array.from({length:frames},(_,i)=>Math.round((Number(stream.nb_frames)-1)*i/(frames-1)));
      chain.push("select='"+selected.map(i=>'eq(n,'+i+')').join('+')+"'");
    }
    chain.push("scale=w='max(2,min("+edge+",iw))':h='max(2,min("+edge+",ih))':force_original_aspect_ratio=decrease:force_divisible_by=2",'setsar=1');
    if(kind==='video'&&existsSync(font)&&Math.min(stream.width,stream.height)>=180){
      chain.push("drawtext=fontfile="+font+":text='%{pts\\:hms}':x=6:y=6:fontsize=16:fontcolor=white:box=1:boxcolor=black@0.55");
    }
    if(frames>1)chain.push('tpad=stop_mode=clone:stop='+(frames-1),
      'tile='+columns+'x'+Math.ceil(frames/columns)+':nb_frames='+frames+':padding=2:color=black');
    const encode=quality=>ff('ffmpeg',['-nostdin','-filter_threads','1',...args,
      '-map','0:v:0','-map_metadata','-1','-an','-sn','-dn','-vf',chain.join(','),
      '-frames:v','1','-threads','1','-c:v','mjpeg','-pix_fmt','yuvj420p',
      '-q:v',String(quality),'-f','image2pipe','pipe:1'],path,signal,MAX_BYTES*2);
    let jpeg=await encode(3);
    if(jpeg.length>MAX_BYTES)jpeg=await encode(8);
    safe(imageType(jpeg)==='image/jpeg');
    return {bytes:jpeg,kind,frames,columns,ms};
  }finally{
    try{unlinkSync(path);}finally{rmdirSync(folder);}
  }
}

export function serve(socket,decode=convert){
  const signal=AbortSignal.timeout(17500);
  signal.addEventListener('abort',()=>socket.destroy(),{once:true});
  let n=0,request=null;
  const header=Buffer.alloc(headerSize),chunks=[];
  socket.once('error',()=>socket.destroy());
  socket.on('data',chunk=>{
    if(n<headerSize){
      const used=chunk.copy(header,n);
      n+=used;chunk=chunk.subarray(used);
      if(n<headerSize)return;
      request=decodeHeader(header);
      if(!request)return socket.destroy();
    }
    n+=chunk.length;
    if(n-headerSize>request.size)return socket.destroy();
    if(chunk.length)chunks.push(chunk);
  });
  socket.once('end',async()=>{
    try{
      safe(request&&n-headerSize===request.size&&!socket.destroyed&&!signal.aborted);
      const bytes=Buffer.concat(chunks,request.size);
      chunks.length=0;
      safe(sourceKind(bytes)===request.kind);
      const result=await decode(bytes,signal);
      safe(!signal.aborted&&result.kind===request.kind);
      socket.end(framePacket(result));
    }catch{socket.destroy();}
  });
}
if(process.argv[1]&&existsSync(process.argv[1])&&import.meta.url===pathToFileURL(realpathSync(process.argv[1])).href){
  try{serve(new Socket({fd:0,allowHalfOpen:true,readable:true,writable:true}));}
  catch{process.exitCode=1;}
}
