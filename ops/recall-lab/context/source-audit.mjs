// Detached audit. Never infer the historical WeakMap, edit a card or return text.
// Arguments: trusted app, private flat directory of SQLite backups and policy,
// inclusive lower and upper millisecond bounds. No output other than counts.
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

function check(ok) { if (!ok) throw new Error('Invalid audit inputs'); }
const positive = n => Number.isSafeInteger(n) && n > 0;
const json = path => JSON.parse(readFileSync(path, 'utf8'));
function open(dir, name) {
  const url = pathToFileURL(join(dir, name + '.sqlite'));
  url.search = '?mode=ro&immutable=1';
  const db = new DatabaseSync(url.href, { readOnly: true });
  db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY');
  check(db.prepare('PRAGMA query_only').get().query_only === 1);
  return db;
}
const counts = () => Object.fromEntries([
  'newCards active validHead firstRevision inPolicy personal multiple noPerson',
  'fieldSentences uniqueSentences safeOrdinary numeric labels',
  'linkedTurns foundTurns incompleteBatches userLines assistantLines missingIdentity missingRows',
  'withdrawn corrected rejected ambiguous changed validAuthored validSafe uniqueValidRows',
  'preparedRefs sameNameRows severalAuthors matchingParticipants distinctMatchingAuthors eligibleSources',
  'exactFieldLinks numericCandidateLinks exactOrdinaryUnique exactNumericUnique',
  'storedOrdinaryLinks storedCandidates revokedLinks storedValidExact noLinkCards replayNoLinks',
  'cardsWithUsableSentences cardsWithAuthoredText cardsWithSingleOwnerSource cardsWithExactMatch',
  'invalidMetadata ordinaryFragments numericFragments withArabicDigits authoredWithArabicDigits',
  'uniqueAssistantMatches assistantOnlyMatches'
].join(' ').split(' ').map(k => [k, 0]));

