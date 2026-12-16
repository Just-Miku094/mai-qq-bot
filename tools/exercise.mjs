// The caller supplies only a throw-away offline copy. Synthetic edits live inside
// an additional rollback transaction; no names or private note text are returned.
import {check,fingerprint} from '../src/foundation.mjs';
import {property,setProperty,size,exclusions} from '../src/storage.mjs';
import {policy} from '../src/policy.mjs';
import {touchControls,settings,editCopy,verifyAudit,validateSettings} from '../src/control/settings.mjs';
import {installSocial,receiveFriend,reviewSocial,socialOverview} from '../src/social/index.mjs';
import {activityBuckets} from '../src/social/privacy.mjs';
import {refreshSearch,checkSearch} from '../src/search.mjs';
import {replayTable} from '../src/review.mjs';

const proof=db=>fingerprint(['stamp','rooms','memberships','notes','revisions','stickers'].map(table=>replayTable(db,table)));
const extensions=db=>size(db,"SELECT count(*) FROM sqlite_schema WHERE name IN ('social_items','control_log')");
export function exerciseCopy(db,report){
  check(!db.isTransaction&&!extensions(db)&&!size(db,"SELECT count(*) FROM service_notes WHERE key='runtime:account'"),'Fresh copy required');
  const before=proof(db);
  const indexed=checkSearch(db);
  const start=report.at;
  const trends=activityBuckets(db,start);
  if(report.readiness)check(fingerprint(trends)===fingerprint(report.readiness.trends),'Activity count changed');
  const result={settingsRoundTrip:false,historyRoundTrip:false,localReview:false,rolledBack:false};
  db.exec('BEGIN IMMEDIATE');
  try{
    touchControls(db);
    const config=property(db,'policy');
    const original=settings(db);
    // A legacy policy may have tighter, disabled or unsupported controls. Never
    // normalize it silently just to pass the settings rehearsal.
    let editable=true;
    try{validateSettings(original,original);}catch{editable=false;}
    let revision=0,at=start;
    const edit=(op,key,value)=>{
      revision=editCopy(db,{op,key,revision,value,at:++at});
    };
    if(editable){
      edit('settings.save',undefined,{...original,merge:!original.merge});
      check(settings(db).merge!==original.merge,'Setting stayed unchanged');
      edit('settings.save',undefined,original);
      check(fingerprint(property(db,'policy'))===fingerprint(config),'Setting restoration mismatch');
      result.settingsRoundTrip=true;
    }
    installSocial(db);
    check(!size(db,'SELECT count(*) FROM social_items'),'Imported commands detected');
    // Reserve a non-overlapping subject in this transaction. Do not choose a
    // real contact or make an old note active to test revision handling.
    const taken=db.prepare("SELECT 1 FROM people WHERE person=? UNION ALL SELECT 1 FROM rooms WHERE room=? "+
      "UNION ALL SELECT 1 FROM notes WHERE person=? OR note=? UNION ALL SELECT 1 FROM memberships WHERE person=? LIMIT 1");
    let person='900',key='probe-'+person;
    while(taken.get(person,'private:'+person,person,key,person)||person===config.owner){
      person=String(Number(person)+1);key='probe-'+person;
    }
    const room='private:'+person;
    const blocked=exclusions(db);
    for(const [after,end] of blocked)if(at+5>after&&at+1<=end)at=end;
    check(Number.isSafeInteger(at)&&at<8_000_000_000_000_000,'No available test time');
    setProperty(db,'policy',policy({owner:person}));
    db.prepare("INSERT INTO rooms VALUES(?,'private')").run(room);
    db.prepare("INSERT INTO memberships VALUES(?,?,0,0)").run(room,person);
    db.prepare("INSERT INTO notes VALUES(?,?,?,'fact','',?,'[]',?,?,NULL,'active',1,'impression')")
      .run(key,room,person,'演练用的纸船。',++at,at);
    refreshSearch(db);
    const exists=db.prepare('SELECT count(*) AS n FROM note_search WHERE key=?');
    check(exists.get(key).n===1,'Exercise index failed');
    edit('note.edit',key,'演练用的风车。');
    edit('note.archive',key);
    check(exists.get(key).n===0,'Archived test item remained searchable');
    edit('note.restore',key,1);
    check(exists.get(key).n===1&&size(db,'SELECT body FROM notes WHERE note=?',key)==='演练用的纸船。'&&
      verifyAudit(db)===revision,'Revision rehearsal failed');
    result.historyRoundTrip=true;
    const friend=receiveFriend(db,{sender:person,key:'offline-fixture',at,now:at});
    const actor={role:'owner',person};
    const decision=reviewSocial(db,{...friend,actor,op:'ignore',now:at});
    reviewSocial(db,{...decision,actor,op:'undo',now:at});
    check(socialOverview(db,{now:at}).totals.pending===1,'Decision rollback failed');
    result.localReview=true;
  }finally{db.exec('ROLLBACK');}
  check(!extensions(db)&&proof(db)===before&&checkSearch(db)===indexed,'Rehearsal changed the working copy');
  result.rolledBack=true;
  return result;
}
