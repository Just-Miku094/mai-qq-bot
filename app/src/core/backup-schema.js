// Declarative, read-only checks. Do not run the constructors/migrations against
// the proposed data. Missing constraints cannot be repaired by CREATE IF NOT EXISTS.
function requireSchema(value) {
  if (!value) throw Object.assign(new Error('schema'), { code: 'schema' });
}

function table(db, name, pk, text, integer = '', extra = {}) {
  const t = db.prepare("SELECT type FROM pragma_table_list WHERE schema='main' AND name=?").get(name);
  requireSchema(t?.type === 'table');
  const cols = db.prepare('SELECT * FROM pragma_table_xinfo(?)').all(name);
  const keys = cols.filter(c => c.pk).sort((a, b) => a.pk - b.pk);
  requireSchema(keys.map(c => c.name).join(' ') === pk);
  const recognized = new Set();
  for (const [kind, names] of Object.entries({ TEXT: text, INTEGER: integer, ...extra })) {
    for (const field of names.split(' ').filter(Boolean)) {
      const nullable = field.startsWith('?');
      const c = cols.find(x => x.name === (nullable ? field.slice(1) : field));
      requireSchema(c && !c.hidden && c.type.toUpperCase() === kind && (nullable ? !c.notnull || c.pk : c.notnull));
      recognized.add(c.name);
    }
  }
  // A new mandatory column with no default would make existing inserts fail.
  requireSchema(cols.every(c => recognized.has(c.name) || (!c.hidden && (!c.notnull || c.dflt_value !== null))));
}

