import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync,rmSync,mkdirSync,readFileSync,writeFileSync,readdirSync,realpathSync,
  chmodSync,symlinkSync,linkSync,unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildExample } from '../fixtures/source.mjs';
import { png } from '../fixtures/pixel.mjs';
import { digest,HOUR } from '../src/foundation.mjs';
import { open,size } from '../src/storage.mjs';
import { importStickerBytes,stickerFor } from '../src/library.mjs';
import { imageType,MAX_BYTES } from '../src/bridge/formats.mjs';
import { outboundSegment } from '../src/ports/media.mjs';
import { prepareWorkspace } from '../tools/workspace.mjs';
import { auditStickerVault,restoreApprovedStickers,approvedBatch } from '../tools/sticker-vault.mjs';
import { favouriteType } from '../tools/favourite-format.mjs';
import { favouriteVisibility,stickerLabel } from '../tools/favourite-visibility.mjs';
import { verify } from '../tools/verify.mjs';
import { migrate } from '../tools/migrate.mjs';

const account='10987',now=1_900_000_000_000;
const gifHeader=Buffer.from('47494638396101000100800000000000ffffff','hex');
const frame=Buffer.from('21f90400010000002c0000000001000100000202440100','hex');
const loop=Buffer.from('21ff0b4e45545343415045322e300301000000','hex');
const gif=(n=2)=>Buffer.concat([gifHeader,loop,...Array(n).fill(frame),Buffer.of(59)]);
const token=(bytes,who=account)=>who+'_0_0_0_'+createHash('md5').update(bytes).digest('hex').toUpperCase()+'_0_0';

async function sample(t,{self=account,unresolved=false,hide=false}={}) {
  const base=realpathSync(mkdtempSync(join(tmpdir(),'private-stickers-')));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const f=buildExample(base,now);
  const source=new DatabaseSync(join(f.source,'messages.sqlite'));
  try {
    source.prepare('UPDATE messages SET sender_id=? WHERE self=1').run(self);
    if(unresolved)source.exec("UPDATE outbox SET state='unknown'");
  } finally {source.close();}
  const directory=join(base,'collection');
  mkdirSync(directory,{mode:0o700});
  const files=[gif(),png(),png(1,1,11),png(1,1,44),gif().subarray(0,-1),Buffer.alloc(MAX_BYTES+1)];
  const rows=[...files,png(1,1,55),png(1,1,66)].map((b,i)=>({
    id:token(b),resId:token(b),hidden:i===6 || (hide&&i===0),desc:'开心',
    tags:[i===3?'验\u200b证码':'微笑'],createdAt:new Date(now-i*HOUR).toISOString()
  }));
  writeFileSync(join(f.source,'stickers.json'),JSON.stringify(rows));
  const report=await migrate(f);
  const items=files.map((bytes,i)=>{
    const hash=digest(bytes);
    writeFileSync(join(directory,hash),bytes,{mode:0o600});
    return {key:digest(rows[i].id),hash,size:bytes.length,edited:i!==2};
  });
  const manifest={format:1,account:digest(account),checkedAt:now-HOUR,items};
  const visibility={format:1,account:digest(account),checkedAt:now,
    items:items.map(({key,edited},i)=>({key,edited,label:stickerLabel(rows[i])}))};
  function seal(m=manifest){
    const raw=JSON.stringify(m);
    writeFileSync(join(directory,'index.json'),raw,{mode:0o600});
    return {directory,pin:digest(raw),visibility};
  }
  const options=seal();
  const args={folder:f.out,target:join(base,'workspace'),selfId:account,now};
  const approve=(approved,opts=options)=>prepareWorkspace({...args,stickerVault:{...opts,approved}});
  return {base,report,files,rows,items,manifest,seal,options,args,approve,audit:opts=>auditStickerVault(f.out,opts??options,now)};
}

test('detached inventory exercises verified bytes, with no account, clips or delivery recovery in the snapshot',async t=>{
  const f=await sample(t,{self:'self',unresolved:true});
  assert.deepEqual(f.audit(),{visible:7,hidden:1,unmatched:1,withdrawn:0,verified:6,oversize:1,invalid:1,unedited:1,restricted:1,
    eligible:2,formats:{gif:1,png:1,jpeg:0,webp:0}});
  assert.throws(()=>f.approve([f.items[0].hash]),/unresolved/);
  assert.equal(f.report.totals.ackRequired,1);
  assert.equal(f.report.readiness.stickerFiles,0);
  assert.deepEqual(verify(f.args.folder),f.report);
  assert.doesNotMatch(JSON.stringify(f.audit()),/10987|[a-f0-9]{32}|开心/);
});

