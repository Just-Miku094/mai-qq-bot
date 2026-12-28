// A message reference is generated from the chat database, never from extraction
// output. The offsets address UTF-16 in the authored body (without a reply header).
import { createHash } from 'node:crypto';
import { authoredMessageText } from '../core/util.js';
import { matchesBlacklistKeyword } from '../core/keyword-rules.js';
import { readHistoryExclusions, isExcludedHistoryTime } from '../core/history-exclusions.js';
import { redactionReason } from './util.js';

const contexts = new WeakMap();
const statements = new WeakMap();
const byId = 'SELECT chat_key,id,mid,ts,sender_id,text,reply,self,event_kind,state FROM messages WHERE chat_key=? AND id=?';
const byMid = byId.replace('AND id=?', 'AND mid=?');

export function registerSourceContext(store, { dataDir, getConfig }) {
  if (store?.db) contexts.set(store.db, { dataDir, getConfig });
}

function lookup(store, key, ref) {
  const db = store.db;
  let read = statements.get(db);
  if (!read) {
    // A frozen, pre-upgrade database can be opened without running migrations.
    const ready = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='corrected_sources'").get();
    const guard = ready ? ' AND NOT EXISTS (SELECT 1 FROM corrected_sources AS c ' +
      'WHERE c.chat_key=messages.chat_key AND c.mid=messages.mid)' : '';
    read = { id: db.prepare(byId + guard), mid: db.prepare(byMid + guard) };
    statements.set(db, read);
  }
  return ref.id == null ? read.mid.get(key, String(ref.mid)) : read.id.get(key, ref.id);
}

const positive = n => Number.isSafeInteger(n) && n > 0;
const validSource = row => row && !row.self && row.event_kind === 'message'
  && /^(group|private):[1-9]\d*$/u.test(row.chat_key) && /^[1-9]\d*$/u.test(row.sender_id)
  && (!row.chat_key.startsWith('private:') || row.chat_key === 'private:' + row.sender_id)
  && row.mid != null && /^-?\d+$/u.test(row.mid) && positive(row.id) && positive(row.ts);

function ownText(row) {
  if (!row.text || row.text.length > 1800) return '';
  const reply = row.reply ? JSON.parse(row.reply) : null;
  if (row.reply && (!reply || typeof reply !== 'object' || Array.isArray(reply))) return '';
  // A malformed/nested block must not fall back to the full quoted message.
  const own = authoredMessageText({ text: row.text, reply });
  if (!own || /已撤回|合并转发|转发消息|卡片聊天记录|\[引用|\[CQ:|https?:\/\/|[\w.+-]+@[\w.-]+|(?:\d[ -]?){7,}/iu
    .test(own.normalize('NFKC').replace(/0x[\da-f]+|\b\d{4}-\d{2}-\d{2}\b/gi, ' ')) || redactionReason(own)) return '';
  return own;
}

function policy(store) {
  const context = contexts.get(store?.db);
  if (!context) return null;
  return { config: context.getConfig(), excluded: readHistoryExclusions(context.dataDir) };
}

function allowed(row, own, context) {
  if (!context) return true;
  const { config, excluded } = context;
  const blocked = row.chat_key.startsWith('group:') && config.blocklist?.[row.chat_key.slice(6)];
  return !isExcludedHistoryTime(excluded, row.ts)
    && !(blocked && blocked.some(id => String(id) === row.sender_id))
    && !matchesBlacklistKeyword(own, config.store?.blacklistKeywords);
}

// Bind both the slice and the whole authored statement. A changed qualifier
// outside the slice (e.g. a negation) must also invalidate the old reference.
function build(row, own, start, end) {
  if (!Number.isSafeInteger(start) || !positive(end) || start < 0 || end > own.length || start >= end
    || !own.slice(start, end).trim() || /[\p{Cs}]/u.test(own.slice(start, end))) return null;
  const { chat_key: chatKey, id, mid, sender_id: senderId, ts } = row;
  const digest = createHash('sha256').update(JSON.stringify([chatKey, id, mid, senderId, ts, own, start, end])).digest('hex');
  return { chatKey, id, mid, senderId, ts, start, end, digest };
}

export function sourceRef(store, chatKey, input) {
  try {
    if (input?.mid == null || input.self || (input.chatKey && input.chatKey !== chatKey)) return null;
    const row = lookup(store, chatKey, input);
    if (!validSource(row) || row.mid !== String(input.mid)
      || (input.id != null && input.id !== row.id)
      || (input.ts != null && input.ts !== row.ts)
      || (input.senderId != null && String(input.senderId) !== row.sender_id)
      || (input.text != null && input.text !== row.text)) return null;
    const own = ownText(row);
    return own && allowed(row, own, policy(store)) ? build(row, own, 0, own.length) : null;
  } catch { return null; }
}

function corresponds(ref, row) {
  return validSource(row) && row.id === ref.id && row.chat_key === ref.chatKey
    && row.mid === ref.mid && row.sender_id === ref.senderId && row.ts === ref.ts;
}

function check(store, ref, acked, context) {
  if (!ref || !positive(ref.id) || typeof ref.digest !== 'string') return null;
  const row = lookup(store, ref.chatKey, ref);
  if (!corresponds(ref, row) || (acked && row.state !== 'acked')) return null;
  const own = ownText(row);
  if (!own || !allowed(row, own, context) || build(row, own, ref.start, ref.end)?.digest !== ref.digest) return null;
  return { row, own };
}

export function readSource(store, ref, { acked = true } = {}) {
  try {
    return check(store, ref, acked, policy(store))?.own.slice(ref.start, ref.end) || '';
  } catch { return ''; }
}

export function narrowRef(store, ref, start, end) {
  try {
    const result = check(store, ref, true, policy(store));
    if (!result || start < ref.start || end > ref.end) return null;
    return build(result.row, result.own, start, end);
  } catch { return null; }
}

export function projectionValid(store, chatKey, refs) {
  if (refs == null) return true;
  if (!Array.isArray(refs)) return false;
  if (!refs.length) return true;
  try {
    const context = policy(store);
    for (const ref of refs) {
      if (ref?.chatKey !== chatKey || !check(store, ref, true, context)) return false;
    }
    return true;
  } catch { return false; }
}

// Failed reads and temporary exclusions are NOT proof for a destructive repair.
// Projection still fails closed on every read, even while repair is pending.
export function sourceRetired(store, ref) {
  try {
    if (!positive(ref?.id) || !ref.chatKey) return false;
    const row = lookup(store, ref.chatKey, ref);
    return !row || !corresponds(ref, row);
  } catch { return false; }
}
