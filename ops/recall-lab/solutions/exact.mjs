// Offline ablation: permit one independent surviving copy of the entire assertion.
// Never reuse a title, a value, a reply, a same-name neighbor or an excerpt as proof.
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
const [, ,from,to]=process.argv;
assert(from && to);
execFileSync(process.execPath,[fileURLToPath(new URL('./guard.mjs',import.meta.url)),from,to],{stdio:'ignore'});
const dir=path.join(to,'src/living-memory');
function patch(file,before,after){
  const dest=path.join(dir,file);
  const input=fs.readFileSync(dest,'utf8');
  assert.equal(input.split(before).length,2,'guard version drift');
  fs.writeFileSync(dest,input.replace(before,()=>after));
}
patch('focus.js','allowed(card, messageStore, chatKey, [q])','allowed(card, messageStore, chatKey, [q], dataDir)');
patch('runtime.js','messageStore, chatKey, evidenceTrigger ? [evidenceTrigger] : triggerEntries),',
  'messageStore, chatKey, evidenceTrigger ? [evidenceTrigger] : triggerEntries, this.dataDir),');
patch('offline-guard.mjs','export function allowed(card, store, chatKey, triggers) {',
  "import { readHistoryExclusions, isExcludedHistoryTime } from '../core/history-exclusions.js';\n"+
  'export function allowed(card, store, chatKey, triggers, dataDir) {');
patch('offline-guard.mjs','  return !blocked(store, chatKey, q, at);',[
  '  if (!blocked(store, chatKey, q, at)) return true;',
  '  if (!q || q.revoked || q.self || q.reply || q.chatKey !== chatKey || q.eventKind !== "message"',
  '    || !Number.isSafeInteger(q.id) || !Number.isSafeInteger(q.ts) || !Number.isSafeInteger(at)',
  '    || at <= 0 || at >= q.ts || !/^[1-9][0-9]*$/.test(q.senderId) || !q.senderName',
  '    || card.type !== "fact" || card.participants?.length !== 1 || card.participants[0] !== q.senderName',
  '    || !card.summary || card.summary !== card.content || card.summary.length > 180',
  '    || card.keyFacts?.length || /[\\p{N}〇零一二三四五六七八九十百千万亿两廿卅]|撤回|引用/u.test(card.summary)) return false;',
  '  try {',
  '    const excluded = readHistoryExclusions(dataDir);',
  '    if (isExcludedHistoryTime(excluded,at) || isExcludedHistoryTime(excluded,q.ts)) return false;',
  '    const rows = store.db.prepare("SELECT id, mid, sender_id, sender_name, text, reply, state, event_kind, ts FROM messages WHERE self=0 AND chat_key=? AND ts BETWEEN ? AND ? AND (sender_name=? OR sender_id=?) ORDER BY ts DESC LIMIT 41")',
  '      .all(chatKey,at-30*60000,at,q.senderName,q.senderId);',
  '    if (rows.length>40 || rows.some(r => r.sender_id !== q.senderId || r.sender_name !== q.senderName)) return false;',
  '    if (!rows.some(r=>r.event_kind==="recalled")) return false;',
  '    return rows.some(r=>r.id<q.id && r.event_kind==="message" && r.state==="acked" && !r.reply',
  '      && /^-?[0-9]+$/.test(r.mid) && !isExcludedHistoryTime(excluded,r.ts) && r.text===card.summary);',
  '  } catch { return false; }'
].join('\n'));
