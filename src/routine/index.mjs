import { atomic, check, CHINA, DAY, fingerprint, id, parse, scope } from '../foundation.mjs';
import { permitted, policy } from '../policy.mjs';
import { property } from '../storage.mjs';
import { advanceCabin } from '../life/index.mjs';

const HOME = 'routine:home';
const TOLERANCE = 5*60_000;
const TASK = /^reminder:[a-f0-9]{64}:[a-f0-9]{16}$/;
const isTime = n => Number.isSafeInteger(n) && n>=0 && n<8_640_000_000_000_000-DAY;
const plain = (s,cap) => typeof s==='string' && s.length<=2*cap && s.trim() &&
  [...s].length<=cap && !/[\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(s);

// A checksum catches accidental reassignment during a database edit or migration.
function taskFor(room,who,token) {
  return 'reminder:'+token+':'+fingerprint([room,who,token]).slice(0,16);
}

function identity(room,person,key) {
  const who = id(person);
  const where = scope(room);
  check(who && where && (where.kind!=='private' || where.id===who),'Invalid reminder scope');
  check(plain(key,256),'Invalid reminder key');
  return {task:taskFor(room,who,fingerprint([room,who,key])),who};
}

function allowed(p,room,person) {
  // Ordinary chat can be open to everyone. Reminders require explicit access.
  const where = scope(room);
  if (!where || !permitted(p,room,person)) return false;
  return where.kind==='private'
    ? p.owner===person || p.privateAllow.includes(person)
    : p.groupAllow.includes(where.id);
}

function shanghaiDue(due) {
  if (isTime(due)) return due;
  check(typeof due==='string' && /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d(:\d\d)?$/.test(due),
    'Invalid reminder time');
  const local = due.replace(' ','T') + (due.length===16 ? ':00' : '');
  const ms = Date.parse(local+'Z');
  check(isTime(ms-CHINA) && new Date(ms).toISOString().slice(0,19)===local,'Invalid Shanghai date');
  return ms-CHINA;
}

function quietAt(quiet,now) {
  if (typeof quiet==='boolean') return quiet;
  const minute = value => {
    check(typeof value==='string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value),'Invalid quiet window');
    return Number(value.slice(0,2))*60+Number(value.slice(3));
  };
  const from = minute(quiet?.from), to = minute(quiet?.to);
  check(from!==to,'Ambiguous quiet window');
  const current = Math.floor(((now+CHINA)%DAY)/60_000);
  return from<to ? current>=from && current<to : current>=from || current<to;
}

const validText = text => plain(text,500) && !/\[CQ:/i.test(text);

export function planReminder(db,{room,person,key,text,due,now}) {
  const {task,who} = identity(room,person,key);
  check(isTime(now),'Invalid reminder clock');
  return atomic(db,()=>{
    check(allowed(policy(property(db,'policy')),room,who),'Reminder not permitted');
    const prior = db.prepare("SELECT state FROM schedule WHERE task=? AND room=? AND person=? AND kind='reminder'")
      .get(task,room,who);
    if (prior) return {task,state:prior.state,created:false};
    const at = shanghaiDue(due);
    check(at>now,'Reminder must be in the future');
    check(validText(text),'Invalid reminder text');
    db.prepare(`INSERT INTO schedule(task,room,person,kind,due,text,state)
      VALUES(?,?,?,'reminder',?,?,'pending')`).run(task,room,who,at,text.trim().normalize('NFC'));
    return {task,state:'pending',created:true};
  });
}

export function cancelReminder(db,{room,person,key}) {
  const {task,who} = identity(room,person,key);
  // Permit cancellation even after access to the room was revoked.
  return db.prepare(`UPDATE schedule SET state='cancelled',text=''
    WHERE task=? AND room=? AND person=? AND kind='reminder' AND state='pending'`)
    .run(task,room,who).changes===1;
}

export function takeDue(db,{now,quiet=false,limit=8}) {
  check(isTime(now),'Invalid reminder clock');
  check(Number.isInteger(limit) && limit>=0 && limit<=50,'Invalid reminder batch size');
  const muted = quietAt(quiet,now);
  return atomic(db,()=>{
    db.prepare(`UPDATE schedule SET state='expired',text=''
      WHERE kind='reminder' AND state='pending' AND due<?`).run(now-TOLERANCE);
    if (muted || limit===0) return [];
    const p = policy(property(db,'policy'));
    const due = db.prepare(`SELECT task,room,person,due,text FROM schedule
      WHERE kind='reminder' AND state='pending' AND due<=?
      ORDER BY CASE WHEN room LIKE 'private:%' THEN 0 ELSE 1 END, due, task LIMIT 64`);
    const claim = db.prepare(`UPDATE schedule SET state=?,text=''
      WHERE kind='reminder' AND task=? AND state='pending'`);
    const items = [];
    while (items.length<limit) {
      const batch = due.all(now);
      if (!batch.length) break;
      for (const row of batch) {
        const ok = TASK.test(row.task) && allowed(p,row.room,row.person) && validText(row.text) &&
          taskFor(row.room,row.person,row.task.split(':')[1])===row.task;
        // Claim and erase before returning any text. A crash cannot redeliver it.
        check(claim.run(ok?'taken':'denied',row.task).changes===1,'Reminder state changed');
        if (ok) items.push({...row});
        if (items.length===limit) break;
      }
      if (batch.length<64) break;
    }
    return items;
  });
}

export function finishReminder(db,{task,sent}) {
  check(typeof task==='string' && TASK.test(task) && typeof sent==='boolean','Invalid reminder receipt');
  return db.prepare(`UPDATE schedule SET state=?
    WHERE kind='reminder' AND task=? AND state='taken'`).run(sent?'sent':'failed',task).changes===1;
}

export function advanceHome(db,{now,weather}) {
  return atomic(db,()=>{
    const saved = db.prepare('SELECT value FROM service_notes WHERE key=?').get(HOME);
    const previous = saved ? parse(saved.value) : property(db,'cabin');
    check((!saved && previous===null) || (previous && typeof previous==='object' && !Array.isArray(previous)
      && isTime(previous.at)),'Invalid stored cabin');
    const result = advanceCabin(previous,{now,weather});
    const value = JSON.stringify(result.state);
    if (saved?.value!==value) {
      db.prepare(`INSERT INTO service_notes(key,value) VALUES(?,?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(HOME,value);
    }
    return result;
  });
}
