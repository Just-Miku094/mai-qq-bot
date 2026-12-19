import test from 'node:test';
import assert from 'node:assert/strict';
import {once,EventEmitter} from 'node:events';
import {createServer} from 'node:net';
import {mkdtempSync,rmdirSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {convert,layout,serve} from '../deploy/media-frames.mjs';
import {sourceKind,validLayout,decodeHeader,framePacket,frameSource,limits} from '../src/ports/frame-source.mjs';
import {png} from '../fixtures/pixel.mjs';

const jpeg=Buffer.from('ffd8ffc0000b080001000101011100ffda0008010100003f0000ffd9','hex');
const movie=Buffer.from('000000186674797069736f6d0000020069736f6d69736f32','hex');
const gif=Buffer.concat([Buffer.from('GIF89a'),Buffer.alloc(20),Buffer.of(59)]);
const board={bytes:jpeg,kind:'video',frames:6,columns:3,ms:8000};
const motion={codec_name:'h264',width:1280,height:720,duration:8};
test('sampling uses fixed bounded video grids, actual GIF frame counts and rejects covers',()=>{
  for(const [duration,n,c] of [[1,6,3],[8,6,3],[8.001,9,3],[40,9,3],[40.001,12,4],[600,12,4]]){
    const {frames,columns,ms}=layout('video',{...motion,duration});
    assert.deepEqual([frames,columns,ms],[n,c,Math.round(duration*1000)]);
    assert.ok(validLayout('video',frames,columns,ms));
  }
  for(const [n,count] of [[1,1],[2,2],[3,3],[4,4],[15,4],[16,6],[120,6]]){
    const {frames,columns,ms}=layout('gif',{...motion,codec_name:'gif',nb_frames:n});
    assert.equal(frames,count);
    assert.ok(validLayout('gif',frames,columns,ms));
  }
  for(const patch of [{duration:'N/A'},{duration:0},{duration:601},{width:10000},{width:4096,height:4096},
    {codec_name:'aac'},{width:1},{disposition:{attached_pic:1}}])assert.throws(()=>layout('video',{...motion,...patch}));
  assert.throws(()=>layout('gif',{...motion,codec_name:'gif',nb_frames:1200}));
  assert.equal(layout('picture',{...motion,codec_name:'png'}).frames,1);
  assert.throws(()=>layout('__proto__',motion));
});
test('the decoder protocol accepts only bounded known types, layouts and complete JPEG output',async()=>{
  assert.deepEqual([jpeg,png(),gif,movie,Buffer.alloc(30),gif.subarray(0,-1)].map(sourceKind),
    ['picture','picture','gif','video',null,null]);
  assert.throws(()=>frameSource('relative-path'));
  assert.equal(await frameSource('/unused')(movie,AbortSignal.abort()),null);
  await assert.rejects(convert(Buffer.alloc(40)));
  await assert.rejects(convert(movie,AbortSignal.abort()));
  const h=Buffer.alloc(10);h[0]=1;h[1]=3;h.writeUInt32BE(movie.length,2);
  assert.deepEqual(decodeHeader(h),{kind:'video',size:movie.length});
  for(const [i,n] of [[0,0],[1,8],[2,240],[9,1]]){
    const wrong=Buffer.from(h);wrong[i]=n;
    assert.equal(decodeHeader(wrong),null);
  }
  assert.equal(decodeHeader(h.subarray(1)),null);
  assert.equal(limits.video,64*1024*1024);
  for(const patch of [{ms:0},{ms:-1},{ms:8001},{columns:4},{frames:5},{bytes:png()}])assert.throws(()=>framePacket({...board,...patch}));
  assert.equal(framePacket(board).length,10+jpeg.length);
});
test('partial socket headers are assembled once and malformed streams stop before decode',async()=>{
  const h=Buffer.alloc(10);h[0]=1;h[1]=3;h.writeUInt32BE(movie.length,2);
  let calls=0;
  for(const bytes of [Buffer.concat([h,movie]),h.subarray(1),Buffer.concat([h,movie,Buffer.of(0)]),Buffer.concat([h,Buffer.alloc(movie.length)])]){
    const io=new EventEmitter();
    io.destroy=()=>{io.destroyed=true;};io.end=result=>{io.sent=result;};
    serve(io,async input=>{calls++;assert.deepEqual(input,movie);return board;});
    for(const c of bytes){if(io.destroyed)break;io.emit('data',Buffer.of(c));}
    io.emit('end');
    await new Promise(r=>setImmediate(r));
    if(bytes.length===10+movie.length&&bytes.at(-1))assert.deepEqual(io.sent,framePacket(board));
    else assert.ok(io.destroyed&&!io.sent);
  }
  assert.equal(calls,1);
});
test('the local decoder client validates replies, handles cancellations and tolerates an absent socket',
  {skip:process.platform==='win32'},async t=>{
    const dir=mkdtempSync(join(tmpdir(),'media-test-')),path=join(dir,'frames.sock');
    const request=frameSource(path);
    assert.equal(await request(movie),null);
    const abort=new AbortController();
    let n=0;
    const server=createServer({allowHalfOpen:true},io=>{
      io.on('error',()=>io.destroy());
      if(!n++)return serve(io,async input=>{assert.deepEqual(input,movie);return board;});
      io.resume();
      io.on('end',()=>{
        if(n===3){abort.abort();return io.destroy();}
        const reply=framePacket(board);reply[1]++;
        io.end(reply);
      });
    });
    t.after(async()=>{await new Promise(r=>server.close(r));rmdirSync(dir);});
    server.listen(path);await once(server,'listening');
    assert.deepEqual(await request(movie),{bytes:jpeg,frames:6,columns:3,ms:8000});
    assert.equal(await request(movie),null);
    assert.equal(await request(movie,abort.signal),null);
  });
