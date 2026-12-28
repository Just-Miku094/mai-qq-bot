import { ensurePictureNotes } from './picture-notes.js';
import { entry, rememberCorrection } from './store-message.js';
import { transaction } from './store-transaction.js';
import { QUEUE_PREDICATE } from './store-queue-states.js';

function ensureColumn(db, table, name, definition) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  if (columns.some((column) => column.name === name)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
}

// WAL 下 synchronous=NORMAL 仍然保证崩溃一致性，只是掉电可能丢最近几条提交；
// 默认 FULL 保持原口径，磁盘 IOPS 紧张时由 store.sqliteSynchronous 切到 NORMAL（Issue #45）。
export function normalizeSynchronous(value) {
  return String(value || '').toUpperCase() === 'NORMAL' ? 'NORMAL' : 'FULL';
}

// The caller owns the only connection. Preserve bootstrap ordering on old databases.
export function initializeSchema(store, synchronous) {
  const { db } = store;
  // journal_mode/synchronous 是本库既有持久化口径（WAL 会产生 -wal/-shm，manage.sh backup
  // 对本库走一致性快照）；busy_timeout/foreign_keys 由 core/sqlite.js 统一设置
  db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=${normalizeSynchronous(synchronous)};
      CREATE TABLE IF NOT EXISTS chats (chat_key TEXT PRIMARY KEY, next_id INTEGER NOT NULL DEFAULT 1);
      CREATE TABLE IF NOT EXISTS messages (
        chat_key TEXT NOT NULL, id INTEGER NOT NULL, mid TEXT, ts INTEGER NOT NULL,
        sender_id TEXT, sender_name TEXT, text TEXT NOT NULL, self INTEGER NOT NULL DEFAULT 0,
        reply TEXT, media TEXT NOT NULL DEFAULT '[]',
        mentions_self INTEGER NOT NULL DEFAULT 0,
        target_user_id TEXT NOT NULL DEFAULT '',
        event_kind TEXT NOT NULL DEFAULT 'message',
        state TEXT NOT NULL DEFAULT 'pending', lease_id TEXT, attempts INTEGER NOT NULL DEFAULT 0,
        available_at INTEGER NOT NULL DEFAULT 0, error TEXT,
        deferred_at INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (chat_key, id), UNIQUE (chat_key, mid)
      );
      CREATE INDEX IF NOT EXISTS messages_pending ON messages(chat_key, state, available_at, id);
      -- 只给未处理的入站消息排队，按 id 翻页时不扫已读历史，也不按每页重排全部积压。
      CREATE INDEX IF NOT EXISTS messages_ready_by_id ON messages(chat_key,id)
        WHERE self=0 AND state='pending';
      -- getChatMeta 在每条入站消息和 5 秒 tick 上都会跑；failed/held 用更窄的 partial
      -- 索引，避免每次计数都扫整段会话历史。
      CREATE INDEX IF NOT EXISTS messages_failed ON messages(chat_key) WHERE state='failed';
      CREATE INDEX IF NOT EXISTS messages_held ON messages(chat_key) WHERE state='held';
      -- getChatMeta 取"最新一条"按 ts 排序（历史导入的 ts 可能乱序）；没有这个索引
      -- 时 SQLite 要对整个会话做临时排序。
      CREATE INDEX IF NOT EXISTS messages_chat_ts ON messages(chat_key, ts DESC, id DESC);
      -- 成员表/@昵称解析按 sender 取最新一条；没有它会在会话历史里反复求 MAX(id)。
      CREATE INDEX IF NOT EXISTS messages_member_latest ON messages(chat_key, sender_id, id DESC) WHERE self=0;
      -- 群聊/私聊共用上下文按 ts 跨会话取最新 N 条；不加这条会每次唤醒全表扫描 + 排序
      -- （messages_chat_ts 以 chat_key 开头，跨会话的 ORDER BY ts 用不上）。
      CREATE INDEX IF NOT EXISTS messages_ts ON messages(ts DESC, id DESC);
      -- appendSelf 跨会话去重按 mid 查自己发的消息；无此部分索引会在写事务内扫全表。
      CREATE INDEX IF NOT EXISTS messages_self_mid ON messages(mid) WHERE self=1 AND mid IS NOT NULL;
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, chat_key TEXT NOT NULL, state TEXT NOT NULL,
        expires_at INTEGER NOT NULL, error TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS one_lease_per_chat ON runs(chat_key) WHERE state='leased';
      -- 5 秒一次的 recoverExpired 全表扫（state='leased' AND expires_at<=?）：没有这个索引
      -- 时随 runs 行数线性变慢，而 runs 是全仓唯一没有回收纪律的账本（2026-10-07 复审）。
      CREATE INDEX IF NOT EXISTS runs_leased_expiry ON runs(state, expires_at);
      CREATE TABLE IF NOT EXISTS outbox (
        id TEXT PRIMARY KEY, run_id TEXT, chat_key TEXT NOT NULL,
        state TEXT NOT NULL, payload TEXT NOT NULL, message_id TEXT, error TEXT,
        created_at INTEGER NOT NULL DEFAULT 0
      );
      -- getChatMeta 每 5 秒扫 outbox(chat_key,state)；没有索引会随历史行线性变慢。
      CREATE INDEX IF NOT EXISTS outbox_chat_state ON outbox(chat_key, state);
      -- held 自动释放按 run_id 查这批外发是否已终结；没有它每个 held 批次都扫全表。
      CREATE INDEX IF NOT EXISTS outbox_run_state ON outbox(run_id, state);
      -- 全局 state 统计/年龄查询用；outbox_chat_state 以 chat_key 开头用不上。
      CREATE INDEX IF NOT EXISTS outbox_state_created ON outbox(state, created_at);
      CREATE TABLE IF NOT EXISTS conversation_threads (
        chat_key TEXT PRIMARY KEY, thread_id TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'threaded', state TEXT NOT NULL,
        disposition TEXT NOT NULL DEFAULT 'active',
        topic TEXT NOT NULL DEFAULT '', participant_ids TEXT NOT NULL DEFAULT '[]',
        opened_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        last_human_at INTEGER NOT NULL DEFAULT 0, last_agent_at INTEGER NOT NULL DEFAULT 0,
        engaged_until INTEGER NOT NULL DEFAULT 0, idle_deadline INTEGER NOT NULL DEFAULT 0,
        hard_deadline INTEGER NOT NULL DEFAULT 0, resume_armed_until INTEGER NOT NULL DEFAULT 0,
        expires_at INTEGER NOT NULL DEFAULT 0,
        last_message_id INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 1,
        prompt_hash TEXT NOT NULL DEFAULT '', transcript_chars INTEGER NOT NULL DEFAULT 0,
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        close_reason TEXT
      );
      CREATE INDEX IF NOT EXISTS conversation_threads_expiry
        ON conversation_threads(state, expires_at);
      CREATE TABLE IF NOT EXISTS thread_checkpoints (
        id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id TEXT NOT NULL,
        chat_key TEXT NOT NULL, run_id TEXT, version INTEGER NOT NULL,
        state_json TEXT NOT NULL, source_message_ids TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS thread_checkpoints_lookup
        ON thread_checkpoints(chat_key, thread_id, version DESC);
      CREATE TABLE IF NOT EXISTS thread_turns (
        id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id TEXT NOT NULL,
        chat_key TEXT NOT NULL, run_id TEXT, sequence INTEGER NOT NULL,
        message_json TEXT NOT NULL, created_at INTEGER NOT NULL,
        UNIQUE(thread_id, sequence)
      );
      CREATE INDEX IF NOT EXISTS thread_turns_lookup
        ON thread_turns(thread_id, sequence);
      CREATE TABLE IF NOT EXISTS migrations (name TEXT PRIMARY KEY);
      -- 出站副作用账本（docs/EFFECT-LEDGER.md）：所有"对外做了一件事"的操作
      -- 在执行前 planned、结果确定后结算；unknown 是终态，绝不自动重试。
      -- 与 outbox 的区别：outbox 只覆盖走发送队列的消息，账本覆盖日报/提醒/游戏终局等
      -- 业务动作，幂等键由业务给（如 digest:<群>:<日期>）。
      CREATE TABLE IF NOT EXISTS effects (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        chat_key TEXT NOT NULL DEFAULT '',
        idem_key TEXT NOT NULL,
        state TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        settled_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE UNIQUE INDEX IF NOT EXISTS effects_kind_idem ON effects(kind, idem_key);
      CREATE INDEX IF NOT EXISTS effects_state_created ON effects(state, created_at);
    `);
  ensureColumn(db, 'conversation_threads', 'mode', "TEXT NOT NULL DEFAULT 'threaded'");
  ensureColumn(db, 'conversation_threads', 'disposition', "TEXT NOT NULL DEFAULT 'active'");
  ensureColumn(db, 'conversation_threads', 'idle_deadline', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'conversation_threads', 'hard_deadline', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'conversation_threads', 'resume_armed_until', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'conversation_threads', 'prompt_hash', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'conversation_threads', 'transcript_chars', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'conversation_threads', 'prompt_tokens', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'messages', 'mentions_self', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'messages', 'target_user_id', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'messages', 'event_kind', "TEXT NOT NULL DEFAULT 'message'");
  // A pruned recall marker must still reject a late replay. The same trigger
  // protects both per-chat retention and the offline history maintenance CLI.
  db.exec(`CREATE TABLE IF NOT EXISTS recalled_messages (
      chat_key TEXT NOT NULL, mid TEXT NOT NULL, PRIMARY KEY(chat_key,mid)
    ) WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS keep_recalled_message BEFORE DELETE ON messages
      WHEN OLD.event_kind='recalled' AND OLD.mid IS NOT NULL AND OLD.mid!=''
    BEGIN
      INSERT OR IGNORE INTO recalled_messages(chat_key,mid) VALUES(OLD.chat_key, OLD.mid);
    END;`);
  db.exec(`CREATE TABLE IF NOT EXISTS corrected_sources (
    chat_key TEXT NOT NULL, mid TEXT NOT NULL, PRIMARY KEY(chat_key,mid)
  ) WITHOUT ROWID`);
  ensurePictureNotes(db);
  // 延迟富化（Issue #85）：入站先落占位、后台展开/解析后再放行。
  // release_state 记住放行时该回 pending 还是 acked（静默段/补历史只存档，不触发唤醒）。
  // deferred_at 用于长跑进程的兜底清扫：富化任务异常/停机竞态留下的行，不能被永久藏起来。
  ensureColumn(db, 'messages', 'release_state', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'messages', 'deferred_at', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'outbox', 'created_at', 'INTEGER NOT NULL DEFAULT 0');
  db.exec(`CREATE INDEX IF NOT EXISTS messages_deferred
      ON messages(deferred_at) WHERE state='deferred'`);
  // /api/metrics 的 queueStats 按 state 聚合、取 MIN(ts/deferred_at)；默认保留期 0 时
  // 消息表无界，不能每次抓指标都线性扫全历史（2026-11-02 全项目审查 P2）。
  db.exec(`CREATE INDEX IF NOT EXISTS messages_queue_stats
      ON messages(state, ts, deferred_at)
      WHERE ${QUEUE_PREDICATE}`);
  // getChatMeta 的 total 不能再用 COUNT(*) 扫全历史（每条入站消息 + 5 秒 tick 都调），
  // 但也不能用 next_id-1：保留期清理会删掉旧行，那样会虚报"还有 N 条没加载"。
  // 维护一个随插入/清理增减的计数，老库首次启动按现有行数回填一次。
  // 两进程同时首启时 ALTER/标记都可能撞车：ALTER 的 duplicate column 视为已加，
  // 标记与回填放进同一个 BEGIN IMMEDIATE，避免一个进程先写标记、另一个读到 0。
  try {
    ensureColumn(db, 'chats', 'message_count', 'INTEGER NOT NULL DEFAULT 0');
  } catch (error) {
    if (!/duplicate column name/i.test(String(error?.message || ''))) throw error;
  }
  transaction(store, () => {
    if (db.prepare("INSERT OR IGNORE INTO migrations(name) VALUES ('corrected_sources')").run().changes) {
      for (const row of db.prepare(`SELECT chat_key,id,mid,sender_id,ts,text,reply,self,event_kind FROM messages
        WHERE self=0 AND event_kind='message' AND reply IS NOT NULL AND state!='deferred'
          AND length(text)<=1800`).iterate()) {
        rememberCorrection(db, row.chat_key, entry(row));
      }
    }
    const claimed = db.prepare(
      "INSERT OR IGNORE INTO migrations(name) VALUES ('chats_message_count')"
    ).run();
    if (!Number(claimed?.changes)) return;
    db.exec(`UPDATE chats SET message_count=(
        SELECT COUNT(*) FROM messages WHERE messages.chat_key=chats.chat_key)`);
  });
}

/** 实验身份库启用时才调用：为跨会话 QQ 查询创建索引。 */
export function ensureIdentityLookupIndex(db) {
  db.exec(`CREATE INDEX IF NOT EXISTS messages_sender_time
      ON messages(sender_id, ts DESC) WHERE self=0`);
  db.exec(`CREATE INDEX IF NOT EXISTS messages_chat_sender_time
      ON messages(chat_key, sender_id, ts DESC)`);
  db.exec(`CREATE INDEX IF NOT EXISTS messages_chat_target_time
      ON messages(chat_key, target_user_id, ts DESC) WHERE self=1`);
}