test('explicit batch permission covers only currently verified originals for the bound account',async t=>{
  const f=await sample(t);
  const approve=patch=>approvedBatch(f.args.folder,f.options,{selfId:account,now,confirmed:true,...patch});
  for(const patch of [{confirmed:1},{confirmed:false},{selfId:'10988'},{now:now+HOUR}]){
    assert.throws(()=>approve(patch));
  }
  const list=approve();
  assert.deepEqual(list,f.items.slice(0,2).map(i=>i.hash));
  const db=open(f.approve(list));
  try{assert.equal(size(db,'SELECT count(*) FROM clip_store'),2);}finally{db.close();}
});
test('only approved originals are copied, usable via the existing image port and revocable immediately',async t=>{
  const f=await sample(t);
  const file=f.approve([f.items[0].hash]);
  const db=open(file);
  try {
    const key=f.rows[0].id;
    assert.deepEqual(stickerFor(db,key),{mimeType:'image/gif',bytes:f.files[0]});
    const image=await outboundSegment({sticker:key},k=>stickerFor(db,k));
    assert.equal(image.type,'image');
    assert.equal(image.data.file,'base64://'+f.files[0].toString('base64'));
    assert.equal(stickerFor(db,f.rows[1].id),null);
    assert.equal(size(db,'SELECT count(*) FROM clip_store'),1);
    db.prepare('UPDATE stickers SET hidden=1 WHERE token=?').run(key);
    assert.equal(stickerFor(db,key),null);
    assert.throws(()=>importStickerBytes(db,key,{mimeType:'image/png',bytes:png()}),/unavailable/);
    assert.equal(size(db,'SELECT count(*) FROM ledger'),0);
  } finally {db.close();}
  assert.deepEqual(verify(f.args.folder),f.report);
});

test('missing consent, accidental approvals, old receipts and disconnected workspaces cannot install a partial collection',async t=>{
  const f=await sample(t),first=f.items[0].hash;
  for (const choice of [undefined,[],[first,first],[first,digest('unknown')],...f.items.slice(2).map(x=>[first,x.hash])]) {
    assert.throws(()=>f.approve(choice),/vault/);
  }
  assert.throws(()=>prepareWorkspace({...f.args,selfId:undefined,offline:true,stickerVault:f.options}),/Offline/);
  assert.throws(()=>prepareWorkspace({...f.args,now:now+HOUR,stickerVault:{...f.options,approved:[first]}}),/vault/);
  for (const checkedAt of [now+1,now-HOUR]){
    assert.throws(()=>f.approve([first],{...f.options,visibility:{...f.options.visibility,checkedAt}}),/vault/);
  }
  assert.equal(readdirSync(f.base).filter(n=>n.startsWith('.working-')||n==='workspace').length,0);
  assert.deepEqual(verify(f.args.folder),f.report);
});

test('a stale visible item, different historical sender or logged-in account rejects the entire attachment',async t=>{
  for (const option of [{hide:true},{self:'10988'}]) {
    const f=await sample(t,option);
    assert.throws(()=>f.audit(),/vault/);
  }
  const f=await sample(t,{self:'self'});
  assert.throws(()=>f.approve([f.items[0].hash],f.seal({...f.manifest,account:digest('10988')})),/vault/);
  assert.throws(()=>prepareWorkspace({...f.args,selfId:'10988',stickerVault:{...f.options,approved:[f.items[0].hash]}}),/vault/);
});

test('new membership excludes withdrawn favourites before any byte read and rejects old approvals',async t=>{
  const f=await sample(t);
  const {visibility,directory}=f.options;
  const fresh={...f.options,visibility:{...visibility,items:visibility.items.slice(1)}};
  // The listed file still exists, but must never be consumed after withdrawal.
  writeFileSync(join(directory,f.items[0].hash),'withdrawn');
  const report=f.audit(fresh);
  assert.deepEqual([report.verified,report.withdrawn,report.unmatched,report.eligible],[5,1,2,1]);
  assert.throws(()=>f.approve([f.items[1].hash,f.items[0].hash],fresh),/vault/);
  assert.equal(f.audit({...fresh,visibility:{...visibility,items:[]}}).eligible,0);
  const db=open(f.approve([f.items[1].hash],fresh));
  try{
    assert.equal(stickerFor(db,f.rows[0].id),null);
    assert.deepEqual(stickerFor(db,f.rows[1].id).bytes,f.files[1]);
  } finally {db.close();}
});

