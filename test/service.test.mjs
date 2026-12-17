import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {mkdtempSync,readFileSync,writeFileSync,rmSync,chmodSync,renameSync,realpathSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {buildExample} from '../fixtures/source.mjs';
import {migrate} from '../tools/migrate.mjs';
import {prepareWorkspace} from '../tools/workspace.mjs';
import {fileHash} from '../tools/receipt.mjs';
import {open,size} from '../src/storage.mjs';
import {operatingOverview,verifyImport} from '../src/review.mjs';
import {validateReport} from '../preview/shape.mjs';
import {publishReport,reportFromCopy} from '../tools/operating-report.mjs';
import {advanceHome} from '../src/routine/index.mjs';
import {refreshSearch} from '../src/search.mjs';
import {service} from '../deploy/bot.mjs';

function save(path,data){
  writeFileSync(path,JSON.stringify(data),{mode:0o600});
}
async function fixture(t){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'receiver-')));
  t.after(()=>rmSync(root,{force:true,recursive:true}));
  const src=buildExample(root);
  const report=await migrate(src);
  const time=Math.max(Date.now(),report.at+5000);
  const clock=()=>time;
  const file=prepareWorkspace({folder:src.out,target:join(root,'work'),selfId:'102',now:time});
  const origin=JSON.parse(readFileSync(join(root,'work','origin.json')));
  const cfg={account:'102',agent:'gemini-4-hydrogen',source:origin.source,prepared:origin.prepared,
    ownerAliases:[],eventSocket:{url:'ws://127.0.0.1:4101',token:'sample'},
    onebot:{baseUrl:'http://127.0.0.1:4100',token:'sample'},
    fish:{key:'sample',referenceId:'demo',model:'s3-pro-free'}};
  const permit={enabled:true,source:cfg.source,prepared:cfg.prepared,since:time};
  const config=join(root,'settings.json'),enabled=join(root,'enabled.json');
  save(config,cfg);
  const calls=[];
  const fetchImpl=async(url,options)=>{
    calls.push(url);
    if(!url.startsWith(cfg.onebot.baseUrl+'/'))throw new Error('Blocked');
    assert.equal(options.headers.authorization,'Bearer sample');
    const data=url.endsWith('/get_status')?{online:true,good:true}:{user_id:102};
    return new Response(JSON.stringify({status:'ok',retcode:0,data}),{headers:{'content-type':'application/json'}});
  };
  const ac=new AbortController();
  const run=op=>service(op,root,{fetchImpl,clock,signal:ac.signal});
  return {root,cfg,config,file,permit,enabled,run,calls,ac,clock,src,report};
}

test('operating totals advance independently of frozen evidence without exposing text or an account',async t=>{
  const {root,file,src,report,clock}=await fixture(t);
  const work=join(root,'work'),output=join(root,'overview.json');
  const options={work,folder:src.out,output,now:clock()+3000};
  const before=fileHash(join(src.out,'stardust.sqlite'));
  save(output,report);
  const db=open(file);
  try{
    assert.throws(()=>operatingOverview(db,{at:clock(),prepared:clock(),selfId:'102',source:report}),/read-only/);
    db.prepare("INSERT INTO ledger VALUES('example','private:101',1,'held','sample',NULL,NULL,1)").run();
    db.prepare("INSERT INTO entries VALUES('group:11',90001,'temporary',?,'101',0,'message','private-text','[]',NULL,0,0)").run(clock());
    db.prepare("INSERT INTO notes VALUES('temporary','group:11','101','fact','brief','sensitive-topic','[]',?,?,NULL,'withdrawn',1,'utterance:90001')").run(clock(),clock());
    refreshSearch(db);
    advanceHome(db,{now:clock()+1000});
    assert.throws(()=>verifyImport(db));
  }finally{db.close();}
  const original=fileHash(file);
  const result=reportFromCopy(options);
  assert.equal(result.format,3);
  assert.equal(result.totals.events,report.totals.events+1);
  assert.equal(result.operation.held,1);
  assert.equal(result.state.withdrawn,1);
  assert.deepEqual(result.verification,report.verification);
  assert.equal(result.cabin.at,clock()+1000);
  assert.doesNotMatch(JSON.stringify(result),/private-text|sensitive-topic|group:11|private:101/);
  for(const patch of [{held:2},{sent:2},{voices:1},{extra:'private-text'},{prepared:1}]){
    assert.throws(()=>validateReport({...result,operation:{...result.operation,...patch}}));
  }
  assert.throws(()=>validateReport({...result,integrations:{...result.integrations,send:true}}));
  publishReport(options);
  assert.deepEqual(JSON.parse(readFileSync(output)),JSON.parse(JSON.stringify(result)));
  assert.throws(()=>publishReport(options));
  assert.equal(fileHash(file),original);
  assert.equal(fileHash(join(src.out,'stardust.sqlite')),before);
  save(join(work,'origin.json'),{source:'0'.repeat(64),at:report.at,prepared:clock()});
  assert.throws(()=>publishReport({...options,now:clock()+4000}));
  assert.equal(JSON.parse(readFileSync(output)).at,result.at);
});

