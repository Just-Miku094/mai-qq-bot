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
import { auditStickerVault } from '../tools/sticker-vault.mjs';
import { favouriteType } from '../tools/favourite-format.mjs';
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
  const manifest={format:1,account:digest(account),checkedAt:now,items};
  function seal(m=manifest){
    const raw=JSON.stringify(m);
    writeFileSync(join(directory,'index.json'),raw,{mode:0o600});
    return {directory,pin:digest(raw)};
  }
  const options=seal();
  const args={folder:f.out,target:join(base,'workspace'),selfId:account,now};
  const approve=(approved,opts=options)=>prepareWorkspace({...args,stickerVault:{...opts,approved}});
  return {base,report,files,rows,items,manifest,seal,options,args,approve,audit:opts=>auditStickerVault(f.out,opts??options)};
}

test('detached inventory exercises verified bytes, with no account, clips or delivery recovery in the snapshot',async t=>{
  const f=await sample(t,{self:'self',unresolved:true});
  assert.deepEqual(f.audit(),{visible:7,hidden:1,unmatched:1,verified:6,oversize:1,invalid:1,unedited:1,restricted:1,
    eligible:2,formats:{gif:1,png:1,jpeg:0,webp:0}});
  assert.throws(()=>f.approve([f.items[0].hash]),/unresolved/);
  assert.equal(f.report.totals.ackRequired,1);
  assert.equal(f.report.readiness.stickerFiles,0);
  assert.deepEqual(verify(f.args.folder),f.report);
  assert.doesNotMatch(JSON.stringify(f.audit()),/10987|[a-f0-9]{32}|开心/);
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
    assert.throws(()=>f.approve([first],f.seal({...f.manifest,checkedAt})),/vault/);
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

test('pinned bytes, exact schema, original identity, file sizes and the legacy resource digest must agree',async t=>{
  const f=await sample(t),orig=f.items[0];
  assert.throws(()=>f.audit({...f.options,pin:digest('bad')}),/vault/);
  for(const patch of [{key:f.items[1].key},{hash:f.items[1].hash},{hash:'../x'},{edited:1},{size:orig.size+1},
    {size:4*1024*1024+1},{path:'external'},{key:digest(f.rows[6].id)}]) {
    assert.throws(()=>f.audit(f.seal({...f.manifest,items:[{...orig,...patch},...f.items.slice(1)]})),/vault/);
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
  for(const bad of [heavy,gif(513),Buffer.concat([bytes,Buffer.of(0)]),Buffer.alloc(MAX_BYTES+1),{},null])
    assert.equal(favouriteType(bad),null);
});
