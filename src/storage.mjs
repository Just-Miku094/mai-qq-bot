import { DatabaseSync } from 'node:sqlite';
import { dirname } from 'node:path';
import { mkdirSync,existsSync } from 'node:fs';
import { check, parse } from './foundation.mjs';

export const SCHEMA = 1;
// Recheck the affected note keys even if the source changes without an edit to notes.
// INSERT with a predicate avoids inheriting the outer statement's conflict policy.
function sourceTriggers(table,where) {
  const queue=row=>'INSERT INTO pending_index SELECT n.note FROM notes n WHERE ('+where(row)+') '+
    'AND NOT EXISTS(SELECT 1 FROM pending_index p WHERE p.key=n.note);';
  return ['INSERT','UPDATE','DELETE'].map(op=>
    'CREATE TRIGGER queue_'+table+'_'+op+' AFTER '+op+' ON '+table+' BEGIN '+
    (op==='INSERT'?'':queue('old'))+(op==='DELETE'?'':queue('new'))+' END;').join('\n');
}

const sourceIndex=[
  sourceTriggers('entries',r=>'n.room='+r+'.room AND n.person='+r+".sender AND n.origin='utterance:'||"+r+'.seq'),
  sourceTriggers('retractions',r=>'n.room='+r+'.room AND EXISTS(SELECT 1 FROM entries e WHERE e.room='+r+
    '.room AND e.upstream='+r+".upstream AND n.person=e.sender AND n.origin='utterance:'||e.seq)"),
  sourceTriggers('exclusions',r=>['created','updated'].map(k=>
    '(n.'+k+'>'+r+'.after_ms AND n.'+k+'<='+r+'.through_ms)').join(' OR '))
].join('\n');
const schema = `
CREATE TABLE stamp(name TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
CREATE TABLE rooms(room TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('group','private'))) STRICT;
CREATE TABLE entries (
 room TEXT NOT NULL REFERENCES rooms, seq INTEGER NOT NULL, upstream TEXT, happened INTEGER NOT NULL,
 sender TEXT NOT NULL, mine INTEGER NOT NULL CHECK(mine IN(0,1)), kind TEXT NOT NULL,
 body TEXT NOT NULL, media TEXT NOT NULL CHECK(json_valid(media)), reply_to TEXT,
 hidden INTEGER NOT NULL CHECK(hidden IN(0,1)), legacy INTEGER NOT NULL CHECK(legacy IN(0,1)),
 PRIMARY KEY(room,seq), CHECK(hidden=0 OR (body='' AND media='[]' AND reply_to IS NULL))
) STRICT;
CREATE INDEX entries_clock ON entries(room,happened DESC,seq DESC);
CREATE INDEX entries_actor ON entries(room,sender,happened DESC);
CREATE INDEX entries_ref ON entries(room,upstream);
CREATE INDEX entries_still ON entries(room,sender,json_extract(media,'$[0].key'),happened DESC,seq DESC)
 WHERE mine=0 AND kind='message' AND hidden=0 AND json_extract(media,'$[0].still')=1;
CREATE TABLE people(person TEXT PRIMARY KEY, label TEXT NOT NULL, known_since INTEGER, seen INTEGER,
 contacts INTEGER, familiar REAL, affinity REAL, friend INTEGER NOT NULL, profile TEXT NOT NULL) STRICT;
CREATE TABLE memberships(room TEXT NOT NULL, person TEXT NOT NULL, visits INTEGER, seen INTEGER,
 PRIMARY KEY(room,person)) STRICT;
CREATE TABLE names(room TEXT NOT NULL, person TEXT NOT NULL, alias TEXT NOT NULL, seen INTEGER) STRICT;
CREATE TABLE notes (
 note TEXT PRIMARY KEY, room TEXT NOT NULL, person TEXT NOT NULL, category TEXT NOT NULL, topic TEXT NOT NULL,
 body TEXT NOT NULL, tags TEXT NOT NULL CHECK(json_valid(tags)), created INTEGER NOT NULL, updated INTEGER NOT NULL,
 expires INTEGER, state TEXT NOT NULL, weight REAL, origin TEXT NOT NULL
) STRICT;
CREATE INDEX note_scope ON notes(room,person,state,updated DESC);
CREATE VIRTUAL TABLE note_search USING fts5(key UNINDEXED,room UNINDEXED,content,tokenize=trigram);
CREATE TABLE pending_index (key TEXT PRIMARY KEY) STRICT;
CREATE TRIGGER queue_note_insert AFTER INSERT ON notes BEGIN
 INSERT INTO pending_index SELECT new.note WHERE NOT EXISTS(SELECT 1 FROM pending_index WHERE key=new.note);
END;
CREATE TRIGGER queue_note_update AFTER UPDATE ON notes BEGIN
 INSERT INTO pending_index SELECT old.note WHERE NOT EXISTS(SELECT 1 FROM pending_index WHERE key=old.note);
 INSERT INTO pending_index SELECT new.note WHERE NOT EXISTS(SELECT 1 FROM pending_index WHERE key=new.note);
END;
CREATE TRIGGER queue_note_delete AFTER DELETE ON notes BEGIN
 INSERT INTO pending_index SELECT old.note WHERE NOT EXISTS(SELECT 1 FROM pending_index WHERE key=old.note);
END;
CREATE TABLE revisions(note TEXT NOT NULL, version INTEGER NOT NULL, changed INTEGER, snapshot TEXT NOT NULL,
 PRIMARY KEY(note,version)) STRICT;
CREATE TABLE visuals(room TEXT NOT NULL,person TEXT NOT NULL,image TEXT NOT NULL,topic TEXT NOT NULL,
 labels TEXT NOT NULL,detail TEXT NOT NULL,happened INTEGER NOT NULL, PRIMARY KEY(room,person,image)) STRICT;
CREATE TABLE stickers (
 token TEXT PRIMARY KEY, resource TEXT NOT NULL, purpose TEXT NOT NULL, tags TEXT NOT NULL,
 uses INTEGER NOT NULL, hidden INTEGER NOT NULL, seen INTEGER NOT NULL, collected INTEGER, last_used INTEGER
) STRICT;
CREATE TABLE sightings (
 room TEXT NOT NULL, token TEXT NOT NULL, source TEXT NOT NULL, seen INTEGER NOT NULL,
 PRIMARY KEY(room,token,source)
) STRICT;
CREATE TABLE library_changes (token TEXT PRIMARY KEY,room TEXT NOT NULL,time INTEGER NOT NULL) STRICT;
CREATE TABLE clip_store (room TEXT NOT NULL,kind TEXT NOT NULL,token TEXT NOT NULL,media_type TEXT NOT NULL,
 data BLOB NOT NULL,expires INTEGER NOT NULL,PRIMARY KEY(room,kind,token)) STRICT;
CREATE TABLE retractions(room TEXT NOT NULL,upstream TEXT NOT NULL,at_ms INTEGER NOT NULL,
 PRIMARY KEY(room,upstream)) STRICT;
CREATE TABLE service_notes (key TEXT PRIMARY KEY,value TEXT NOT NULL) STRICT;
CREATE TABLE archive (
 family TEXT NOT NULL, serial INTEGER NOT NULL, payload TEXT NOT NULL CHECK(json_valid(payload)),
 PRIMARY KEY(family,serial)
) STRICT;
CREATE TABLE checks (
 section TEXT PRIMARY KEY, source_total INTEGER NOT NULL, destination_total INTEGER NOT NULL,
 source_digest TEXT NOT NULL, destination_digest TEXT NOT NULL
) STRICT;
CREATE TABLE ledger (
 event TEXT PRIMARY KEY, room TEXT NOT NULL, received INTEGER NOT NULL, state TEXT NOT NULL, reason TEXT NOT NULL,
 chosen TEXT, output TEXT, updated INTEGER NOT NULL
) STRICT;
CREATE TABLE voice_calls (reservation TEXT PRIMARY KEY, room TEXT NOT NULL, requested INTEGER NOT NULL, status TEXT NOT NULL) STRICT;
CREATE INDEX voice_window ON voice_calls(requested);
CREATE TABLE holds (service TEXT PRIMARY KEY, code TEXT NOT NULL, started INTEGER NOT NULL, until_ms INTEGER NOT NULL) STRICT;
CREATE TABLE exclusions (after_ms INTEGER NOT NULL, through_ms INTEGER NOT NULL, CHECK(after_ms < through_ms)) STRICT;
CREATE TABLE decisions (room TEXT NOT NULL, at_ms INTEGER NOT NULL, responded INTEGER NOT NULL, reason TEXT NOT NULL) STRICT;
CREATE TABLE schedule (task TEXT PRIMARY KEY,room TEXT NOT NULL,person TEXT NOT NULL,kind TEXT NOT NULL,
 due INTEGER NOT NULL,text TEXT NOT NULL,state TEXT NOT NULL) STRICT;
CREATE TABLE preferences(room TEXT NOT NULL,person TEXT NOT NULL,key TEXT NOT NULL,value TEXT NOT NULL,
 updated INTEGER NOT NULL,PRIMARY KEY(room,person,key)) STRICT;
${sourceIndex}
PRAGMA user_version = 1;
`;

