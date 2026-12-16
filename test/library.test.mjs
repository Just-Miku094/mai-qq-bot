import test from 'node:test';
import assert from 'node:assert/strict';
import { open,size } from '../src/storage.mjs';
import { collect,imageFor,saveImage,importStickerBytes,stickerFor,pruneImages } from '../src/library.mjs';
import { DAY,HOUR,digest } from '../src/foundation.mjs';
import { policy } from '../src/policy.mjs';

const epoch=Date.UTC(2026,1,7,3);
const authorized=policy({collect:true,groupAllow:['11','12'],blocked:['109']});
const png=n=>({mimeType:'image/png',bytes:Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452','hex'),Buffer.from('synthetic'+n)])});
const event=(n,patch)=>({kind:'message',at:epoch,key:'key:'+n,upstream:String(n),room:'group:11',
  sender:'103',mine:false,hidden:false,media:[{kind:'image',key:digest('image'+n)}],...patch});
function sample(t) {
  const db=open(':memory:',{create:true});
  t.after(()=>db.close());
  return {db,tryAdd:(i,n,patch={},options=authorized)=>collect(db,options,{
    event:event(n),file:png(i),description:'第 '+i+' 个表情',tags:['晚安','睡觉'],reaction:true,permitted:true,now:epoch,...patch})};
}
test('only shared reactions qualify, ordinary photos and private metadata never add sightings',t=>{
  const w=sample(t);
  for(const patch of [{reaction:false},{permitted:false},{reaction:1},{permitted:'yes'},
    {event:event(1,{room:'private:103'})},{event:event(1,{room:'group:19'})},{event:event(1,{sender:'109'})},
    {event:event(1,{mine:true})},{event:event(1,{hidden:true})},{event:event(1,{media:[{kind:'image'},{kind:'image'}]})},
    {file:{bytes:Buffer.alloc(12),mimeType:'image/png'}}]){
    assert.equal(w.tryAdd(1,1,patch),'ineligible');
  }
  for(const label of ['看这张截图','二维码','私人电话','自拍','号码 123456','https://example.invalid']){
    assert.equal(w.tryAdd(1,1,{description:label}),'private');
    assert.equal(w.tryAdd(1,1,{tags:[label]}),'private');
  }
  w.db.prepare('INSERT INTO exclusions VALUES(?,?)').run(epoch-1,epoch);
  assert.equal(w.tryAdd(1,1),'ineligible');
  assert.equal(size(w.db,'SELECT count(*) FROM sightings'),0);
});
test('collection needs two independent sightings in the same room, rejects replays and honors hidden entries',t=>{
  const {db,tryAdd}=sample(t);
  assert.equal(tryAdd(1,1),'watching');
  assert.equal(tryAdd(1,1,{event:event(1,{key:'reissued'})}),'replayed');
  assert.equal(tryAdd(1,2,{event:event(2,{room:'group:12'})}),'watching');
  assert.equal(tryAdd(1,3),'collected');
  assert.equal(tryAdd(1,4),'known');
  assert.equal(size(db,'SELECT count(*) FROM stickers'),1);
  db.exec('UPDATE stickers SET hidden=1');
  assert.equal(tryAdd(1,5),'known');
  assert.equal(stickerFor(db,digest(png(1).bytes),epoch),null);
  assert.equal(size(db,'SELECT count(*) FROM library_changes'),1);
});
test('room limit, combined hourly limit, near copies and local day boundaries apply in order',t=>{
  const {tryAdd}=sample(t);
  const p={...authorized,collectHour:2,collectDay:3};
  function attempt(i,room,at,description='主题'+i){
    const add=n=>tryAdd(i,n,{description,now:at,event:event(n,{at,room:'group:'+room})},p);
    assert.equal(add(i*2),'watching');
    return add(i*2+1);
  }
  assert.equal(attempt(1,11,epoch),'collected');
  assert.equal(attempt(2,11,epoch+1),'limited');
  assert.equal(attempt(3,12,epoch+1,'主题1'),'similar');
  assert.equal(attempt(4,12,epoch+2),'collected');
  assert.equal(attempt(5,11,epoch+3),'limited');
  assert.equal(attempt(6,11,epoch+HOUR),'collected');
  assert.equal(attempt(7,11,epoch+2*HOUR),'limited');
  assert.equal(attempt(8,11,Date.UTC(2026,1,7,16)),'collected');
});
test('a catalogue ID is insufficient to send; duplicates cannot acquire the same resource',t=>{
  const {db}=sample(t);
  for(const token of ['ab','cd'])db.prepare("INSERT INTO stickers VALUES(?,'opaque','demo','[]',0,0,0,0,0)").run(token);
  assert.equal(stickerFor(db,'ab'),null);
  assert.throws(()=>importStickerBytes(db,'ab',{bytes:Buffer.alloc(5),mimeType:'image/png'}));
  assert.throws(()=>importStickerBytes(db,'missing',png(4)));
  assert.equal(importStickerBytes(db,'ab',png(4)),true);
  assert.deepEqual(stickerFor(db,'ab'),png(4));
  assert.equal(importStickerBytes(db,'cd',png(4)),false);
  assert.equal(stickerFor(db,'cd'),null);
});
test('short-lived photos cannot cross messages, people, or rooms and the cache has a hard cap',t=>{
  const {db}=sample(t);
  const ref=i=>({sender:'101',room:'group:11',upstream:String(i),key:digest('pic')});
  for(let i=1;i<=50;i++)saveImage(db,ref(i),png(i),epoch+i);
  assert.equal(size(db,'SELECT count(*) FROM clip_store'),40);
  assert.equal(imageFor(db,ref(10),epoch+51),null);
  assert.deepEqual(imageFor(db,ref(50),epoch+51),png(50));
  assert.equal(imageFor(db,ref(50),epoch+DAY+50),null);
  assert.equal(pruneImages(db,epoch+DAY+50),40);
  assert.throws(()=>saveImage(db,{...ref(1),room:'private:333'},png(1)));
  assert.throws(()=>saveImage(db,{...ref(1),key:'../x'},png(1)));
});
