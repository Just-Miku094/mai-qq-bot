// Private, optional proof for the handover period. This module never receives a
// chat body or a turn payload. Only an existing, unchanged note can be checked.
import { randomBytes,timingSafeEqual } from 'node:crypto';
import { closeSync,constants,fstatSync,fsyncSync,lstatSync,openSync,readFileSync,
  realpathSync,renameSync,unlinkSync,writeFileSync } from 'node:fs';
import { isAbsolute,join,relative,resolve,sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DAY,check,digest,equal,masked,parse,scope,sign } from '../src/foundation.mjs';

const repo=resolve(fileURLToPath(new URL('../',import.meta.url)));
const hash=x=>typeof x==='string'&&/^[0-9a-f]{64}$/u.test(x);
const stamp=x=>Number.isSafeInteger(x)&&x>0;
const label=x=>typeof x==='string'&&x.length<=160&&!!x.trim()&&!/[\p{Cc}\p{Cf}]/u.test(x);
const ensure=ok=>check(ok,'Invalid private retention evidence');
const privateMode=st=>process.platform==='win32'||st.uid===process.getuid()&&!(st.mode&0o077);
const outside=(root,p)=>{const part=relative(root,p);return part==='..'||part.startsWith('..'+sep)||isAbsolute(part);};
const bound=8*1024*1024;

