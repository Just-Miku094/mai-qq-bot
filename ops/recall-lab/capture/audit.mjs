// Offline card counts, never a query success rate. Pass trusted app code and
// two private, flat copies: policy and checkpointed SQLite snapshots.
import { lstatSync, realpathSync, readdirSync, readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

function check(ok) {
  if (!ok) throw new Error('invalid input');
}

function directory(path, privateCopy = true) {
  const dir = resolve(path);
  const stat = lstatSync(dir);
  check(stat.isDirectory() && realpathSync(dir) === dir);
  if (privateCopy) {
    check(stat.uid === process.getuid() && (stat.mode & 0o7777) === 0o700);
    for (const name of readdirSync(dir)) {
      const file = lstatSync(join(dir, name));
      check(file.uid === process.getuid() && file.isFile() && file.nlink === 1 && (file.mode & 0o7777) === 0o600);
      check(!/\.sqlite-(?:wal|shm|journal)$/.test(name));
    }
  }
  return dir;
}

function openCopy(dir, name) {
  const file = join(dir, name + '.sqlite');
  check(lstatSync(file).isFile());
  const url = pathToFileURL(file);
  url.search = '?mode=ro&immutable=1';
  const db = new DatabaseSync(url.href, { readOnly: true });
  db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY');
  return db;
}

// Never open a live database. Inputs are trusted, detached, read-only backups.
// No names, literals, timestamps, IDs, per-question output or hashes are emitted.
const positive = n => Number.isSafeInteger(n) && n > 0;
const count = keys => Object.fromEntries(keys.split(' ').map(k => [k, 0]));
const parse = raw => { try { return JSON.parse(raw); } catch { return null; } };
const bucket = () => count('cards active expired policyBlocked personal multiOrUnknown withTurnRefs links found missing invalid complete partial absent usable usableOrdinary usableNumeric usableWithOrdinary usableFull samePerson multiIdentity exactCards literalNumericCards numberCandidateOnly matchedFragments noLiteral fieldSentences uniqueSentences ordinarySentences numericSentences exactOrdinary exactNumeric candidateNumeric');
const managed = () => count('cards active eligible personal ordinarySentences numericSentences versionMissing headInvalid currentLinked revokedLinks candidateLinks referenceInvalid exactCards exactOrdinary literalNumeric candidateOnly withoutExact');
const groups = fn => ({ group: fn(), private: fn(), other: fn() });
const scope = key => key.startsWith('group:') ? 'group' : key.startsWith('private:') ? 'private' : 'other';

async function evaluate(app, policy, db, mem, cut, at) {
  const load = file => import(pathToFileURL(join(app, 'src', 'living-memory', file + '.js')));
  const { sourceRef, readSource, registerSourceContext } = await load('fact-source');
  const { factLinks, factSources, factsOf, statementOf, signature } = await load('fact-match');
  const { previousFacts } = await load('fact-store');
  const { LivingMemoryStore } = await load('store');
  const { livingMemoryScopeAllowed, normalizeLivingMemoryConfig } = await load('config');
  const { readHistoryExclusions, isExcludedHistoryTime } = await load('../core/history-exclusions');
  const { safeRecallText } = await load('focus');
  const { withoutQuantities } = await load('quantity');
  check(lstatSync(join(policy,'config.json')).isFile());
  const cfg = parse(readFileSync(join(policy,'config.json'), 'utf8'));
  check(cfg?.livingMemory && cfg?.store && Array.isArray(cfg.store.blacklistKeywords) && cfg.blocklist);
  const excluded = readHistoryExclusions(policy);
  check(excluded);
  const config = normalizeLivingMemoryConfig(cfg.livingMemory);
  const lookup = db.prepare('SELECT id,mid,sender_id AS senderId,sender_name AS senderName,text,ts FROM messages WHERE chat_key=? AND id=?');
  const messages = { db, findByLocalId: (key, id) => lookup.get(key, id) };
  registerSourceContext(messages, {dataDir:policy, getConfig:()=>cfg});
  const memory = Object.assign(Object.create(LivingMemoryStore.prototype), { db: mem });
  const same = db.prepare('SELECT id,mid,sender_id AS senderId,sender_name AS senderName,ts,state,event_kind AS kind FROM messages WHERE chat_key=? AND sender_id=? AND ts=? AND self=0 LIMIT 129');
  const recalled = db.prepare('SELECT 1 FROM recalled_messages WHERE chat_key=? AND mid=?');
  const corrected = db.prepare('SELECT 1 FROM corrected_sources WHERE chat_key=? AND mid=?');
  const getTurn = mem.prepare('SELECT scope_key AS k,payload_json AS p,created_at AS t FROM turns WHERE id=?');
  const getLatest = mem.prepare('SELECT version,snapshot_json AS snap FROM memory_versions WHERE memory_id=? ORDER BY version DESC LIMIT 1');
  const getHead = mem.prepare('SELECT version,signature FROM memory_fact_heads WHERE memory_id=?');
  const revoked = mem.prepare('SELECT count(*) AS n FROM memory_fact_refs WHERE memory_id=? AND version=? AND revoked=1');
  const report = {
    scopePolicy: { enabled: config.enabled, auto: config.autoCapture, all: config.captureAllMessages,
      privateAllowed: config.allowPrivate, min: config.captureMinMessages, idle: config.captureIdleMs, retentionDays: config.turnRetentionDays },
    current: count('cards legacy managed untrusted archived expired active unknownVersion oldVersionsWithoutBindings'),
    changes: count('newCards changedOlderCards managedNew managedOlder updatedRevisions earlierRevisions newRevisions mergesOrEdits turnUnion'),
    recent: groups(()=>count('human acked allowed compatible turns userLines assistantLines linkedTurns')),
    references: count('uniqueTurns distinctAvailable uniqueUserLines noIdentity noTimestamp missing tooMany wrongAuthor withdrawn corrected policy rejected changed ambiguous resolved listShape'),
    legacy: groups(bucket), managed: groups(managed)
  };
  const recent = report.recent;
  for (const row of db.prepare('SELECT chat_key AS k,id,mid,ts,sender_id AS senderId,event_kind AS kind,state FROM messages WHERE ts BETWEEN ? AND ? AND self=0').iterate(cut,at)) {
    const b = recent[scope(row.k)];
    b.human++;
    if (row.state!=='acked' || row.kind!=='message') continue;
    b.acked++;
    if (!config.autoCapture || !livingMemoryScopeAllowed(config,row.k)) continue;
    b.allowed++;
    const ref=sourceRef(messages,row.k,row);
    if (ref && readSource(messages,ref).length > 0 && ref.end<=1200) b.compatible++;
  }
  const recentTurns=new Set();
  for (const t of mem.prepare('SELECT id,scope_key AS k,payload_json AS p FROM turns WHERE created_at BETWEEN ? AND ?').iterate(cut,at)) {
    recentTurns.add(t.id);
    const b=recent[scope(t.k)];
    b.turns++;
    const lines=parse(t.p)?.lines;
    if (Array.isArray(lines)) for(const l of lines) {
      if(l?.role==='user') b.userLines++;
      if(l?.role==='assistant') b.assistantLines++;
    }
  }
  // A turn line has no authoritative message id. Even the unique match below
  // is diagnostic only. Do not use text search or approximate time windows.
  const u=report.references;
  const all=new Set(), found=new Set();
  function resolveLine(key,line,ts) {
    u.uniqueUserLines++;
    if(typeof line.senderId!=='string' || !/^[1-9]\d*$/u.test(line.senderId) || !line.senderName) { u.noIdentity++; return; }
    if(!positive(line.ts) || line.ts>ts || typeof line.text!=='string') { u.noTimestamp++; return; }
    if(isExcludedHistoryTime(excluded,line.ts)) { u.policy++; return; }
    const rows=same.all(key,String(line.senderId),line.ts);
    if(!rows.length) { u.missing++; return; }
    if(rows.length>128) { u.tooMany++; return; }
    const refs=[];
    let reason='wrongAuthor';
    for(const row of rows) {
      if(row.kind==='recalled' || recalled.get(key,row.mid)) { reason='withdrawn'; continue; }
      if(corrected.get(key,row.mid)) { reason='corrected'; continue; }
      if(row.senderName!==line.senderName) continue;
      const ref=sourceRef(messages,key,row);
      const own=readSource(messages,ref);
      if(!ref || !own || own.length>1200 || !safeRecallText(own,cfg)) { reason='rejected'; continue; }
      if(own.replace(/\s+/gu,' ').trim()!==line.text) { reason='changed'; continue; }
      refs.push(ref);
    }
    if(!refs.length) { u[reason]++; return; }
    if(refs.length!==1) { u.ambiguous++; return; }
    if(/^[-*•] 我喜欢/u.test(line.text)) u.listShape++;
    u.resolved++;
    return {ref:refs[0],name:line.senderName};
  }
  const numeric = t => /\p{N}/u.test(t) || withoutQuantities(t)!==t;
  function facts(card) {
    const items=new Map();
    for(const f of factsOf(card).values()) if(f.field!=='label') items.set(f.key, f.text);
    return items;
  }
  const cache=new Map();
  function inspectLegacy(c,b,allowed,live) {
    b.cards++;
    if(live) b.active++;
    if(c.expiresAt>0 && c.expiresAt<=at) b.expired++;
    if(!allowed) b.policyBlocked++;
    const fields=facts(c), lines=new Set(fields.values());
    b.fieldSentences+=fields.size;
    b.uniqueSentences+=lines.size;
    for(const s of lines) numeric(s) ? b.numericSentences++ : b.ordinarySentences++;
    const names=c.participants.filter(n=>n && n!=='机器人');
    if(names.length===1) b.personal++; else b.multiOrUnknown++;
    const ids=Array.isArray(c.source.turnIds) ? [...new Set(c.source.turnIds)] : [];
    if(!ids.length) return;
    b.withTurnRefs++;
    const refs=[];
    let ok=0;
    for(const id of ids) {
      b.links++;
      all.add(id);
      const t=getTurn.get(id);
      if(!t) { b.missing++; continue; }
      const lines=parse(t.p)?.lines;
      if(t.k!==c.scopeKey || !Array.isArray(lines) || t.t>c.updatedAt || !positive(t.t)) { b.invalid++; continue; }
      found.add(id); b.found++; ok++;
      if(!allowed || !live || !positive(c.source.createdAt) || t.t>c.source.createdAt || c.source.createdAt>c.updatedAt || isExcludedHistoryTime(excluded,c.source.createdAt) || names.length!==1) continue;
      if(!cache.has(id)) cache.set(id,lines.filter(l=>l?.role==='user').map(l=>resolveLine(t.k,l,t.t)).filter(Boolean));
      refs.push(...cache.get(id).filter(l=>l.name===names[0]).map(l=>l.ref));
    }
    if(ok===ids.length) b.complete++; else if(ok) b.partial++; else b.absent++;
    if(!refs.length) return;
    b.samePerson++;
    if(new Set(refs.map(r=>r.senderId)).size>1) { b.multiIdentity++;return; }
    const sources=factSources(c,{messageStore:messages,sourceRefs:refs});
    if(!sources.length) return;
    b.usable++;
    if(ok===ids.length) b.usableFull++;
    const plain=[...lines].filter(s=>!numeric(s));
    if(plain.length) b.usableWithOrdinary++;
    b.usableOrdinary+=plain.length;
    b.usableNumeric+=lines.size-plain.length;
    const exact=new Set(),nums=new Set(),candidates=new Set();
    for(const l of factLinks(c,sources,messages)) {
      const t=fields.get(l.key);
      if(!t) continue;
      if(l.candidate) candidates.add(t);
      else if(numeric(t)) nums.add(t);
      else if(safeRecallText(t,cfg)) exact.add(t);
    }
    b.exactOrdinary+=exact.size;
    b.exactNumeric+=nums.size;
    b.candidateNumeric+=[...candidates].filter(t=>!nums.has(t)).length;
    if(exact.size) b.exactCards++;
    if(nums.size) b.literalNumericCards++;
    else if(candidates.size && !exact.size) b.numberCandidateOnly++;
    // Only an upper-bound diagnostic for independent literal spans. Never emit
    // them, expose a candidate link, or treat a substring as a usable fact.
    if(!exact.size) {
      const literal=[...lines].some(s=>{
        const span=statementOf(s,names[0]).trim().replace(/[。！!]+$/u,'');
        return !numeric(s) && span.length>=4 && sources.some(p=>p.own.includes(span));
      });
      if(literal) b.matchedFragments++; else b.noLiteral++;
    }
  }
  function inspectManaged(c,b,rows,head,marker,version,live) {
    b.cards++;
    if(live) b.active++;
    const people=c.participants.filter(n=>n && n!=='机器人');
    if(people.length===1) b.personal++;
    for(const s of new Set(facts(c).values())) numeric(s) ? b.numericSentences++ : b.ordinarySentences++;
    if(!head || !version || marker!==head.version || version.version!==marker ||
       head.signature!==signature(c)) { b.headInvalid++; return; }
    const snap=parse(version.snap);
    if(!snap || snap.id!==c.id || signature(snap)!==head.signature) { b.versionMissing++;return; }
    b.revokedLinks+=revoked.get(c.id,head.version).n;
    if(!live || !livingMemoryScopeAllowed(config,c.scopeKey) || people.length!==1 ||
      !positive(c.source.createdAt) || c.source.createdAt>c.updatedAt || isExcludedHistoryTime(excluded,c.source.createdAt)) return;
    b.eligible++;
    const refs=new Map(),stored=new Set();
    for(const r of rows??[]) {
      if(r.field==='label') continue;
      b.currentLinked++;
      if(r.candidate) b.candidateLinks++;
      const ref={chatKey:r.chat_key,id:r.row_id,mid:r.mid,senderId:r.sender_id,
        ts:r.ts,start:r.start,end:r.end,digest:r.digest};
      const own=readSource(messages,ref);
      const full=sourceRef(messages,c.scopeKey,ref);
      if(c.scopeKey!==r.chat_key || !full || !own || !safeRecallText(own,cfg)
        || recalled.get(c.scopeKey,r.mid) || r.ts>c.updatedAt) { b.referenceInvalid++;continue; }
      refs.set(full.id,full);
      stored.add(JSON.stringify([r.field,r.fact_key,r.digest,r.candidate]));
    }
    const fields=facts(c);
    const sources=factSources(c,{messageStore:messages,sourceRefs:[...refs.values()]});
    const accepted=new Set();
    let hasNumber=false,hasCandidate=false;
    for(const link of factLinks(c,sources,messages)) {
      const text=fields.get(link.key);
      if(!text || !stored.has(JSON.stringify([link.field,link.key,link.ref.digest,link.candidate]))) continue;
      if(link.candidate) hasCandidate=true;
      else if(numeric(text)) hasNumber=true;
      else if(safeRecallText(text,cfg)) accepted.add(text);
    }
    if(accepted.size) { b.exactCards++;b.exactOrdinary+=accepted.size; }
    else b.withoutExact++;
    if(hasNumber) b.literalNumeric++;
    if(!hasNumber && hasCandidate && !accepted.size) b.candidateOnly++;
  }
  for(const row of mem.prepare('SELECT id,source_json AS src FROM memories').iterate()) {
    const c=memory.getMemory(row.id);
    check(c?.id===row.id);
    const cur=report.current, delta=report.changes;
    cur.cards++;
    const live=c.status==='active' && (!c.expiresAt || c.expiresAt>at);
    if(c.status!=='active') cur.archived++;
    else if(!live) cur.expired++;
    else cur.active++;
    const allowed=livingMemoryScopeAllowed(config,c.scopeKey);
    const version=getLatest.get(c.id);
    if(!version) cur.unknownVersion++;
    else cur.oldVersionsWithoutBindings+=Math.max(0,version.version-1);
    const rows=previousFacts(mem,c);
    const source=parse(row.src);
    const head=getHead.get(c.id);
    const kind=scope(c.scopeKey);
    if(c.createdAt>=cut && c.createdAt<=at) delta.newCards++;
    if(c.createdAt<cut && c.updatedAt>=cut && c.updatedAt<=at) delta.changedOlderCards++;
    if(rows===null && source && !Object.hasOwn(source,'_factVersion') && !head) {
      cur.legacy++;
      inspectLegacy(c,report.legacy[kind],allowed,live);
    } else if(head || (source && Object.hasOwn(source,'_factVersion'))) {
      cur.managed++;
      if(c.createdAt>=cut && c.createdAt<=at) delta.managedNew++;
      else delta.managedOlder++;
      inspectManaged(c,report.managed[kind],rows,head,source?._factVersion,version,live);
    } else cur.untrusted++;
    for(const id of new Set(c.source.turnIds||[])) if(recentTurns.has(id) && getTurn.get(id)?.k===c.scopeKey) { recentTurns.delete(id);recent[kind].linkedTurns++; }
  }
  const versions=mem.prepare('SELECT memory_id,version,snapshot_json AS snap,created_at FROM memory_versions ORDER BY memory_id,version');
  let prior=null;
  for(const v of versions.iterate()) {
    const s=parse(v.snap);
    const delta=report.changes;
    if(v.created_at<cut) delta.earlierRevisions++;
    else if(v.created_at<=at) {
      delta.updatedRevisions++;
      if(v.version===1) delta.newRevisions++;
      else {
        delta.mergesOrEdits++;
        if(s && prior && prior.id===s.id && v.version===prior.version+1 &&
          Array.isArray(s.source?.turnIds) && prior.ids?.length &&
          prior.ids.every(id=>s.source.turnIds.includes(id)) && s.source.turnIds.length>prior.ids.length) delta.turnUnion++;
      }
    }
    prior={id:v.memory_id,version:v.version,ids:s?.source?.turnIds};
  }
  check(report.current.cards===report.current.legacy+report.current.managed+report.current.untrusted);
  for(const b of Object.values(report.legacy)) {
    check(b.exactCards+b.noLiteral+b.matchedFragments===b.usable);
    check(b.found+b.invalid+b.missing===b.links);
    check(b.partial+b.complete+b.absent===b.withTurnRefs);
  }
  u.uniqueTurns=all.size;
  u.distinctAvailable=found.size;
  return report;
}

async function run(args) {
  check(args.length===5);
  const app=directory(args[0],false),policy=directory(args[1]),snap=directory(args[2]);
  const cut=Number(args[3]),at=Number(args[4]);
  check(positive(cut) && positive(at) && at>=cut && new Set([app,policy,snap]).size===3);
  check(lstatSync(join(policy,'history-exclusions.json')).isFile());
  const db=openCopy(snap,'messages');
  try {
    const mem=openCopy(snap,'living-memory');
    try { return await evaluate(app,policy,db,mem,cut,at); }
    finally { mem.close(); }
  } finally { db.close(); }
}

try {
  console.log(JSON.stringify(await run(process.argv.slice(2))));
} catch {
  process.stderr.write('Capture audit unavailable. Check detached copies, policy and application version.\n');
  process.exitCode=1;
}
