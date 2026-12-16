// Synthetic adapter contract. Nothing here comes from a live account.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DAY,HOUR } from '../src/foundation.mjs';

export function buildExample(folder,now=Date.now()) {
  const data=join(folder,'input');
  const life=join(folder,'cabin');
  function save(p,obj) {
    mkdirSync(dirname(p),{recursive:true});
    writeFileSync(p, JSON.stringify(obj));
  }
  function create(name,schema) {
    const file=join(data,name+'.sqlite');
    mkdirSync(dirname(file),{recursive:true});
    const db=new DatabaseSync(file);
    try {db.exec(schema);} catch(e){db.close();throw e;}
    return db;
  }
  const cfg={persona:{botName:'02',roleText:'记录散步时见到的风景。',customRules:'根据对话选择简短自然的回答。'},
    api:{model:'demo',apiKey:'never-include-this'},admin:{ownerUin:'101'},
    onebot:{accessToken:'never-include-this'},server:{token:'never-include-this'},allow:{groups:['11'],private:['101']},
    allowAllWhenEmpty:false,store:{randomPercent:32},humanize:{actions:{voiceCooldownMs:90000}},
    tts:{enabled:true,maxPerHour:80,maxPerHourPerChat:24,format:'mp3',model:'demo',voice:'never-include-this'},
    sticker:{enabled:true,collectEnabled:true,autoCollect:true,maxCollectPerHour:3,maxCollectPerHourPerChat:1,
      maxCollectPerDay:6,autoCollectMinSeen:2}};
  const json=(name,value)=>save(join(data,name+'.json'),value);
  json('config',cfg);
  json('history-exclusions',{intervals:[{afterExclusiveMs:now-DAY*3,throughInclusiveMs:now-DAY*3+HOUR}]});
  json('stickers',Array.from({length:35},(_,i)=>({id:'s'+i,resId:'r'+i,desc:'测试表情 '+i,
    srcKey:'k'+i,tags:['示例'],hidden:i%8===0,createdAt:new Date(now-i*HOUR).toISOString()})));
  json('sticker-sightings',{items:{k1:{n:4}}});
  json('decision-log',{items:[{at:now-3000,chatKey:'group:11',shouldRespond:true,tier:'mention'}]});
  save(join(life,'state.json'),{energy:74,hunger:40,mood:87,cleanliness:80,events:[],activity:'desk',updatedAt:now});
  json('memory/people/101',{userId:'101',impressions:[{createdAt:now-16,content:'喜欢海风',sourceChatKeys:['group:11']}]});
  const chat=create('messages',`CREATE TABLE chats(chat_key TEXT);INSERT INTO chats VALUES ('group:11'),('private:101');
  CREATE TABLE messages(chat_key TEXT,id INTEGER,mid TEXT,ts INTEGER,sender_id TEXT,self INTEGER,
    event_kind TEXT,text TEXT,media TEXT,reply TEXT);
  CREATE TABLE runs(id TEXT,state TEXT,expires_at INTEGER);
  CREATE TABLE effects(id TEXT,kind TEXT,state TEXT,created_at INTEGER,settled_at INTEGER);
  CREATE TABLE outbox(id TEXT,state TEXT,created_at INTEGER); INSERT INTO outbox VALUES ('old','failed',1);
  CREATE TABLE conversation_threads(chat_key TEXT,state TEXT,topic TEXT,updated_at INTEGER);
  CREATE TABLE thread_checkpoints(id TEXT,chat_key TEXT,version INTEGER,created_at INTEGER);`);
  const insert=chat.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?,?,?,?,?)');
  chat.exec('BEGIN');
  let seq=0;
  for (let j=0;j<7;j++) for(let i=0;i<[31,45,57,67,30,42,68][j];i++){
    const mine=+(i%5===0);
    insert.run(i%3?'group:11':'private:101',++seq,String(seq),now-j*DAY-i*10_000,mine?'102':'101',mine,
      'message','example-secret-body',i%5===0?'[{"kind":"audio"}]':i%3===1?'[{"kind":"image","url":"never-include-this"}]':'[]',null);
  }
  insert.run('group:11',++seq,String(seq),now-DAY*3+4000,'101',0,'message','excluded-example','[]',null);
  insert.run('group:11',++seq,String(seq),now-30,'101',0,'recalled','recalled-example','[]',null);
  chat.exec('COMMIT');chat.close();
  const living=create('living-memory/living-memory',`
    CREATE TABLE memories(id TEXT,scope_key TEXT,type TEXT,summary TEXT,content TEXT,tags_json TEXT,
      importance REAL,created_at INTEGER,updated_at INTEGER,expires_at INTEGER,source_json TEXT,status TEXT);
    CREATE TABLE memory_versions(memory_id TEXT,version INTEGER,created_at INTEGER,snapshot_json TEXT);
    CREATE TABLE turns(id TEXT,scope_key TEXT,created_at INTEGER);
    INSERT INTO turns VALUES ('untrusted','group:11',${now-3*DAY+30000});`);
  const stmt=living.prepare('INSERT INTO memories VALUES(?,?,?,?,?,?,?,?,?,?,?,?)');
  for(let i=0;i<42;i++){
    stmt.run(String(i),'group:11',['episode','preference','project','fact'][i%4],'示例标题','示例记忆 '+i,'[]',0.5,
      now-i*2000,now-i*1000,null,i===0?'{"turnIds":["untrusted"]}':'{}',i===2?'archived':'active');
  }
  living.close();
  create('memory/search',"CREATE TABLE memory_fts(user_id TEXT,content TEXT,kind TEXT); INSERT INTO memory_fts VALUES ('101','喜欢海风','impression')").close();
  const people=create('identity-pilot',`
    CREATE TABLE people(uin TEXT,primary_name TEXT,profile_json TEXT,first_seen_at INTEGER,last_seen_at INTEGER,
      message_count INTEGER,is_friend INTEGER);
    CREATE TABLE identity_asset_overrides(uin TEXT,primary_name TEXT,profile_json TEXT,is_friend INTEGER,deleted INTEGER,updated_at INTEGER);
    CREATE TABLE identity_aliases(chat_key TEXT,uin TEXT,alias TEXT,last_seen_at INTEGER);
    CREATE TABLE identity_sources(chat_key TEXT,uin TEXT,message_count INTEGER,last_seen_at INTEGER);
    CREATE TABLE incoming_friend_requests(id TEXT,status TEXT,created_at INTEGER);`);
  for(let i=1;i<=60;i++){
    people.prepare('INSERT INTO people VALUES(?,?,?,?,?,?,?)').run(String(i+100),'测试名 '+i,'{}',now-DAY,now,i*i%85,+(i%4===0));
    people.prepare('INSERT INTO identity_sources VALUES(?,?,?,?)').run('group:11',String(i+100),i,now);
  }
  people.close();
  create('relationship-pilot','CREATE TABLE relationship_states(uin TEXT,familiarity REAL,affinity REAL,friction REAL,message_count INTEGER,active_days INTEGER,last_interaction_at INTEGER)').close();
  create('incident-pilot','CREATE TABLE incidents(id TEXT,category TEXT,severity TEXT,state TEXT,count INT,first_at INT,last_at INT)').close();
  const fish=create('fish-voice','CREATE TABLE budget(state TEXT)');
  fish.prepare('INSERT INTO budget VALUES(?)').run(JSON.stringify({times:[now-1000],blocked:0}));fish.close();
  return {source:data,life,at:now,out:join(folder,'snapshot'),seq};
}