export function open(path, {readOnly=false, create=false}={}) {
  check(path===':memory:' || create || existsSync(path),'Missing Stardust database');
  if (path !== ':memory:' && create) mkdirSync(dirname(path),{recursive:true,mode:0o700});
  const db=new DatabaseSync(path,{readOnly,allowExtension:false});
  try {
    db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY');
    const version = db.prepare('PRAGMA user_version').get().user_version;
    if (version===0 && create && !readOnly) db.exec(schema);
    else check(version===SCHEMA,'Unexpected Stardust database version');
    if(readOnly) db.exec('PRAGMA query_only=ON');
    else db.exec('PRAGMA secure_delete=ON');
    return db;
  } catch(e) {db.close();throw e;}
}
export function property(db,name,fallback=null) {
  return parse(db.prepare('SELECT value FROM stamp WHERE name=?').get(name)?.value, fallback);
}
export function setProperty(db,name,value) {
  db.prepare('INSERT INTO stamp VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value').run(name,JSON.stringify(value));
}
// Every marked workspace must opt in to live use. The in-memory lab also carries a
// marker, although it deliberately never receives any imported snapshot stamps.
export function writableRuntime(db,account) {
  const row=db.prepare("SELECT value FROM service_notes WHERE key='runtime:workspace'").get();
  const migrated=property(db,'at')!=null;
  if(row||migrated)check(parse(row?.value)?.offline===false,'A snapshot or rehearsal cannot bind an account');
  const binding=db.prepare("SELECT value FROM service_notes WHERE key='runtime:account'").get();
  if(account!==undefined&&(binding||row||migrated)){
    check(parse(binding?.value)?.account===account,'Separate account binding required');
  }
}
export const exclusions = db => db.prepare('SELECT after_ms,through_ms FROM exclusions ORDER BY after_ms')
  .all().map(r=>[r.after_ms,r.through_ms]);
export const size = (db,query,...args) => Object.values(db.prepare(query).get(...args))[0];
export function verifyStorage(db) {
  check(size(db,'PRAGMA quick_check')==='ok','Database consistency check failed');
  check(!db.prepare('PRAGMA foreign_key_check').get(),'Database relation mismatch');
  return true;
}
