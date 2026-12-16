import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac,randomBytes } from 'node:crypto';
import { chmod,link,mkdtemp,readFile,readdir,realpath,rm,symlink,unlink,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { png } from '../fixtures/pixel.mjs';
import { digest } from '../src/foundation.mjs';
import { open,setProperty } from '../src/storage.mjs';
import { decodeWebhook,imageKey } from '../src/ports/index.mjs';
import { createMediaBridge } from '../src/bridge/index.mjs';
import { createEngine } from '../src/engine.mjs';

const epoch=1_900_000_000_000;
const secret=randomBytes(32).toString('hex'), selfId='200';
const auth=b=>'sha1='+createHmac('sha1',secret).update(b).digest('hex');
const fixed=()=>epoch;

function packet({file='sample-a',bytes=png(),...overrides}={}) {
  const segment={type:'image',data:{file,summary:'收藏',shareable:true,reaction:true}};
  const raw={self_id:selfId,post_type:'message',message_type:'group',group_id:10,user_id:30,
    message_id:-101,time:epoch/1000,message:[segment],...overrides};
  const body=Buffer.from(JSON.stringify(raw));
  const signature=auth(body),key=imageKey(segment);
  const event=decodeWebhook(body,signature,secret,{selfId,now:epoch});
  const ref=event && {room:event.room,sender:event.sender,upstream:event.upstream,key};
  return {event,ref,input:{body,signature,key,bytes}};
}

function admit(db,{event:e}) {
  db.prepare('INSERT OR IGNORE INTO rooms VALUES(?,?)').run(e.room,e.direct?'private':'group');
  const seq=db.prepare('SELECT count(*)+1 AS seq FROM entries WHERE room=?').get(e.room).seq;
  db.prepare("INSERT INTO entries VALUES(?,?,?,?,?,0,'message','',?,NULL,0,0)")
    .run(e.room,seq,e.upstream,e.at,e.sender,JSON.stringify(e.media));
  db.prepare("INSERT INTO ledger VALUES(?,?,?,'received','saved',NULL,NULL,?)").run(e.key,e.room,e.at,e.at);
}

async function fixture(t,options={}) {
  const directory=await realpath(await mkdtemp(join(tmpdir(),'sd-bridge-')));
  const db=open(':memory:',{create:true});
  t.after(async()=>{db.close();await rm(directory,{recursive:true,force:true});});
  setProperty(db,'policy',{groupAllow:['10','11'],privateAllow:['30']});
  const settings={enabled:true,db,directory,secret,selfId,clock:fixed,...options};
  return {db,directory,settings,bridge:createMediaBridge(settings)};
}

test('media bridge stays inert without explicit enablement and a private directory',async t=>{
  const off=createMediaBridge({directory:'unavailable'});
  assert.equal(await off.stage(packet().input),false);
  assert.equal(await off.readMedia(packet().ref),null);
  assert.equal(await off.prune(),0);
  const {settings,directory}=await fixture(t);
  for (const dir of ['.','relative','https://invalid.invalid/media']) {
    assert.throws(()=>createMediaBridge({...settings,directory:dir}),/Private/);
  }
  assert.throws(()=>createMediaBridge({...settings,concurrency:0}));
  assert.throws(()=>createMediaBridge({...settings,secret:''}));
  if (process.getuid) {
    await chmod(directory,0o750);
    assert.throws(()=>createMediaBridge(settings),/Private/);
    await chmod(directory,0o700);
  }
});

test('only the signed, admitted image is returned and no filename from chat becomes a path',async t=>{
  const {db,settings,bridge,directory}=await fixture(t);
  const p=packet({file:'../../sample?https://example.invalid/image'});
  const producer=createMediaBridge({...settings,db:undefined});
  assert.ok(await producer.stage(p.input));
  const entries=await readdir(directory);
  assert.equal(entries.length,1);
  assert.ok(!entries[0].includes('sample'));
  const staged=await readFile(join(directory,entries[0]));
  assert.ok(!staged.includes(p.input.body));
  assert.equal(await bridge.readMedia(p.ref),null);
  admit(db,p);
  assert.equal(await producer.readMedia(p.ref),null);
  for (const bad of [{room:'group:11'},{sender:'31'},{upstream:'-102'},{key:digest('another')},{key:'../data'}]) {
    assert.equal(await bridge.readMedia({...p.ref,...bad}),null);
  }
  assert.deepEqual(await bridge.readMedia(p.ref),{bytes:p.input.bytes,mimeType:'image/png'});
  assert.equal(await bridge.readMedia(p.ref),null);
  assert.equal(await producer.stage(p.input),false);
  assert.equal((await readdir(directory)).filter(n=>n.endsWith('.img')).length,0);
});

test('media refuses tampered, expired, self, anonymous, flash and unrelated event data',async t=>{
  const {bridge,directory}=await fixture(t);
  const {input}=packet();
  for (const bad of [{...input,key:digest('other')},{...input,signature:auth(Buffer.from('wrong'))},
    {...input,body:Buffer.alloc(1024*1024+1)},packet({time:epoch/1000-121}).input,
    packet({self_id:201}).input,packet({user_id:selfId}).input,packet({anonymous:true}).input,
    packet({group_id:12}).input,packet({message:[{type:'image',data:{file:'sample-a',type:'flash'}}]}).input,
    packet({message:[{type:'text',data:{text:'[CQ:image,file=sample-a]'}}]}).input]) {
    assert.equal(await bridge.stage(bad),false);
  }
  assert.deepEqual(await readdir(directory),[]);
});

test('media requires a recent non-legacy visible image, current policy and admission',async t=>{
  const {db,bridge}=await fixture(t);
  const p=packet();
  admit(db,p);
  assert.ok(await bridge.stage(p.input));
  for (const [column,value] of [['legacy',1],['mine',1],['kind','other'],['media','[]'],['happened',epoch-121000]]) {
    const previous=db.prepare('SELECT '+column+' AS value FROM entries').get().value;
    db.prepare('UPDATE entries SET '+column+'=?').run(value);
    assert.equal(await bridge.readMedia(p.ref),null);
    db.prepare('UPDATE entries SET '+column+'=?').run(previous);
  }
  db.exec("UPDATE ledger SET state='stopped'");
  assert.equal(await bridge.readMedia(p.ref),null);
  db.exec("UPDATE ledger SET state='received'");
  db.prepare('INSERT INTO exclusions VALUES(?,?)').run(epoch-1,epoch);
  assert.equal(await bridge.readMedia(p.ref),null);
  db.exec('DELETE FROM exclusions');
  setProperty(db,'policy',{groupAllow:['10'],blocked:['30']});
  assert.equal(await bridge.readMedia(p.ref),null);
  setProperty(db,'policy',{groupAllow:['10']});
  assert.ok(await bridge.readMedia(p.ref));
});

test('media stage deduplicates and consumers cannot claim twice, including a second process instance',async t=>{
  const {db,bridge,settings}=await fixture(t);
  const p=packet();
  admit(db,p);
  const other=createMediaBridge(settings);
  const staged=await Promise.all([bridge.stage(p.input),bridge.stage(p.input),other.stage(p.input)]);
  assert.equal(staged.filter(Boolean).length,1);
  const results=await Promise.all([bridge.readMedia(p.ref),bridge.readMedia(p.ref),other.readMedia(p.ref)]);
  assert.equal(results.filter(Boolean).length,1);
  assert.deepEqual(results.find(Boolean).bytes,p.input.bytes);
});

test('media honors the concurrency bound and cancellation without late results',async t=>{
  const {db,bridge}=await fixture(t,{concurrency:1});
  const a=packet(),b=packet({message_id:-102});
  admit(db,a);admit(db,b);
  const first=bridge.stage(a.input);
  assert.equal(await bridge.stage(b.input),false);
  assert.equal(await first,true);
  assert.equal(await bridge.stage(b.input),true);
  assert.equal(await bridge.readMedia(b.ref,{signal:AbortSignal.abort()}),null);
  const abort=new AbortController();
  const reading=bridge.readMedia(a.ref,{signal:abort.signal});
  assert.equal(await bridge.readMedia(b.ref),null);
  abort.abort();
  assert.equal(await reading,null);
  assert.ok(await bridge.readMedia(b.ref));
});

test('media recall purges all image variants in the original room and blocks in-flight reads',async t=>{
  const {db,bridge,directory}=await fixture(t);
  const first=packet(),second=packet({file:'sample-b'}),other=packet({group_id:11});
  admit(db,first);admit(db,other);
  for (const p of [first,second,other]) assert.equal(await bridge.stage(p.input),true);
  const active=bridge.readMedia(first.ref);
  await bridge.recall(first.ref);
  assert.equal(await active,null);
  assert.equal(await bridge.stage(first.input),false);
  assert.equal(await bridge.readMedia(second.ref),null);
  assert.equal((await readdir(directory)).filter(n=>n.endsWith('.img')).length,1);
  assert.ok(await bridge.readMedia(other.ref));
});

test('media checks persistent recall while the local review is running and prunes unseen retractions',async t=>{
  const {db,bridge,directory}=await fixture(t,{approveSticker:ref=>{
    db.prepare('INSERT INTO retractions VALUES(?,?,?)').run(ref.room,ref.upstream,epoch);
    return {...ref,reaction:true,shareable:true,description:'惊讶'};
  }});
  const a=packet(),b=packet({message_id:-102});
  admit(db,a);admit(db,b);
  assert.ok(await bridge.stage(a.input));
  assert.ok(await bridge.stage(b.input));
  assert.equal(await bridge.readMedia(a.ref),null);
  db.prepare('INSERT INTO retractions VALUES(?,?,?)').run(b.ref.room,b.ref.upstream,epoch);
  assert.equal(await bridge.readMedia(b.ref),null);
  assert.ok(await bridge.prune());
  assert.deepEqual(await readdir(directory),[]);
});

test('media expires after two minutes and pruning leaves unrelated files alone',async t=>{
  let time=epoch;
  const {db,bridge,directory}=await fixture(t,{clock:()=>time});
  const p=packet();
  admit(db,p);
  assert.ok(await bridge.stage(p.input));
  await writeFile(join(directory,'unrelated'),'synthetic');
  time+=120_001;
  assert.equal(await bridge.readMedia(p.ref),null);
  assert.equal(await bridge.prune(),1);
  assert.deepEqual(await readdir(directory),['unrelated']);
  assert.equal(await bridge.prune(),0);
});

test('media rejects oversize, excessive pixels, animation, invalid containers and modified bytes',async t=>{
  const {db,bridge,directory}=await fixture(t);
  const p=packet();
  admit(db,p);
  const broken=png();
  broken[30]^=1;
  for (const bytes of [Buffer.alloc(3*1024*1024+1),png(0),png(8193),png(6000,6000),broken,
    Buffer.concat([png(),Buffer.from('x')]),Buffer.from('GIF89a'.repeat(20)),
    Buffer.from('ffd8ffc00000'.repeat(5),'hex'),Buffer.from('RIFFxxxxWEBP'.repeat(4))]) {
    assert.equal(await bridge.stage({...p.input,bytes}),false);
  }
  assert.ok(await bridge.stage(p.input));
  const path=join(directory,(await readdir(directory))[0]);
  const envelope=await readFile(path);
  envelope[0]^=1;
  await writeFile(path,envelope);
  assert.equal(await bridge.readMedia(p.ref),null);
});

test('media refuses indirection through hard links or symbolic links',async t=>{
  const {db,bridge,directory}=await fixture(t);
  const p=packet();
  admit(db,p);
  assert.ok(await bridge.stage(p.input));
  const file=join(directory,(await readdir(directory))[0]);
  const other=join(directory,'other');
  await link(file,other);
  assert.equal(await bridge.readMedia(p.ref),null);
  await unlink(file);
  if (process.platform!=='win32') {
    await symlink(other,file);
    assert.equal(await bridge.readMedia(p.ref),null);
    assert.equal(await bridge.stage(p.input),false);
  }
  await bridge.recall(p.ref);
  assert.ok((await readFile(other)).length>0);
});

test('media sticker collection requires trusted event and exact content digests and never applies to private chat',async t=>{
  const approved=new Map();
  const {db,bridge}=await fixture(t,{approveSticker:ref=>approved.get(ref.eventDigest)});
  const base=packet({message_id:1});
  const grant={eventDigest:digest(base.input.body),sha256:digest(base.input.bytes),shareable:true,reaction:true,
    description:'吃惊',tags:['惊讶']};
  approved.set(grant.eventDigest,grant);
  admit(db,base);
  assert.ok(await bridge.stage(base.input));
  assert.deepEqual((await bridge.readMedia(base.ref)).sticker,{description:'吃惊',tags:['惊讶'],reaction:true,shareable:true});
  let i=1;
  for (const change of [null,{eventDigest:grant.eventDigest},{sha256:digest('other')},
    {reaction:false},{shareable:false},{description:null},{private:true}]) {
    const p=packet({message_id:++i,message_type:change?.private?'private':'group'});
    const eventDigest=digest(p.input.body);
    if (change) approved.set(eventDigest,{...grant,eventDigest,...change});
    admit(db,p);
    assert.ok(await bridge.stage(p.input));
    const result=await bridge.readMedia(p.ref);
    assert.equal(result.mimeType,'image/png');
    assert.equal(result.sticker,undefined);
  }
});

test('media recognizes bounded static JPEG and WebP structures, with no external decoder',async t=>{
  const {db,bridge}=await fixture(t);
  const jpeg=Buffer.from('ffd8ffc0000b080001000101011100ffda0008010100003f0000ffd9','hex');
  const webp=Buffer.from('5249464612000000574542505650384c060000002f0000000000','hex');
  let seq=1;
  for (const [bytes,mimeType] of [[jpeg,'image/jpeg'],[webp,'image/webp']]) {
    const p=packet({bytes,message_id:seq++});
    admit(db,p);
    assert.ok(await bridge.stage(p.input));
    assert.deepEqual(await bridge.readMedia(p.ref),{mimeType,bytes});
  }
  jpeg.writeUInt16BE(9500,7);
  webp.writeUInt32LE(8192,21);
  for (const bytes of [jpeg,webp]) assert.equal(await bridge.stage(packet({bytes}).input),false);
});

test('media bounds queue occupancy and frees capacity after a successful read',async t=>{
  const {db,bridge}=await fixture(t);
  const head=packet({message_id:1});
  admit(db,head);
  for (let i=1;i<=32;i++) assert.ok(await bridge.stage(packet({message_id:i}).input));
  const next=packet({message_id:33});
  assert.equal(await bridge.stage(next.input),false);
  assert.ok(await bridge.readMedia(head.ref));
  assert.ok(await bridge.stage(next.input));
});

test('media cannot swap otherwise valid authenticated files between two signed events',async t=>{
  const {db,bridge,directory}=await fixture(t);
  const a=packet(),b=packet({message_id:3});
  admit(db,a);admit(db,b);
  assert.ok(await bridge.stage(a.input));
  assert.ok(await bridge.stage(b.input));
  const [one,two]=(await readdir(directory)).map(n=>join(directory,n));
  const first=await readFile(one);
  await writeFile(one,await readFile(two));
  await writeFile(two,first);
  assert.equal(await bridge.readMedia(a.ref),null);
  assert.equal(await bridge.readMedia(b.ref),null);
});

test('media offline demo admits two approved group sightings through the engine and purges on recall',async t=>{
  const reviews=new Map();
  const {db,bridge}=await fixture(t,{approveSticker:r=>reviews.get(r.eventDigest)});
  setProperty(db,'policy',{groupAllow:['10'],owner:'90',wake:0,collect:true,minSightings:2});
  setProperty(db,'persona',{role:'test'});
  let calls=0;
  const forbidden=()=>{calls++;throw Error('unexpected outbound call');};
  const engine=createEngine({db,selfId,readMedia:bridge.readMedia,clock:fixed,ports:{generate:forbidden,send:forbidden}});
  t.after(()=>engine.close());
  for (const message_id of [1,2,3]) {
    const {event,input}=packet({message_id});
    const eventDigest=digest(input.body);
    if (message_id!==1) reviews.set(eventDigest,{eventDigest,sha256:digest(input.bytes),
      description:'惊讶',tags:['惊喜'],shareable:true,reaction:true});
    assert.ok(await bridge.stage(input));
    assert.equal((await engine.accept(event)).reason,'listen');
    assert.equal(db.prepare('SELECT count(*) AS n FROM sightings').get().n,message_id-1);
  }
  assert.equal(db.prepare("SELECT count(*) AS n FROM clip_store WHERE kind='sticker'").get().n,1);
  const recall=packet({message_id:3,post_type:'notice',notice_type:'group_recall'}).event;
  assert.equal((await engine.accept(recall)).reason,'recalled');
  await bridge.recall(recall);
  assert.equal(db.prepare('SELECT hidden FROM stickers').get().hidden,1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM clip_store').get().n,0);
  assert.equal(calls,0);
});