test('offline check and HTTP identity probe leave the workspace untouched without subscribing',async t=>{
  const {file,run,calls}=await fixture(t);
  const initial=fileHash(file);
  assert.deepEqual(await run('--check'),{verified:true,speech:true,connected:false});
  assert.deepEqual(calls,[]);
  assert.deepEqual(await run('--probe'),{matched:true,online:true,healthy:true});
  assert.deepEqual(calls.map(p=>p.split('/').pop()),['get_login_info','get_status']);
  await assert.rejects(run('--agent'));
  assert.equal(fileHash(file),initial);
});
test('activation is pinned to one workspace, one account and local protocol routes',async t=>{
  const {cfg,config,root,run,enabled,permit,calls}=await fixture(t);
  await assert.rejects(run('--serve'));
  for(const patch of [{source:'0'.repeat(64)},{prepared:1},{since:permit.since+1},{enabled:1},{extra:1}]){
    save(enabled,{...permit,...patch});
    await assert.rejects(run('--serve'));
  }
  save(enabled,permit);
  save(join(root,'pause'),true);
  await assert.rejects(run('--serve'));
  for(const patch of [{source:'0'.repeat(64)},{prepared:1},{agent:'unknown'},{account:'101'},{fish:null},
    {onebot:{...cfg.onebot,baseUrl:'http://127.0.0.1:3000@test.invalid'}},
    {eventSocket:{...cfg.eventSocket,url:'ws://localhost:3001'}},{extra:'bad'}]){
    save(config,{...cfg,...patch});
    await assert.rejects(run('--check'));
  }
  if(process.platform!=='win32'){
    save(config,cfg);chmodSync(config,0o640);
    await assert.rejects(run('--check'));
  }
  assert.deepEqual(calls,[]);
});
test('a single receiver owns the copy until the permit changes and never resends a pre-crash dispatch',async t=>{
  const {root,cfg,config,enabled,permit,run,file,calls,ac,clock}=await fixture(t);
  const db=open(file);
  db.prepare("INSERT INTO ledger VALUES('before','private:101',1,'dispatching','sample',NULL,NULL,1)").run();
  db.close();
  const server=createServer(),sockets=[];
  server.on('upgrade',(req,socket)=>{
    sockets.push(socket);
    socket.on('error',()=>{});
    const key=createHash('sha1').update(req.headers['sec-websocket-key']+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    const data=Buffer.from(JSON.stringify({post_type:'meta_event',self_id:102,meta_event_type:'lifecycle',
      sub_type:'connect',time:Math.floor(clock()/1000)}));
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: '+key+'\r\n\r\n');
    socket.write(Buffer.concat([Buffer.of(129,data.length),data]));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  cfg.eventSocket.url='ws://127.0.0.1:'+server.address().port;
  save(config,cfg);save(enabled,permit);
  const status=join(root,'work','status.json');
  const task=run('--serve');
  try{
    for(let i=0;i<300&&(!existsSync(status)||JSON.parse(readFileSync(status)).state!=='active');i++){
      await Promise.race([delay(10),task]);
    }
    assert.equal(JSON.parse(readFileSync(status)).state,'active');
    await assert.rejects(run('--serve'),/Another receiver/);
    assert.equal(sockets.length,1);
    save(enabled+'.new',permit);renameSync(enabled+'.new',enabled);
    assert.deepEqual(await task,{stopped:true});
    const result=JSON.parse(readFileSync(status));
    assert.deepEqual(result,{at:clock(),state:'paused',held:1,received:1,sent:0,voices:0});
    const final=open(file,{readOnly:true});
    try{assert.equal(size(final,"SELECT count(*) FROM ledger WHERE state='held'"),1);}
    finally{final.close();}
    assert.equal(calls.filter(url=>/send_|fish|generateContent/.test(url)).length,0);
  }finally{
    ac.abort();
    for(const socket of sockets)socket.destroy();
    server.close();await task;
  }
});
