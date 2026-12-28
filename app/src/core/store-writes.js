import fs from 'node:fs';
import path from 'node:path';
import { mergeMedia } from './store-media.js';
import { entry, rememberCorrection, retiredMessage, normalizeMid, MESSAGE_BY_ID, MESSAGE_BY_MID, NEXT_ID } from './store-message.js';
import { transaction } from './store-transaction.js';

export function importJson(store, dataDir) {
  const dir = path.join(dataDir, 'messages');
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir).filter((s) => /^(group|private)_\d+\.json$/.test(s))) {
    if (store.db.prepare('SELECT 1 FROM migrations WHERE name=?').get(name)) continue;
    // Fail closed on corrupt legacy files; never replace them with an empty database.
    // 解析失败必须带上文件名：这条错误会让构造失败 → createApp 抛 → 进程退出，
    // 而 systemd 只会反复重启；不带文件名的话线上根本看不出是哪个归档坏了
    // （2026-09-29 审查 P2）。修法：把那份 json 改名/移走后重启即可跳过该文件。
    let state;
    try {
      state = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8').replace(/^\uFEFF/, ''));
    } catch (error) {
      throw new Error(`Invalid legacy message archive: ${name} (${error?.message ?? error})`);
    }
    const key = state.chatKey || name.replace(/^(group|private)_/, '$1:').replace(/\.json$/, '');
    if (!Array.isArray(state.messages)) throw new Error(`Invalid legacy message archive: ${name}`);
    transaction(store, () => {
      for (const m of state.messages) {
        append(store, key, m, m.self ? 'acked' : m.read ? 'acked' : 'pending');
      }
      store.db.prepare('INSERT INTO migrations(name) VALUES (?)').run(name);
    });
  }
}

