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

function counters() {
  return { active: 0, single: 0, sameSpeakerWindow: 0, sameSpeakerSources: 0,
    ordinary: 0, summary: 0, content: 0, keyFacts: 0,
    numericCandidateOnly: 0, noEvidence: 0, unapproved: 0 };
}

// Fields can overlap. The three outcomes partition all active cards.
// Neither a standalone label nor a numeric candidate proves ordinary text.
function count(result, links) {
  const regular = new Set(links.filter(l => !l.candidate && l.field !== 'label').map(l => l.field));
  if (regular.size) {
    result.ordinary++;
    for (const field of ['summary', 'content', 'keyFacts']) if (regular.has(field)) result[field]++;
  } else {
    result.unapproved++;
    if (links.some(l => l.candidate && l.field !== 'label')) result.numericCandidateOnly++;
    else result.noEvidence++;
  }
}

async function measure(app, policy, db, mem) {
  const load = file => import(pathToFileURL(join(app, 'src', 'living-memory', file)));
  const { factSources, factLinks } = await load('fact-match.js');
  const { previousFacts } = await load('fact-store.js');
  const { sourceRef, readSource, registerSourceContext } = await load('fact-source.js');
  const { safeRecallText } = await load('focus.js');
  const { LivingMemoryStore } = await load('store.js');
  const { readHistoryExclusions } = await load('../core/history-exclusions.js');
  readHistoryExclusions(policy);
  const cfg = JSON.parse(readFileSync(join(policy, 'config.json'), 'utf8'));
  check(cfg && typeof cfg === 'object' && !Array.isArray(cfg));
  const byId = db.prepare(`SELECT id,mid,sender_name AS senderName,sender_id AS senderId,ts,text
    FROM messages WHERE chat_key=? AND id=?`);
  const messages = { db, findByLocalId: (scope, id) => byId.get(scope, id) };
  registerSourceContext(messages, { dataDir: policy, getConfig: () => cfg });
  const cards = Object.assign(Object.create(LivingMemoryStore.prototype), { db: mem });
  const nearby = db.prepare(`SELECT id,mid,sender_id AS senderId FROM messages
    WHERE chat_key=? AND self=0 AND state='acked' AND event_kind='message'
      AND ts BETWEEN ? AND ? AND sender_name=? AND length(text)<=1800 ORDER BY ts DESC LIMIT 40`);
  // Reject collisions even outside the most recent 40 eligible messages.
  const collision = db.prepare(`SELECT 1 FROM messages WHERE chat_key=? AND self=0
    AND ts BETWEEN ? AND ? AND sender_name=? AND sender_id IS NOT ? LIMIT 1`);

  function windowSources(card, name) {
    const at = card.source?.createdAt;
    if (!Number.isSafeInteger(at) || at <= 0) return [];
    const args = [card.scopeKey, at - 30 * 60 * 1000, at, name];
    const rows = nearby.all(...args);
    if (!rows.length || collision.get(...args, rows[0].senderId)) return [];
    return rows.map(row => sourceRef(messages, card.scopeKey, row))
      .filter(ref => ref && safeRecallText(readSource(messages, ref), cfg));
  }

  function storedEvidence(card, rows) {
    // previousFacts already checks current revision, signature and revocation.
    // Recheck every saved slice, then match from the original full message.
    // Only retain the exact field, fact, digest and candidate flag on disk.
    const refs = new Map(), saved = new Set();
    for (const row of rows) {
      if (row.chat_key !== card.scopeKey || row.field === 'label') continue;
      const ref = { chatKey: row.chat_key, id: row.row_id, mid: row.mid, ts: row.ts,
        senderId: row.sender_id, start: row.start, end: row.end, digest: row.digest };
      const own = readSource(messages, ref);
      if (!own || !safeRecallText(own, cfg)) continue;
      const full = sourceRef(messages, card.scopeKey, ref);
      if (!full) continue;
      refs.set(full.id, full);
      saved.add(JSON.stringify([row.field, row.fact_key, row.digest, row.candidate]));
    }
    const sources = factSources(card, { messageStore: messages, sourceRefs: [...refs.values()] });
    const links = factLinks(card, sources, messages).filter(l =>
      saved.has(JSON.stringify([l.field, l.key, l.ref.digest, l.candidate])));
    return { sources, links };
  }

  const legacySimulated = counters(), managedStored = counters();
  for (const { id } of mem.prepare("SELECT id FROM memories WHERE status='active'").iterate()) {
    const card = cards.getMemory(id);
    check(card?.id === id);
    // Only null means legacy. Missing or inconsistent managed proof stays empty.
    const rows = previousFacts(mem, card);
    const result = rows === null ? legacySimulated : managedStored;
    result.active++;
    const users = card.participants.filter(n => n && n !== '机器人');
    if (users.length !== 1) {
      count(result, []);
      continue;
    }
    result.single++;
    const sourceRefs = windowSources(card, users[0]);
    if (sourceRefs.length) result.sameSpeakerWindow++;
    if (rows === null) {
      const sources = factSources(card, { messageStore: messages, sourceRefs });
      if (sources.length) result.sameSpeakerSources++;
      count(result, factLinks(card, sources, messages));
    } else {
      const { sources, links } = storedEvidence(card, rows);
      if (sources.length) result.sameSpeakerSources++;
      count(result, links);
    }
  }
  return { legacySimulated, managedStored };
}

async function run(args) {
  check(args.length === 3);
  const app = directory(args[0], false);
  const policy = directory(args[1]), snapshot = directory(args[2]);
  check(new Set([app, policy, snapshot]).size === 3);
  check(lstatSync(join(policy, 'history-exclusions.json')).isFile());
  const db = openCopy(snapshot, 'messages');
  try {
    const mem = openCopy(snapshot, 'living-memory');
    try { return await measure(app, policy, db, mem); }
    finally { mem.close(); }
  } finally { db.close(); }
}

try {
  console.log(JSON.stringify(await run(process.argv.slice(2))));
} catch {
  // Stack traces and SQLite/JSON diagnostics may contain local data.
  process.stderr.write('Coverage unavailable. Check private copies and application compatibility.\n');
  process.exitCode = 1;
}