test('visibility is independently required, time bounded, account specific and unable to upgrade edit status',async t=>{
  const f=await sample(t);
  const {visibility}=f.options;
  const {items}=visibility;
  for(const proof of [null,undefined,{},...[
    {account:digest('10988')},{format:2},{checkedAt:now+1},{checkedAt:now-HOUR/4-1},
    {items:[items[0],items[0]]},{items:[{...items[0],edited:'yes'}]},{items:[{...items[0],label:digest('stale')}]},
    {items:[{...items[0],key:'../bad'}]},{items:[{...items[0],url:'x'}]}
  ].map(x=>({...visibility,...x}))]){
    assert.throws(()=>f.audit({...f.options,visibility:proof}),/vault/);
  }
  const altered={...f.options,visibility:{...visibility,items:items.map((item,i)=>({...item,edited:i!==0}))}};
  assert.equal(f.audit(altered).unedited,2);
  for(const i of [0,2])assert.throws(()=>f.approve([f.items[i].hash],altered),/vault/);
  assert.throws(()=>f.approve([f.items[0].hash],{...f.options,visibility:{...visibility,checkedAt:now-1}}),/vault/);
  assert.throws(()=>f.audit(f.seal({...f.manifest,checkedAt:now+1})),/vault/);
});

test('fresh list requires exact account, authenticated catalogue and matching protocol references',async t=>{
  const f=await sample(t);
  const catalogue=f.rows.map((row,i)=>({...row,source:'qq',metadataEdited:i!==2,missCount:0,
    url:'https://p.qpic.cn/qq_expression/'+account+'/'+row.id+'/0'}));
  const favourites=catalogue.slice(0,-1).map(r=>({resId:r.id,emoji_id:r.id,md5:r.id.split('_')[4].toLowerCase(),url:r.url}));
  const args={selfId:account,online:true,checkedAt:now,catalogue,favourites};
  const receipt=favouriteVisibility(args);
  assert.deepEqual(receipt,f.options.visibility);
  assert.doesNotMatch(JSON.stringify(receipt),/https|qq_expression|开心|微笑|10987_/);
  assert.equal(f.audit({...f.options,visibility:receipt}).eligible,2);
  const edited=favouriteVisibility({...args,catalogue:catalogue.map((r,i)=>i?r:{...r,localNote:'new'})});
  assert.throws(()=>f.audit({...f.options,visibility:edited}),/vault/);
  assert.equal(favouriteVisibility({...args,selfId:'10988'}).items.length,0);
  for(const patch of [{online:false},{selfId:'unknown'},{favourites:null},{favourites:[...favourites,favourites[0]]},
    {catalogue:[...catalogue,catalogue[0]]},{favourites:Array(501).fill(favourites[0])}]){
    assert.throws(()=>favouriteVisibility({...args,...patch}),/visibility/);
  }
  const url=catalogue[0].url;
  for(const patch of [{url:url+'?x'},{url:url.replace('https:','http:')},{url:url.replace('qpic.cn','qpic.cn.invalid')},
    {url:url+'#x'},{url:'file:///tmp/local'}]){
    const receipt=favouriteVisibility({...args,catalogue:[{...catalogue[0],...patch}],favourites:[{...favourites[0],...patch}]});
    assert.deepEqual(receipt.items,[]);
  }
  for(const patch of [{hidden:true},{hidden:0},{missCount:1},{missCount:'0'},{source:'chat'},{id:'other'}])
    assert.equal(favouriteVisibility({...args,catalogue:[{...catalogue[0],...patch}]}).items.length,0);
  for(const patch of [{md5:'a'.repeat(32)},{md5:null},{emoji_id:'foreign'},{url:url+'?x'}])
    assert.equal(favouriteVisibility({...args,favourites:[{...favourites[0],...patch}]}).items.length,0);
});

test('a failed second insert rolls back both original bindings including the first clip',async t=>{
  const f=await sample(t);
  const db=open(prepareWorkspace(f.args));
  try{
    db.exec("CREATE TEMP TRIGGER refuse_second BEFORE INSERT ON clip_store WHEN (SELECT count(*) FROM clip_store)>0 "+
      "BEGIN SELECT RAISE(ABORT,'simulated full store'); END");
    const approved=f.items.slice(0,2).map(x=>x.hash);
    assert.throws(()=>restoreApprovedStickers(db,{...f.options,approved},account,now),/simulated full store/);
    assert.equal(size(db,'SELECT count(*) FROM clip_store'),0);
    assert.equal(size(db,'SELECT count(*) FROM stickers WHERE token<>resource'),0);
  } finally {db.close();}
});