function unique(db, name, fields, lease = false) {
  const indexes = db.prepare('SELECT * FROM pragma_index_list(?)').all(name);
  requireSchema(indexes.some(idx => {
    if (!idx.unique || !!idx.partial !== lease) return false;
    const cols = db.prepare('SELECT name,coll FROM pragma_index_xinfo(?) WHERE key=1 ORDER BY seqno').all(idx.name);
    if (cols.map(c => c.name).join(' ') !== fields || !cols.every(c => c.coll.toUpperCase() === 'BINARY')) return false;
    if (!lease) return true;
    const { sql } = db.prepare("SELECT sql FROM sqlite_schema WHERE type='index' AND name=?").get(idx.name);
    return /^create unique index one_lease_per_chat on runs\s*\(chat_key\) where state\s*=\s*'leased'$/.test(sql.replace(/\s+/g, ' ').replace(/^[^']+/, s => s.toLowerCase()));
  }));
}

function cascade(db, tableName, from, target, to) {
  const keys = db.prepare('SELECT * FROM pragma_foreign_key_list(?)').all(tableName);
  requireSchema(keys.some(k => k.from === from && k.table === target && k.to === to && k.on_delete === 'CASCADE'));
}

function exists(db, name) {
  return !!db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?').get(name);
}

function messages(db) {
  requireSchema(!db.prepare(`SELECT 1 FROM sqlite_schema WHERE type='trigger'
    AND name NOT IN ('keep_recalled_message','clear_changed_picture_notes') LIMIT 1`).get());
  table(db, 'chats', 'chat_key', '?chat_key', 'next_id message_count');
  table(db, 'messages', 'chat_key id',
    'chat_key ?mid ?sender_id ?sender_name text ?reply media target_user_id event_kind state ?lease_id ?error release_state',
    'id ts self mentions_self attempts available_at deferred_at');
  unique(db, 'messages', 'chat_key mid');
  const defaults = Object.fromEntries(db.prepare('SELECT name,dflt_value FROM pragma_table_info(?)')
    .all('messages').map(c => [c.name, c.dflt_value]));
  requireSchema(defaults.deferred_at === '0' && defaults.release_state === "''" && defaults.event_kind === "'message'");
  const chats = Object.fromEntries(db.prepare('SELECT name,dflt_value FROM pragma_table_info(?)')
    .all('chats').map(c => [c.name, c.dflt_value]));
  requireSchema(chats.next_id === '1' && chats.message_count === '0');
  table(db, 'runs', 'id', '?id chat_key state ?error', 'expires_at');
  unique(db, 'runs', 'chat_key', true);
  table(db, 'outbox', 'id', '?id ?run_id chat_key state payload ?message_id ?error', 'created_at');
  table(db, 'effects', 'id', '?id kind chat_key idem_key state detail', 'created_at settled_at');
  unique(db, 'effects', 'kind idem_key');
  table(db, 'migrations', 'name', '?name');
  table(db, 'conversation_threads', 'chat_key',
    '?chat_key thread_id mode state disposition topic participant_ids prompt_hash ?close_reason',
    'opened_at updated_at last_human_at last_agent_at engaged_until idle_deadline hard_deadline resume_armed_until expires_at last_message_id version transcript_chars prompt_tokens');
  table(db, 'thread_checkpoints', 'id', 'thread_id chat_key ?run_id state_json source_message_ids', '?id version created_at');
  table(db, 'thread_turns', 'id', 'thread_id chat_key ?run_id message_json', '?id sequence created_at');
  unique(db, 'thread_turns', 'thread_id sequence');
  const migrated = db.prepare("SELECT 1 FROM migrations WHERE name='corrected_sources'").get();
  // The oldest supported version predates picture notes as well as provenance.
  if (migrated || exists(db, 'picture_notes') || exists(db, 'clear_changed_picture_notes')) {
    table(db, 'picture_notes', 'chat_key source_id', 'chat_key topic detail labels', 'source_id response_id');
    unique(db, 'picture_notes', 'chat_key response_id');
    cascade(db, 'picture_notes', 'source_id', 'messages', 'id');
    cascade(db, 'picture_notes', 'response_id', 'messages', 'id');
    requireSchema(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name='clear_changed_picture_notes' AND tbl_name='messages'").get());
  }
  // Before source provenance both tables, trigger and migration marker were absent.
  if (migrated || ['recalled_messages', 'corrected_sources', 'keep_recalled_message'].some(n => exists(db, n))) {
    requireSchema(migrated);
    for (const name of ['recalled_messages', 'corrected_sources']) table(db, name, 'chat_key mid', 'chat_key mid');
    const trigger = db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name='keep_recalled_message' AND tbl_name='messages'").get();
    requireSchema(trigger?.sql.replace(/\s+/g, ' ') === "CREATE TRIGGER keep_recalled_message BEFORE DELETE ON messages WHEN OLD.event_kind='recalled' AND OLD.mid IS NOT NULL AND OLD.mid!='' BEGIN INSERT OR IGNORE INTO recalled_messages(chat_key,mid) VALUES(OLD.chat_key, OLD.mid); END");
  }
}

function memories(db) {
  table(db, 'memories', 'id', '?id scope_key type status summary content tags_json topics_json key_facts_json participants_json sentiment source_json entities_json relations_json search_text vector_status vector_error embedding_model',
    'vector_dimensions created_at updated_at expires_at archived_at', { REAL: 'importance confidence', BLOB: '?vector_blob' });
  table(db, 'turns', 'id', '?id scope_key session_id payload_json', 'created_at');
  table(db, 'memory_versions', 'memory_id version', 'memory_id reason snapshot_json', 'version created_at');
  if (exists(db, 'memory_fact_heads') || exists(db, 'memory_fact_refs')) {
    table(db, 'memory_fact_heads', 'memory_id', '?memory_id signature', 'version');
    table(db, 'memory_fact_refs', '', 'memory_id field fact_key chat_key mid sender_id digest', 'version candidate row_id ts start end revoked');
    unique(db, 'memory_fact_refs', 'memory_id version field fact_key digest');
    cascade(db, 'memory_fact_heads', 'memory_id', 'memories', 'id');
    cascade(db, 'memory_fact_refs', 'memory_id', 'memory_fact_heads', 'memory_id');
    requireSchema(!db.prepare(`SELECT 1 FROM memories m LEFT JOIN memory_fact_heads h ON h.memory_id=m.id
      WHERE json_extract(m.source_json,'$._factVersion') IS NOT h.version LIMIT 1`).get());
    requireSchema(!db.prepare('SELECT 1 FROM memory_fact_refs r JOIN memory_fact_heads h USING(memory_id) WHERE r.version!=h.version LIMIT 1').get());
  } else {
    requireSchema(!db.prepare("SELECT 1 FROM memories WHERE json_extract(source_json,'$._factVersion') IS NOT NULL LIMIT 1").get());
  }
}

function fish(db) {
  table(db, 'budget', 'id', 'state', '?id');
  const rows = db.prepare('SELECT id,state FROM budget LIMIT 2').all();
  requireSchema(rows.length <= 1);
  if (!rows.length) return;
  const state = JSON.parse(rows[0].state);
  requireSchema(rows[0].id === 1 && Array.isArray(state.times) && state.times.length <= 6 && state.times.every(Number.isFinite)
    && [state.ticket, state.lease, state.blocked, state.streak].every(Number.isFinite));
}

function video(db) {
  const schema = db.prepare("SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name").all();
  requireSchema(schema.length === 2 && schema[0].sql === 'CREATE TABLE keyring (id INTEGER PRIMARY KEY CHECK(id=1), secret BLOB NOT NULL CHECK(length(secret)=32)) STRICT'
    && schema[1].sql === 'CREATE TABLE tickets (token BLOB PRIMARY KEY CHECK(length(token)=32), scope BLOB NOT NULL CHECK(length(scope)=32), at INTEGER NOT NULL CHECK(at>=0)) STRICT');
  requireSchema(db.prepare('PRAGMA journal_mode').get().journal_mode === 'delete');
  requireSchema(db.prepare('SELECT COUNT(*) AS n FROM keyring WHERE id=1').get().n === 1);
  const { count, latest } = db.prepare('SELECT COUNT(*) AS count,MAX(at) AS latest FROM tickets').get();
  requireSchema(count <= 12 && (latest === null || latest <= Date.now()));
}

export const businessSchemas = new Map([
  ['messages.sqlite', messages],
  ['living-memory/living-memory.sqlite', memories],
  ['fish-voice.sqlite', fish],
  ['video-watch/tickets.sqlite', video],
  ['incident-pilot.sqlite', db => {
    table(db, 'incidents', 'id', '?id fingerprint code category severity source chat_key session_id operation_id state safe_message details_json stack_hash notify_state notify_error resolution',
      'count first_at last_at notified_at acknowledged_at resolved_at version');
  }],
  ['relationship-pilot.sqlite', db => {
    table(db, 'relationship_states', 'uin', '?uin evaluator_version reducer_version policy_version',
      'friction_updated_at message_count active_days direct_interactions chat_count last_interaction_at last_evaluated_at created_at updated_at',
      { REAL: 'familiarity affinity friction' });
    table(db, 'relationship_events', 'id', '?id uin event_type summary evidence_ids source_chat_keys dedupe_key evaluator_version',
      'polarity created_at applied_at', { REAL: 'strength confidence delta_affinity delta_friction' });
    unique(db, 'relationship_events', 'dedupe_key');
  }],
  ['identity-pilot.sqlite', db => {
    table(db, 'people', 'uin', '?uin primary_name profile_json',
      'first_seen_at last_seen_at message_count chat_count is_friend legacy_memory_count profile_updated_at created_at updated_at');
    table(db, 'identity_sources', 'uin chat_key', 'uin chat_key', 'message_count first_seen_at last_seen_at');
    table(db, 'identity_aliases', 'uin chat_key alias', 'uin chat_key alias', 'seen_count first_seen_at last_seen_at');
    for (const name of ['identity_sources', 'identity_aliases']) cascade(db, name, 'uin', 'people', 'uin');
  }],
  ['memory/search.sqlite', db => {
    table(db, 'meta', 'key', '?key value');
    const t = db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='memory_fts'").get();
    requireSchema(/^CREATE VIRTUAL TABLE memory_fts USING fts5\(/i.test(t?.sql || ''));
    db.prepare('SELECT doc_id,user_id,name,content,kind,created_at,observed_at,origin,sources,tokens FROM memory_fts LIMIT 0').all();
  }]
]);