function append(store, chatKey, m, state) {
  const { db } = store;
  const mid = m.mid == null ? null : String(m.mid);
  // 自己发的消息按 mid 全局去重：同一条消息只该存在于一个会话里。
  // 发送回执与 message_sent 回显可能带着不同的 chatKey 先后到达，这里兜住。
  if (mid !== null && m.self) {
    const elsewhere = db.prepare('SELECT * FROM messages WHERE mid=? AND self=1 AND chat_key<>? LIMIT 1')
      .get(mid, chatKey);
    if (elsewhere) return { ...entry(elsewhere), duplicate: true, crossChat: true };
  }
  if (mid !== null) {
    const existing = db.prepare(MESSAGE_BY_MID).get(chatKey, mid) || retiredMessage(db, chatKey, mid);
    if (existing) {
      // 晚到的回显、发图回执或游戏标记都不能覆盖撤回占位。
      if (existing.event_kind === 'recalled') return { ...entry(existing), duplicate: true };
      let row = existing;
      let marked = false;
      // 首次落库与"后来才知道它是引擎私聊"可能竞速（发送端先写、回显后到，或反之）：
      // 命中重复时把 game-secret 补上，避免这行永远留在模型可见的历史里（2026-09-29 审查）
      if (m.eventKind === 'game-secret' && existing.event_kind !== 'game-secret') {
        db.prepare("UPDATE messages SET event_kind='game-secret' WHERE chat_key=? AND mid=?").run(chatKey, mid);
        row = { ...existing, event_kind: 'game-secret' };
        marked = true;
      }
      // 发送回执与 message_sent 回显竞速时：若先落库的是裸占位符（[语音]/[动画表情]/[图片]），
      // 而自发回执带着完整日语台词或表情备注，自动升级正文，避免下一轮“刚发完就失忆”。
      const prevText = String(row.text ?? '').trim();
      const nextText = String(m.text ?? '').trim();
      if (
        (m.self || row.self === 1)
        && /^(?:\[(?:语音|动画表情|表情包|图片)\]\s*)+$/.test(prevText)
        && nextText
        && nextText !== prevText
        && !/^(?:\[(?:语音|动画表情|表情包|图片)\]\s*)+$/.test(nextText)
      ) {
        db.prepare('UPDATE messages SET text=? WHERE chat_key=? AND mid=?').run(nextText, chatKey, mid);
        row = { ...row, text: nextText };
      }
      // 发送回执与 message_sent 回显竞速时，谁先落库谁说了算；后来的 media
      // （比如自发图片的 stickerId）合并进去，别因为 duplicate 丢掉看图兜底（Issue #99）。
      const current = entry(row);
      const merged = mergeMedia(current.media, m.media);
      if (merged !== current.media) {
        db.prepare('UPDATE messages SET media=? WHERE chat_key=? AND mid=?')
          .run(JSON.stringify(merged), chatKey, mid);
        current.media = merged;
      }
      return { ...current, duplicate: true, ...(marked ? { marked: true } : {}) };
    }
  }
  db.prepare('INSERT OR IGNORE INTO chats(chat_key) VALUES (?)').run(chatKey);
  const id = db.prepare(NEXT_ID).get(chatKey).next_id;
  db.prepare(`INSERT INTO messages
      (chat_key,id,mid,ts,sender_id,sender_name,text,self,reply,media,
       mentions_self,target_user_id,event_kind,state)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    chatKey, id, mid, Number(m.ts) || Date.now(), String(m.senderId || ''),
    String(m.senderName || ''), String(m.text || ''), m.self ? 1 : 0,
    m.reply ? JSON.stringify(m.reply) : null, JSON.stringify(m.media || []),
    m.mentionsSelf ? 1 : 0, String(m.targetUserId || ''),
    String(m.eventKind || 'message'), state
  );
  db.prepare('UPDATE chats SET next_id=next_id+1, message_count=message_count+1 WHERE chat_key=?').run(chatKey);
  if (store.maxPerChat > 0) {
    // Retention must never evict unprocessed or uncertain messages.
    const removed = db.prepare(`DELETE FROM messages WHERE chat_key=? AND state='acked' AND id <
        COALESCE((SELECT id FROM messages WHERE chat_key=? ORDER BY id DESC LIMIT 1 OFFSET ?),0)`)
      .run(chatKey, chatKey, store.maxPerChat - 1);
    if (removed.changes) {
      db.prepare('UPDATE chats SET message_count=MAX(0, message_count-?) WHERE chat_key=?')
        .run(Number(removed.changes), chatKey);
    }
  }
  const added = entry(db.prepare(MESSAGE_BY_ID).get(chatKey, id));
  if (added?.reply && state !== 'deferred') rememberCorrection(db, chatKey, added);
  return added;
}

export function appendIncoming(store, chatKey, message, { recordOnly, deferred }) {
  const { db } = store;
  return transaction(store, () => {
    const recorded = append(store,
      chatKey,
      { ...message, self: false },
      deferred ? 'deferred' : (recordOnly ? 'acked' : 'pending')
    );
    if (deferred && !recorded.duplicate) {
      const releaseState = recordOnly ? 'acked' : 'pending';
      db.prepare('UPDATE messages SET release_state=?, deferred_at=? WHERE chat_key=? AND id=?')
        .run(releaseState, Date.now(), chatKey, recorded.id);
      recorded.releaseState = releaseState;
    }
    return recorded;
  });
}

export function appendSelf(store, chatKey, message) {
  return transaction(store, () => append(store, chatKey, {
    ...message, self: true, senderId: 'self', senderName: '我'
  }, 'acked'));
}

export function updateByMid(store, chatKey, mid, { text, appendMedia, refreshVisuals }) {
  const { db } = store;
  const m = store.findByMid(chatKey, mid);
  if (!m || m.eventKind === 'recalled') return false;
  const media = mergeMedia(m.media, appendMedia, { refreshVisuals });
  // 查找用的是归一化后的 mid，更新也必须用同一个值，
  // 否则传 "#123" 时会"找到条目、更新 0 行、却返回 true"。
  return db.prepare("UPDATE messages SET text=?,media=? WHERE chat_key=? AND mid=? AND event_kind!='recalled'")
    .run(text == null ? m.text : String(text), JSON.stringify(media), chatKey, normalizeMid(mid)).changes > 0;
}