function readFile(path,limit){
  const st=lstatSync(path);
  ensure(st.isFile()&&privateMode(st)&&st.nlink===1&&st.size>0&&st.size<=limit);
  const fd=openSync(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
  try{
    const current=fstatSync(fd);
    ensure(current.ino===st.ino&&current.dev===st.dev&&current.nlink===1&&current.isFile()&&
      privateMode(current)&&current.size===st.size);
    const raw=readFileSync(fd);
    ensure(raw.length===st.size);
    return raw;
  } finally{closeSync(fd);}
}

function writeNew(file,data){
  const fd=openSync(file,'wx',0o600);
  try{
    try{writeFileSync(fd,data);fsyncSync(fd);}finally{closeSync(fd);}
  }catch(error){unlinkSync(file);throw error;}
}
function flush(folder) {
  if(process.platform==='win32')return;
  const fd=openSync(folder,constants.O_RDONLY|constants.O_DIRECTORY);
  try{fsyncSync(fd);}finally{closeSync(fd);}
}
const mac=(key,kind,fields)=>sign(key,JSON.stringify(['handover-v1',kind,fields]));
const encode=(key,at,rows)=>JSON.stringify({version:1,at,rows,tag:mac(key,'seal',[at,rows])})+'\n';
const missing=path=>!lstatSync(path,{throwIfNoEntry:false});

// This is a private sibling of the migration output, never a part of the
// sealed database or the web directory. A lost key does not start a new chain.
export function openRetention(folder,{roots,target,at,initialize=false}){
  ensure(stamp(at)&&typeof folder==='string'&&isAbsolute(folder)&&folder===resolve(folder)&&realpathSync(folder)===folder);
  const dir=lstatSync(folder);
  ensure(dir.isDirectory()&&privateMode(dir)&&outside(repo,folder));
  for(const path of [...roots,target,repo])ensure(outside(path,folder)&&outside(folder,path));
  const lock=join(folder,'retention.lock'),keyFile=join(folder,'retention.key'),proof=join(folder,'retention.receipt');
  const fd=openSync(lock,'wx',0o600);
  const locked=fstatSync(fd);
  const unchanged=()=>{
    const current=lstatSync(folder),held=lstatSync(lock);
    ensure(current.ino===dir.ino&&current.dev===dir.dev&&privateMode(current)&&realpathSync(folder)===folder&&
      held.isFile()&&held.ino===locked.ino&&held.dev===locked.dev&&held.nlink===1&&privateMode(held));
  };
  const close=()=>{try{unchanged();unlinkSync(lock);}finally{closeSync(fd);}};
  let secret;
  try{
    const prior=new Map(),next=new Map();
    let previous;
    if(initialize){
      ensure(missing(keyFile)&&missing(proof));
      secret=randomBytes(32);
    }else{
      secret=readFile(keyFile,32);
      ensure(secret.length===32);
      const bytes=readFile(proof,bound),record=parse(bytes.toString('utf8'));
      ensure(record&&record.version===1&&stamp(record.at)&&record.at<=at&&Array.isArray(record.rows)&&
        record.rows.length<=10000&&hash(record.tag)&&equal(record.tag,mac(secret,'seal',[record.at,record.rows]))&&
        bytes.equals(Buffer.from(encode(secret,record.at,record.rows))));
      for(const pair of record.rows){
        ensure(Array.isArray(pair)&&pair.length===2&&hash(pair[0])&&!prior.has(pair[0])&&Array.isArray(pair[1])&&
          pair[1].length>0&&pair[1].length<=256&&pair[1].every(x=>Array.isArray(x)&&x.length===2&&hash(x[0])&&stamp(x[1])));
        prior.set(pair[0],pair[1]);
      }
      previous=digest(bytes);
    }
    const source=lstatSync(roots[0]);
    const location=[roots[0],String(source.dev),String(source.ino)];
    let verified=0;
    const checkNote=({row,trace,turns,evidence,policy,periods,days,rooms})=>{
      if(!['ok','missing'].includes(trace)||row.status!=='active'||!scope(row.scope_key)||
        !rooms.has(row.scope_key)||!policy.owner||!Number.isSafeInteger(days)||days<1||days>3650)return trace;
      const room=scope(row.scope_key);
      // Explicitly allowed groups only. Private and global notes stay out.
      if(room.kind!=='group'||!policy.groupAllow.includes(room.id)||policy.groupDeny.includes(room.id))return trace;
      const s=parse(row.source_json);
      const ids=s?.turnIds,sessions=s?.sessionIds;
      if(!Array.isArray(ids)||!ids.length||ids.length>256||s.turnCount!==ids.length||new Set(ids).size!==ids.length||
         !ids.every(label)||!Array.isArray(sessions)||!sessions.length||sessions.length>256||
         new Set(sessions).size!==sessions.length||!sessions.every(label)||!label(row.id)||
         !stamp(row.created_at)||!stamp(row.updated_at)||row.created_at>row.updated_at||row.updated_at>at||
         !stamp(s.createdAt)||s.createdAt>row.updated_at||!stamp(row.expires_at)||row.expires_at<=at||
         [row.created_at,row.updated_at,s.createdAt].some(t=>masked(t,periods)))return trace;
      // Bind every imported field, the exact source declaration, room policy,
      // retention period and all exclusions. No raw values are written out.
      const key=mac(secret,'memory',[location,policy.owner,policy.blocked,policy.privateDeny,days,periods,row]);
      const old=prior.get(key);
      const records=[],matchedSessions=new Set();
      let absent=false;
      for(const [i,id] of ids.entries()){
        // Existing archived metadata is checked independently by traceSource.
        // Partial, contradictory or previously unverified sources cannot seed.
        if(evidence.has(id))return trace;
        if(turns.has(id)){
          const t=turns.get(id);
          if(!t||t.scope_key!==room.key||!label(t.session_id)||!sessions.includes(t.session_id)||!stamp(t.created_at)||
             t.created_at>at||t.created_at>row.updated_at+300000||masked(t.created_at,periods))return trace;
          const deadline=t.created_at+days*DAY;
          if(!stamp(deadline)||row.expires_at<=deadline)return trace;
          const token=mac(secret,'turn',[key,i,id,t.scope_key,t.session_id,t.created_at]);
          if(old&&(old[i]?.[0]!==token||old[i][1]!==deadline))return trace;
          matchedSessions.add(t.session_id);
          records.push([token,deadline]);
        }else{
          if(!old?.[i]||at<=old[i][1])return trace;
          records.push(old[i]);absent=true;
        }
      }
      if(absent?trace!=='missing':trace!=='ok'||matchedSessions.size!==sessions.length)return trace;
      ensure(!next.has(key)&&next.size<10000);
      next.set(key,records);
      if(absent)verified++;
      return absent?'corroborated':trace;
    };
    return {
      checkNote,
      reference:()=>verified?previous:null,
      save(){
        unchanged();
        const rows=[...next];
        const data=encode(secret,at,rows);
        ensure(Buffer.byteLength(data)<=bound);
        if(!initialize){
          ensure(equal(digest(readFile(proof,bound)),previous));
          const keyCheck=readFile(keyFile,32);
          try{ensure(keyCheck.length===secret.length&&timingSafeEqual(keyCheck,secret));}
          finally{keyCheck.fill(0);}
        }
        const tmp=join(folder,'.retention-'+randomBytes(16).toString('hex'));
        writeNew(tmp,data);
        let created=false;
        try{
          if(initialize){
            ensure(missing(keyFile)&&missing(proof));
            writeNew(keyFile,secret);created=true;flush(folder);
          }
          renameSync(tmp,proof);
        }catch(error){
          if(created)unlinkSync(keyFile);
          unlinkSync(tmp);throw error;
        }
        flush(folder);
        return {protected:rows.length,corroborated:verified};
      },
      close(){secret.fill(0);close();}
    };
  }catch(error){secret?.fill(0);close();throw error;}
}
