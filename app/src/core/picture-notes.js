// Archive-only observations. A note is never a chat message, prompt, or queued action.
import { createHash } from 'node:crypto';
import { isExcludedHistoryTime, readHistoryExclusions } from './history-exclusions.js';
import { matchesBlacklistKeyword } from './keyword-rules.js';

export function ensurePictureNotes(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS picture_notes (
      chat_key TEXT NOT NULL, source_id INTEGER NOT NULL, response_id INTEGER NOT NULL,
      topic TEXT NOT NULL, detail TEXT NOT NULL, labels TEXT NOT NULL,
      PRIMARY KEY (chat_key, source_id), UNIQUE (chat_key, response_id),
      CHECK (source_id < response_id),
      FOREIGN KEY (chat_key, source_id) REFERENCES messages(chat_key,id) ON DELETE CASCADE,
      FOREIGN KEY (chat_key, response_id) REFERENCES messages(chat_key,id) ON DELETE CASCADE
    );
    CREATE TRIGGER IF NOT EXISTS clear_changed_picture_notes
    AFTER UPDATE OF text,media,event_kind,sender_id,target_user_id,self,mid,ts,state ON messages
    WHEN OLD.state='acked' AND (NEW.text IS NOT OLD.text OR NEW.media IS NOT OLD.media
      OR NEW.event_kind IS NOT OLD.event_kind OR NEW.sender_id IS NOT OLD.sender_id
      OR NEW.target_user_id IS NOT OLD.target_user_id OR NEW.self IS NOT OLD.self
      OR NEW.mid IS NOT OLD.mid OR NEW.ts IS NOT OLD.ts OR NEW.state IS NOT OLD.state)
    BEGIN
      DELETE FROM picture_notes WHERE chat_key=OLD.chat_key AND (source_id=OLD.id OR response_id=OLD.id);
    END;
  `);
}

export function pictureDigest(file) {
  return createHash('sha256').update(file).digest('hex');
}

function clean(value, limit) {
  if (typeof value !== 'string' || [...value].length > limit ||
      /[\p{Cc}\p{Cf}\u2028\u2029]|(?:https?|data|file|base64):|(?:\d[ -]?){7,}|密码|身份证|住址|手机号码|访问令牌/iu.test(value)) {
    throw new Error('Invalid picture note');
  }
  return value.trim();
}

function noteBody({ topic, detail, labels }) {
  if (!Array.isArray(labels) || labels.length > 4) throw new Error('Invalid labels');
  const result = {
    topic: clean(topic, 54), detail: clean(detail, 112),
    labels: [...new Set(labels.map(label => clean(label, 22)).filter(Boolean))]
  };
  if (!result.topic && !result.detail && !result.labels.length) throw new Error('Empty picture note');
  return result;
}

function eligible(row, cfg, excluded) {
  if (!row || row.sstate !== 'acked' || row.rstate !== 'acked' || row.skind !== 'message' ||
      row.rkind !== 'message' || row.sself !== 0 || row.rself !== 1 || row.response_id <= row.source_id ||
      row.rtime < row.stime || row.rtime - row.stime > 180000 ||
      !/^\d+$/.test(row.person) || row.target !== row.person ||
      !/^(?:private|group):\d+$/.test(row.chat_key) ||
      (row.chat_key.startsWith('private:') && row.chat_key !== 'private:' + row.person) ||
      (row.chat_key.startsWith('group:') && cfg.blocklist?.[row.chat_key.slice(6)]?.map(String).includes(row.person)) ||
      isExcludedHistoryTime(excluded, row.stime) || isExcludedHistoryTime(excluded, row.rtime) ||
      /已撤回|合并转发/.test(row.stext) || /已撤回/.test(row.rtext) ||
      [row.stext, row.rtext].some(s => matchesBlacklistKeyword(s, cfg.store?.blacklistKeywords))) return false;
  const parts = JSON.parse(row.media);
  if (!Array.isArray(parts) || parts.length !== 1) return false;
  const [image] = parts;
  return image?.kind === 'image' && !image.isSticker && !image.stickerId && !image.fromFile &&
    !/表情/.test(image.summary || '') && /^\{?[a-f0-9]{32}\}?(?:\.(?:jpe?g|webp|png|avif|bmp))?$/i.test(image.file || '');
}

const pair = 's.chat_key,s.id AS source_id,r.id AS response_id,s.mid AS source_mid,r.mid AS response_mid,' +
  's.state AS sstate,r.state AS rstate,s.event_kind AS skind,r.event_kind AS rkind,' +
  's.self AS sself,r.self AS rself,s.ts AS stime,r.ts AS rtime,s.sender_id AS person,' +
  'r.target_user_id AS target,s.text AS stext,r.text AS rtext,s.media';

// Trusted offline import only. Require both original message IDs, a picture fingerprint, and
// a visible, delivered response to this author in the same conversation. Never match on text.
export function importPictureNotes(db, records, cfg, dataDir) {
  if (!Array.isArray(records) || records.length > 10000) throw new Error('Invalid note batch');
  const excluded = readHistoryExclusions(dataDir);
  const lookup = db.prepare('SELECT ' + pair + ' FROM messages s JOIN messages r ON r.chat_key=s.chat_key ' +
    'WHERE s.chat_key=? AND s.id=? AND r.id=?');
  const write = db.prepare('INSERT INTO picture_notes VALUES (?,?,?,?,?,?) ON CONFLICT(chat_key,source_id) DO NOTHING');
  const prior = db.prepare('SELECT response_id,topic,detail,labels FROM picture_notes WHERE chat_key=? AND source_id=?');
  let added = 0;
  db.exec('SAVEPOINT import_picture_notes');
  try {
    for (const item of records) {
      const row = lookup.get(item.room, item.source, item.response);
      if (!eligible(row, cfg, excluded) || !row.source_mid || !row.response_mid ||
          row.source_mid !== item.sourceMid || row.response_mid !== item.responseMid ||
          row.person !== item.person || row.stime !== item.at ||
          pictureDigest(JSON.parse(row.media)[0].file) !== item.digest) throw new Error('Unverified note source');
      const { topic, detail, labels } = noteBody(item);
      const serialized = JSON.stringify(labels);
      if (write.run(item.room, item.source, item.response, topic, detail, serialized).changes) {
        added++;
      } else {
        const current = prior.get(item.room, item.source);
        if (current.response_id !== item.response || current.topic !== topic || current.detail !== detail ||
            current.labels !== serialized) throw new Error('Conflicting picture note');
      }
    }
    db.exec('RELEASE import_picture_notes');
    return added;
  } catch (err) {
    db.exec('ROLLBACK TO import_picture_notes; RELEASE import_picture_notes');
    throw err;
  }
}

// One bounded read for the visible page. Exclusions, recall and blocking also apply after import.
export function getPictureNotes(db, room, rows, cfg, dataDir) {
  const result = new Map();
  if (!db || !rows.length || !rows.some(r => !r.self && r.media?.some(m => m?.kind === 'image'))) return result;
  let excluded;
  try { excluded = readHistoryExclusions(dataDir); } catch { return result; }
  const keys = rows.map(r => r.id);
  const notes = db.prepare('SELECT ' + pair + ',n.topic,n.detail,n.labels FROM picture_notes n ' +
    'JOIN messages s ON s.chat_key=n.chat_key AND s.id=n.source_id ' +
    'JOIN messages r ON r.chat_key=n.chat_key AND r.id=n.response_id ' +
    'WHERE n.chat_key=? AND n.source_id BETWEEN ? AND ?').all(room, Math.min(...keys), Math.max(...keys));
  const shown = new Set(keys);
  for (const row of notes) {
    try {
      if (!shown.has(row.source_id) || !eligible(row, cfg, excluded)) continue;
      const note = noteBody({ ...row, labels: JSON.parse(row.labels) });
      if ([note.detail, note.topic, ...note.labels].some(s => matchesBlacklistKeyword(s, cfg.store?.blacklistKeywords))) continue;
      result.set(row.source_id, note);
    } catch { /* Skip only the malformed annotation. */ }
  }
  return result;
}