async function scan(app, dir, db, mem, cut, at) {
  const load = file => import(pathToFileURL(join(app, 'src', file + '.js')));
  const { safeSlice, sanitizeUserText } = await load('core/util');
  const { readHistoryExclusions, isExcludedHistoryTime } = await load('core/history-exclusions');
  const { safeRecallText } = await load('living-memory/focus');
  const { withoutQuantities } = await load('living-memory/quantity');
  const { normalizeLivingMemoryConfig, livingMemoryScopeAllowed } = await load('living-memory/config');
  const { registerSourceContext, readSource, projectionValid } = await load('living-memory/fact-source');
  const { captureStatement, prepareCapture } = await load('living-memory/fact-capture');
  const { factLinks, factSources, factsOf, signature, statementOf, matchesFact } = await load('living-memory/fact-match');
  const { previousFacts, factBindings } = await load('living-memory/fact-store');
  const { LivingMemoryStore } = await load('living-memory/store');
  const cfg = json(join(dir, 'config.json'));
  const exclusions = readHistoryExclusions(dir);
  check(exclusions && cfg.livingMemory && Array.isArray(cfg.store?.blacklistKeywords) && cfg.blocklist);
  const policy = normalizeLivingMemoryConfig(cfg.livingMemory);
  const memory = Object.assign(Object.create(LivingMemoryStore.prototype), { db: mem });
  const own = db.prepare('SELECT id,mid,sender_id AS senderId,sender_name AS senderName,text,ts FROM messages WHERE chat_key=? AND id=?');
  const store = { db, findByLocalId: (k, id) => own.get(k, id) };
  registerSourceContext(store, {dataDir: dir, getConfig: () => cfg});
  const same = db.prepare('SELECT id,mid,sender_id AS senderId,sender_name AS senderName,text,ts,event_kind AS kind FROM messages WHERE chat_key=? AND sender_id=? AND ts=? AND self=0 LIMIT 129');
  const recalled = db.prepare('SELECT 1 FROM recalled_messages WHERE chat_key=? AND mid=?');
  const corrected = db.prepare('SELECT 1 FROM corrected_sources WHERE chat_key=? AND mid=?');
  const getTurn = mem.prepare('SELECT scope_key AS k,payload_json AS p,created_at AS t FROM turns WHERE id=?');
  const head = mem.prepare('SELECT version,signature FROM memory_fact_heads WHERE memory_id=?');
  const version = mem.prepare('SELECT version,snapshot_json AS snap FROM memory_versions WHERE memory_id=? ORDER BY version DESC LIMIT 1');
  const revoked = mem.prepare('SELECT count(*) AS n FROM memory_fact_refs WHERE memory_id=? AND version=? AND revoked<>0');
  const clean = (v,n) => safeSlice(String(v || '').replace(/\s+/g,' ').trim(),n);
  const numeric = t => /\p{N}/u.test(t) || withoutQuantities(t) !== sanitizeUserText(t);
  function rebuild(b,key,line,ts) {
    b.userLines++;
    if (typeof line.senderId !== 'string' || !/^[1-9]\d*$/u.test(line.senderId)
      || !line.senderName || !positive(line.ts) || line.ts > ts || typeof line.text !== 'string') {
      b.missingIdentity++; return;
    }
    const rows = same.all(key,line.senderId,line.ts);
    if (!rows.length) { b.missingRows++; return; }
    if (rows.length > 128) { b.ambiguous++; return; }
    const candidates = [];
    let failure = 'rejected';
    for (const row of rows) {
      if (row.kind==='recalled'||recalled.get(key,row.mid)) { failure = 'withdrawn'; continue; }
      if (corrected.get(key,row.mid)) { failure = 'corrected'; continue; }
      const current = captureStatement(store,key,row,clean);
      if (!current) continue;
      if (current.senderName !== line.senderName || current.senderId !== line.senderId
        || current.ts !== line.ts || current.text !== line.text) { failure = 'changed'; continue; }
      const { refs } = prepareCapture(store,[{turnId:'detached',lines:[current]}],16000);
      if (refs.length === 1 && projectionValid(store,key,refs)) candidates.push({current,ref:refs[0]});
    }
    if (!candidates.length) { b[failure]++; return; }
    if (candidates.length !== 1) { b.ambiguous++; return; }
    b.validAuthored++;
    const {current,ref} = candidates[0];
    if (safeRecallText(readSource(store,ref),cfg)) b.validSafe++;
    return current;
  }
  const report = { group:counts(),private:counts(),other:counts() };
  for (const r of mem.prepare('SELECT id, source_json AS source FROM memories WHERE created_at BETWEEN ? AND ?').iterate(cut,at)) {
    const c = memory.getMemory(r.id);
    const k = c.scopeKey;
    const b = report[k.startsWith('group:') ? 'group' : k.startsWith('private:') ? 'private' : 'other'];
    b.newCards++;
    const h = head.get(c.id), v = version.get(c.id);
    const marker = JSON.parse(r.source)?._factVersion;
    const snapshot = v && JSON.parse(v.snap);
    if (!h || !v || marker !== h.version || v.version !== marker || snapshot?.id !== c.id ||
      signature(snapshot) !== h.signature || signature(c) !== h.signature) { b.invalidMetadata++; continue; }
    b.validHead++;
    const rows = previousFacts(mem,c);
    check(Array.isArray(rows));
    b.storedCandidates += rows.filter(l=>l.candidate).length;
    b.storedOrdinaryLinks += rows.filter(l=>!l.candidate && l.field !== 'label').length;
    b.revokedLinks += revoked.get(c.id,h.version).n;
    if (!rows.length) b.noLinkCards++;
    for (const f of factBindings(mem,c)) {
      if (f.field === 'label') continue;
      if (f.refs.some(p=>!recalled.get(k,p.mid) && projectionValid(store,k,[p]))) b.storedValidExact++;
    }
    // Multiple revisions can have a union of turn IDs, so do not replay their provenance.
    if (v.version !== 1) continue;
    b.firstRevision++;
    if (c.status !== 'active' || (c.expiresAt && c.expiresAt <= at)) continue;
    b.active++;
    const created = c.source?.createdAt;
    if (!positive(created) || created > c.updatedAt || isExcludedHistoryTime(exclusions,created) ||
       !livingMemoryScopeAllowed(policy,k)) continue;
    b.inPolicy++;
    const people = [...new Set(c.participants.filter(n=>n && n!=='机器人'))];
    b[people.length===1?'personal':people.length?'multiple':'noPerson']++;
    const all = factsOf(c);
    const fields = [...all.values()].filter(f=>f.field !== 'label');
    const unique = new Set(fields.map(f=>f.text));
    b.fieldSentences += fields.length;
    b.labels += all.size-fields.length;
    b.uniqueSentences += unique.size;
    let useful = false;
    for (const t of unique) {
      if (/\d/u.test(t.normalize('NFKC'))) b.withArabicDigits++;
      if (numeric(t)) b.numeric++;
      else if (safeRecallText(t,cfg)) { b.safeOrdinary++; useful = true; }
    }
    if (useful) b.cardsWithUsableSentences++;
    const ids = [...new Set(c.source.turnIds || [])];
    b.linkedTurns += ids.length;
    const batch = [];
    let complete = ids.length > 0 && ids.length === c.source.turnCount;
    for (const id of ids) {
      const t = getTurn.get(id), stored = t && JSON.parse(t.p)?.lines;
      if (!t || !Array.isArray(stored) || t.k !== k || !positive(t.t) || t.t > created) {
        complete=false; continue;
      }
      b.foundTurns++;
      const lines=[];
      for (const l of stored) {
        if (l?.role === 'assistant' && typeof l.text === 'string') { b.assistantLines++; lines.push(l); }
        else if (l?.role === 'user') {
          const row = rebuild(b,k,l,t.t);
          if (row) lines.push(row); else complete=false;
        } else complete=false;
      }
      batch.push({turnId:id,lines});
    }
    const {refs,waiting} = prepareCapture(store,batch,16000);
    if (waiting.length || !complete) b.incompleteBatches++;
    check(projectionValid(store,k,refs));
    b.preparedRefs += refs.length;
    b.uniqueValidRows += new Set(refs.map(x=>x.id)).size;
    if (refs.length) b.cardsWithAuthoredText++;
    const names = new Set(), authors = new Set();
    for (const ref of refs) {
      const name = store.findByLocalId(k,ref.id).senderName?.trim();
      if (people.includes(name)) {
        b.sameNameRows++; names.add(name); authors.add(ref.senderId);
      }
    }
    b.matchingParticipants += names.size;
    b.distinctMatchingAuthors += authors.size;
    if (new Set(refs.map(x=>x.senderId)).size > 1) b.severalAuthors++;
    const sources = factSources(c,{messageStore:store,sourceRefs:refs});
    b.eligibleSources += sources.length;
    if (sources.length && people.length === 1) b.cardsWithSingleOwnerSource++;
    // Diagnostic near misses never confer proof. A substring or an assistant echo
    // cannot replace a complete authored statement by the expected speaker.
    const bots = batch.flatMap(t => t.lines.filter(l => l.role === 'assistant').map(l=>l.text));
    b.authoredWithArabicDigits += sources.filter(s => /\d/u.test(s.own.normalize('NFKC'))).length;
    const literal = t => t.trim().replace(/[。！!]+$/u,'').trim();
    for (const t of unique) {
      const claim = statementOf(t,people.length===1 ? people[0] : '');
      const exact = sources.some(s=>matchesFact(claim,s.own));
      if (bots.some(s=>matchesFact(claim,s))) {
        b.uniqueAssistantMatches++;
        if (!exact) b.assistantOnlyMatches++;
      }
      const val = literal(claim);
      if (!exact && val.length>=4 && sources.some(s=>s.own.includes(val))) {
        if (numeric(t)) b.numericFragments++; else b.ordinaryFragments++;
      }
    }
    const matches = factLinks(c,sources,store);
    if (!matches.length) b.replayNoLinks++;
    const exact=new Set(),nums=new Set();
    for (const link of matches) {
      if (link.candidate) { b.numericCandidateLinks++; continue; }
      if (link.field === 'label') continue;
      b.exactFieldLinks++;
      const t=all.get(link.key).text;
      if (numeric(t)) nums.add(t); else if (safeRecallText(t,cfg)) exact.add(t);
    }
    b.exactOrdinaryUnique += exact.size;
    b.exactNumericUnique += nums.size;
    if (exact.size || nums.size) b.cardsWithExactMatch++;
  }
  for (const b of Object.values(report)) {
    check(b.userLines === ['missingIdentity','missingRows','withdrawn','corrected','rejected','ambiguous','changed','validAuthored'].reduce((n,k)=>n+b[k],0));
    check(Object.values(b).every(n=>Number.isSafeInteger(n)&&n>=0));
  }
  return report;
}

async function run() {
  check(process.argv.length === 6);
  const [app,dir] = process.argv.slice(2,4).map(s=>resolve(s));
  const [cut,at] = process.argv.slice(4).map(Number);
  check(positive(cut) && positive(at) && cut<=at && app!==dir);
  for (const p of [app,dir]) check(realpathSync(p)===p && lstatSync(p).isDirectory());
  check(lstatSync(dir).uid===process.getuid() && (lstatSync(dir).mode&0o7777)===0o700);
  const names=['messages.sqlite','living-memory.sqlite','config.json','history-exclusions.json'];
  check(readdirSync(dir).length===names.length);
  for (const f of names) {
    const s=lstatSync(join(dir,f));
    check(s.isFile() && s.nlink===1 && s.uid===process.getuid() && (s.mode&0o7777)===0o600);
  }
  const db=open(dir,'messages');
  try {
    const mem=open(dir,'living-memory');
    try { return await scan(app,dir,db,mem,cut,at); }
    finally {mem.close();}
  } finally {db.close();}
}
try { console.log(JSON.stringify(await run())); }
catch { process.stderr.write('Detached audit unavailable. Verify snapshot, policy and app.\n'); process.exitCode=1; }
