import { ensureCancelReasonColumn } from './identity-asset-deletion.js';

function ensureColumn(db, table, name, definition) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  if (columns.some((column) => column.name === name)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
}

function initializeIdentitySchema(db) {
  // journal_mode/synchronous 是本库既有持久化口径；busy_timeout/foreign_keys 由 core/sqlite.js 统一设置
  db.exec(`
      CREATE TABLE IF NOT EXISTS people (
        uin TEXT PRIMARY KEY,
        primary_name TEXT NOT NULL DEFAULT '',
        first_seen_at INTEGER NOT NULL DEFAULT 0,
        last_seen_at INTEGER NOT NULL DEFAULT 0,
        message_count INTEGER NOT NULL DEFAULT 0,
        chat_count INTEGER NOT NULL DEFAULT 0,
        is_friend INTEGER NOT NULL DEFAULT 0,
        legacy_memory_count INTEGER NOT NULL DEFAULT 0,
        profile_json TEXT NOT NULL DEFAULT '{}',
        profile_updated_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS identity_sources (
        uin TEXT NOT NULL,
        chat_key TEXT NOT NULL,
        message_count INTEGER NOT NULL DEFAULT 0,
        first_seen_at INTEGER NOT NULL DEFAULT 0,
        last_seen_at INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (uin, chat_key),
        FOREIGN KEY (uin) REFERENCES people(uin) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS identity_aliases (
        uin TEXT NOT NULL,
        chat_key TEXT NOT NULL,
        alias TEXT NOT NULL,
        seen_count INTEGER NOT NULL DEFAULT 0,
        first_seen_at INTEGER NOT NULL DEFAULT 0,
        last_seen_at INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (uin, chat_key, alias),
        FOREIGN KEY (uin) REFERENCES people(uin) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS legacy_memory_refs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        uin TEXT NOT NULL,
        chat_key TEXT NOT NULL,
        content TEXT NOT NULL,
        observed_at INTEGER NOT NULL DEFAULT 0,
        source_file TEXT NOT NULL DEFAULT '',
        UNIQUE (uin, chat_key, content),
        FOREIGN KEY (uin) REFERENCES people(uin) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS identity_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS identity_asset_overrides (
        uin TEXT PRIMARY KEY,
        primary_name TEXT NOT NULL DEFAULT '',
        profile_json TEXT NOT NULL DEFAULT '{}',
        is_friend INTEGER,
        source_chat_key TEXT NOT NULL DEFAULT '',
        deleted INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS friend_proposals (
        id TEXT PRIMARY KEY,
        uin TEXT NOT NULL,
        source_chat_key TEXT NOT NULL,
        reason_code TEXT NOT NULL,
        reason TEXT NOT NULL,
        verification_message TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL,
        decided_at INTEGER NOT NULL DEFAULT 0,
        decided_by TEXT NOT NULL DEFAULT '',
        notified_at INTEGER NOT NULL DEFAULT 0,
        notify_error TEXT NOT NULL DEFAULT '',
        cooldown_until INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS incoming_friend_requests (
        id TEXT PRIMARY KEY,
        request_flag TEXT NOT NULL UNIQUE,
        uin TEXT NOT NULL,
        comment TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending',
        decision TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        decided_at INTEGER NOT NULL DEFAULT 0,
        decided_by TEXT NOT NULL DEFAULT '',
        notified_at INTEGER NOT NULL DEFAULT 0,
        notify_error TEXT NOT NULL DEFAULT '',
        action_attempt_id TEXT NOT NULL DEFAULT '',
        action_started_at INTEGER NOT NULL DEFAULT 0,
        action_completed_at INTEGER NOT NULL DEFAULT 0,
        action_error TEXT NOT NULL DEFAULT '',
        whitelist_applied INTEGER NOT NULL DEFAULT 0,
        whitelist_error TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS friend_opportunities (
        id TEXT PRIMARY KEY,
        account_uin TEXT NOT NULL,
        uin TEXT NOT NULL,
        source_chat_key TEXT NOT NULL,
        parent_session_id TEXT NOT NULL DEFAULT '',
        trigger_key TEXT NOT NULL UNIQUE,
        trigger_message_ids TEXT NOT NULL DEFAULT '[]',
        trigger_reason TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        probability REAL NOT NULL DEFAULT 0,
        random_value REAL NOT NULL DEFAULT 0,
        eligibility_json TEXT NOT NULL DEFAULT '{}',
        config_json TEXT NOT NULL DEFAULT '{}',
        review_json TEXT NOT NULL DEFAULT '{}',
        usage_json TEXT NOT NULL DEFAULT '{}',
        model TEXT NOT NULL DEFAULT '',
        proposal_id TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        started_at INTEGER NOT NULL DEFAULT 0,
        completed_at INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS identity_people_recent ON people(last_seen_at DESC);
      CREATE INDEX IF NOT EXISTS identity_sources_chat ON identity_sources(chat_key, last_seen_at DESC);
      CREATE INDEX IF NOT EXISTS identity_memories_person ON legacy_memory_refs(uin, observed_at DESC);
      CREATE INDEX IF NOT EXISTS friend_proposals_recent
        ON friend_proposals(status, created_at DESC);
      CREATE INDEX IF NOT EXISTS friend_proposals_person
        ON friend_proposals(uin, created_at DESC);
      CREATE INDEX IF NOT EXISTS incoming_friend_requests_recent
        ON incoming_friend_requests(status, created_at DESC);
      CREATE INDEX IF NOT EXISTS friend_opportunities_recent
        ON friend_opportunities(created_at DESC);
      CREATE INDEX IF NOT EXISTS friend_opportunities_person
        ON friend_opportunities(account_uin, uin, created_at DESC);
      CREATE INDEX IF NOT EXISTS friend_opportunities_status
        ON friend_opportunities(status, created_at DESC);
    `);
  ensureColumn(
    db,
    'friend_proposals',
    'dispatch_attempt_id',
    "TEXT NOT NULL DEFAULT ''"
  );
  ensureColumn(
    db,
    'friend_proposals',
    'dispatch_started_at',
    'INTEGER NOT NULL DEFAULT 0'
  );
  ensureColumn(
    db,
    'friend_proposals',
    'dispatched_at',
    'INTEGER NOT NULL DEFAULT 0'
  );
  ensureColumn(
    db,
    'friend_proposals',
    'dispatch_error',
    "TEXT NOT NULL DEFAULT ''"
  );
  ensureColumn(
    db,
    'friend_proposals',
    'opportunity_id',
    "TEXT NOT NULL DEFAULT ''"
  );
  ensureCancelReasonColumn(db);
  const now = Date.now();
  db.prepare(`
      UPDATE friend_proposals
      SET status='held_unknown',
        dispatch_error=CASE
          WHEN dispatch_error='' THEN '服务在发送结果确认前重启'
          ELSE dispatch_error
        END,
        updated_at=?
      WHERE status='dispatching'
    `).run(now);
  db.prepare(`
      UPDATE incoming_friend_requests
      SET status='held_unknown',
        action_error=CASE
          WHEN action_error='' THEN '服务在好友请求处理结果确认前重启'
          ELSE action_error
        END,
        updated_at=?
      WHERE status='deciding'
    `).run(now);
  db.prepare(`
      UPDATE friend_opportunities
      SET status='interrupted',
        reason=CASE
          WHEN reason='' THEN '服务在好友评估完成前重启'
          ELSE reason
        END,
        completed_at=?,
        updated_at=?
      WHERE status IN ('queued','reviewing')
    `).run(now, now);
}

export {
  initializeIdentitySchema
};
