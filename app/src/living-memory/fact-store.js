import { clampInt } from './util.js';
import { containsNumbers, factsOf, signature } from './fact-match.js';
import { sourceRetired } from './fact-source.js';
export { factSpan, matchesFact, factSentences } from './fact-match.js';

// These tables describe ONLY the current card revision. A managed card retains
// its own version marker even if its side tables are rebuilt empty. It must
// never then be mistaken for a legacy card with a time-window fallback.
export function initFacts(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_fact_heads (
      memory_id TEXT PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE,
      version INTEGER NOT NULL, signature TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS memory_fact_refs (
      memory_id TEXT NOT NULL REFERENCES memory_fact_heads(memory_id) ON DELETE CASCADE,
      version INTEGER NOT NULL, field TEXT NOT NULL, fact_key TEXT NOT NULL,
      candidate INTEGER NOT NULL, chat_key TEXT NOT NULL, row_id INTEGER NOT NULL,
      mid TEXT NOT NULL, sender_id TEXT NOT NULL, ts INTEGER NOT NULL,
      start INTEGER NOT NULL, end INTEGER NOT NULL, digest TEXT NOT NULL,
      revoked INTEGER NOT NULL DEFAULT 0,
      UNIQUE(memory_id,version,field,fact_key,digest)
    );
    CREATE INDEX IF NOT EXISTS idx_fact_reverse ON memory_fact_refs(chat_key,mid,revoked);
  `);
}

// Short, nestable memory-only writes. Never hold this lock while reading the
// message store, waiting for the model or refreshing vectors.
export function factWrite(db, write) {
  const timeout = db.prepare('PRAGMA busy_timeout').get().timeout;
  try {
    if (timeout > 12) db.exec('PRAGMA busy_timeout=12');
    db.exec('SAVEPOINT living_memory_facts');
    try {
      const result = write();
      db.exec('RELEASE living_memory_facts');
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK TO living_memory_facts; RELEASE living_memory_facts'); } catch { /* already rolled back */ }
      throw error;
    }
  } finally {
    if (timeout > 12) db.exec('PRAGMA busy_timeout=' + timeout);
  }
}

function refOf(row) {
  return { chatKey: row.chat_key, id: row.row_id, mid: row.mid, senderId: row.sender_id,
    ts: row.ts, start: row.start, end: row.end, digest: row.digest };
}

const readers = new WeakMap();
function queries(db) {
  if (!readers.has(db)) readers.set(db, {
    head: db.prepare(`SELECT h.version,h.signature,
        CASE WHEN json_valid(m.source_json) THEN json_extract(m.source_json,'$._factVersion') ELSE -1 END AS marker
      FROM memories AS m LEFT JOIN memory_fact_heads AS h ON h.memory_id=m.id WHERE m.id=?`),
    links: db.prepare('SELECT * FROM memory_fact_refs WHERE memory_id=? AND version=? AND revoked=0')
  });
  return readers.get(db);
}

function validLinks(db, card) {
  // Immutable, pre-migration replay views do not run #migrate. Only a
  // genuinely legacy source can use the independent full-sentence check.
  if (!readers.has(db)) {
    const n = db.prepare("SELECT count(*) n FROM sqlite_schema WHERE type='table' AND name IN ('memory_fact_heads','memory_fact_refs')").get().n;
    if (n !== 2) {
      if (n) return [];
      const record = db.prepare("SELECT json_valid(source_json) AND json_type(source_json,'$._factVersion') IS NULL AS legacy FROM memories WHERE id=?").get(card.id);
      return record?.legacy === 1 ? null : [];
    }
  }
  const { head, links } = queries(db);
  const active = head.get(card.id);
  if (!active) return [];
  if (!active.version && active.marker == null) return null;
  if (active.version !== active.marker || active.signature !== signature(card)) return [];
  return links.all(card.id, active.version);
}

export function factBindings(db, card) {
  const rows = validLinks(db, card);
  if (!rows?.length) return rows;
  const facts = factsOf(card);
  const matches = new Map();
  for (const row of rows) {
    if (row.candidate || card.scopeKey !== row.chat_key) continue;
    const fact = facts.get(row.fact_key);
    if (!fact || fact.field !== row.field) continue;
    if (!matches.has(fact.key)) matches.set(fact.key, { field: fact.field, text: fact.text, refs: [] });
    matches.get(fact.key).refs.push(refOf(row));
  }
  // Index traversal order is a digest order, not the order in the source card.
  return [...facts.keys()].filter(key => matches.has(key)).map(key => matches.get(key));
}

// The numeric verifier can reconstruct one tuple from an authored table.
// Do not let a different attribute, another object, or a reversed change
// borrow the same numbers from another field of a merged card.
function represents(text, sentence) {
  if (!containsNumbers(text, sentence)) return false;
  const fold = s => s.normalize('NFKC').trim().replace(/[。!;]+$/u, '');
  const target = fold(sentence);
  const original = fold(text);
  if (original.split(';').some(part => fold(part) === target)) return true;
  const edit = target.match(/^([\p{Script=Han}]{3,16})的([\p{Script=Han}]{2,6})(\d{1,4})改为(\d{1,4})$/u);
  if (!edit) return false;
  const [, topic, field, from, to] = edit;
  return original.split(';').some(part => {
    const cells = part.split(',');
    return cells[0].includes(topic) && cells.some(cell => {
      const m = cell.trim().replace(/\)$/u, '').match(/^([\p{Script=Han}]{2,6})(\d{1,4})(?:修改为|调整到|调整为|设置为|调到|调成|调为|改成|改到|改为|变为|设为|改|→)(\d{1,4})$/u);
      return m && m[1] === field && m[2] === from && m[3] === to;
    });
  });
}

// This is ONLY a scope for the existing independent numeric verifier. Neither
// a number nor membership in a batch is sufficient authorization to project.
export function factCandidates(db, card, sentence) {
  const rows = validLinks(db, card);
  if (!rows?.length) return rows;
  const facts = factsOf(card);
  const result = new Map();
  for (const row of rows) {
    const fact = facts.get(row.fact_key);
    if (!fact || fact.field === 'label' || fact.field !== row.field || card.scopeKey !== row.chat_key) continue;
    if (represents(fact.text, sentence)) result.set(row.digest, refOf(row));
  }
  return [...result.values()];
}

export function mergeAllowed(db, prior, incoming) {
  const rows = validLinks(db, prior);
  if (rows == null) return false;
  if (!rows.length || !incoming.length) return !rows.length && !incoming.length;
  const authors = new Set([...rows.map(r => r.sender_id), ...incoming.map(item => item.ref.senderId)]);
  return authors.size === 1;
}

export function previousFacts(db, previous) {
  return previous ? validLinks(db, previous) : null;
}

export function replaceFacts(db, saved, previous, version, fresh, linksBefore) {
  const retained = previous && saved.scopeKey === previous.scopeKey && saved.type === previous.type
    && JSON.stringify(previous.participants) === JSON.stringify(saved.participants)
    ? linksBefore || [] : [];
  const wanted = factsOf(saved);
  const links = new Map();
  // A changed fact or a previously revoked source cannot be inherited. New
  // links were computed against the incoming card alone, before the union.
  for (const link of [...fresh, ...retained.map(row => ({
    key: row.fact_key, field: row.field, ref: refOf(row), candidate: row.candidate
  }))]) {
    if (wanted.get(link.key)?.field !== link.field || link.ref.chatKey !== saved.scopeKey) continue;
    if (!links.has(link.key)) links.set(link.key, new Map());
    const unique = links.get(link.key);
    if (unique.size < 12) unique.set(link.ref.digest, link);
  }
  db.prepare('DELETE FROM memory_fact_heads WHERE memory_id=?').run(saved.id);
  db.prepare('INSERT INTO memory_fact_heads(memory_id,version,signature) VALUES(?,?,?)')
    .run(saved.id, version, signature(saved));
  const insert = db.prepare(`INSERT INTO memory_fact_refs
    (memory_id,version,field,fact_key,candidate,chat_key,row_id,mid,sender_id,ts,start,end,digest)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  for (const group of links.values()) {
    for (const { field, key, candidate, ref } of group.values()) {
      insert.run(saved.id, version, field, key, candidate, ref.chatKey, ref.id, ref.mid,
        ref.senderId, ref.ts, ref.start, ref.end, ref.digest);
    }
  }
}

export function invalidateFacts(db, chatKey, mid) {
  if (!chatKey || mid == null) return 0;
  return factWrite(db, () => db.prepare(
    'UPDATE memory_fact_refs SET revoked=1 WHERE chat_key=? AND mid=? AND revoked=0'
  ).run(chatKey, String(mid)).changes);
}

export function repairFacts(db, messageStore, { cursor = 0, limit = 128 } = {}) {
  const size = clampInt(limit, 1, 256, 128);
  const start = Number.isSafeInteger(cursor) && cursor >= 0 ? cursor : 0;
  const rows = db.prepare('SELECT rowid AS pos,* FROM memory_fact_refs WHERE rowid>? ORDER BY rowid LIMIT ?')
    .all(start, size);
  const expired = rows.filter(row => !row.revoked && sourceRetired(messageStore, refOf(row)));
  const invalidated = !expired.length ? 0 : factWrite(db, () => {
    const revoke = db.prepare('UPDATE memory_fact_refs SET revoked=1 WHERE rowid=? AND digest=? AND revoked=0');
    return expired.reduce((n, row) => n + revoke.run(row.pos, row.digest).changes, 0);
  });
  return { scanned: rows.length, invalidated, cursor: rows.at(-1)?.pos ?? start, done: rows.length < size };
}