test('a substituted image cannot be returned, rebound or encoded for sending',async t=>{
  const f=await sample(t);
  const key=f.rows[1].id;
  const db=open(f.approve([f.items[1].hash]));
  try {
    assert.equal(importStickerBytes(db,key,{mimeType:'image/png',bytes:f.files[2]}),false);
    db.prepare("UPDATE clip_store SET data=? WHERE kind='sticker'").run(f.files[2]);
    assert.equal(stickerFor(db,key),null);
    assert.equal(importStickerBytes(db,key,{mimeType:'image/png',bytes:f.files[1]}),false);
    await assert.rejects(outboundSegment({sticker:key},k=>stickerFor(db,k)));
  } finally {db.close();}
});

test('pinned bytes, exact schema, original identity, file sizes and the legacy resource digest must agree',async t=>{
  const f=await sample(t),orig=f.items[0];
  assert.throws(()=>f.audit({...f.options,pin:digest('bad')}),/vault/);
  for(const patch of [{key:f.items[1].key},{hash:f.items[1].hash},{hash:'../x'},{edited:1},{size:orig.size+1},
    {size:4*1024*1024+1},{path:'external'},{key:digest(f.rows[6].id)}]) {
    const options=f.seal({...f.manifest,items:[{...orig,...patch},...f.items.slice(1)]});
    if(patch.key && patch.key!==f.items[1].key)options.visibility={...f.options.visibility,items:[
      ...f.options.visibility.items,{key:patch.key,edited:true,label:stickerLabel(f.rows[6])}
    ]};
    assert.throws(()=>f.audit(options),/vault/);
  }
  const swapped=f.items.map((item,i)=>({...item,key:i<2?f.items[1-i].key:item.key}));
  assert.throws(()=>f.audit(f.seal({...f.manifest,items:swapped})),/vault/);
  f.seal();
  const changed=Buffer.from(f.files[0]);
  changed[15]^=1;
  writeFileSync(join(f.options.directory,orig.hash),changed);
  assert.throws(()=>f.audit(),/vault/);
  assert.throws(()=>f.approve([f.items[1].hash]),/vault/);
  assert.deepEqual(verify(f.args.folder),f.report);
});

test('files must be private, ordinary and single-linked with no unexplained leftovers',async t=>{
  const f=await sample(t);
  const file=join(f.options.directory,f.items[0].hash),other=join(f.base,'copy');
  const stray=join(f.options.directory,'stray');
  writeFileSync(stray,'extra');
  assert.throws(()=>f.audit(),/vault/);
  unlinkSync(stray);
  linkSync(file,other);
  assert.throws(()=>f.audit(),/vault/);
  unlinkSync(other);
  if(process.getuid) {
    chmodSync(file,0o644);
    assert.throws(()=>f.audit(),/vault/);
    chmodSync(file,0o600);
    chmodSync(f.options.directory,0o750);
    assert.throws(()=>f.audit(),/vault/);
    chmodSync(f.options.directory,0o700);
    writeFileSync(other,readFileSync(file),{mode:0o600});
    unlinkSync(file);
    symlinkSync(other,file);
    assert.throws(()=>f.audit(),/vault/);
    const alias=join(f.base,'alias');
    symlinkSync(f.options.directory,alias);
    assert.throws(()=>f.audit({...f.options,directory:alias}),/vault/);
  }
});

test('bounded GIF containers are private to favourites and truncated, oversized or malformed frames stay out',()=>{
  const bytes=gif();
  assert.equal(favouriteType(bytes),'image/gif');
  assert.equal(favouriteType(png()),'image/png');
  assert.equal(imageType(bytes),null);
  for(let i=0;i<bytes.length;i++)assert.equal(favouriteType(bytes.subarray(0,i)),null);
  const at=gifHeader.length+loop.length;
  for (const [pos,val] of [[6,0],[7,40],[11,8],[19,0],[21,55],[at+2,3],[at+3,60],[at+7,1],
    [at+9,1],[at+13,2],[at+17,8],[at+18,9],[at+19,0],[at+19,255]]) {
    const bad=Buffer.from(bytes);
    bad[pos]=val;
    assert.equal(favouriteType(bad),null,'offset '+pos);
  }
  const heavy=gif(30);
  heavy.writeUInt16LE(2000,6);heavy.writeUInt16LE(2000,8);
  const transparency=Buffer.from(bytes);
  transparency[at+3]=1;transparency[at+6]=1;
  assert.equal(favouriteType(transparency),'image/gif');
  transparency[at+6]=2;
  for(const bad of [heavy,transparency,gif(513),Buffer.concat([bytes,Buffer.of(0)]),Buffer.alloc(MAX_BYTES+1),{},null])
    assert.equal(favouriteType(bad),null);
});
