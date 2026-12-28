import { setTimeout as pause } from 'node:timers/promises';
import { projectionValid, readSource, sourceRef } from './fact-source.js';

// No metadata in turns.payload_json, chatCompletion messages or source_json.
// Keys live only as long as the original in-memory capture rows (including retries).
const sources = new WeakMap();

export function captureStatement(store, chatKey, row, clean) {
  const ref = store && sourceRef(store, chatKey, row);
  const body = store ? ref && readSource(store, ref, { acked: false }) : row?.text;
  // A hidden tail can change the interpretation of the entire sentence.
  if (!body || (store && body.length > 1200)) return null;
  const line = {
    role: 'user', text: clean(body, 1200), senderName: clean(row.senderName, 80),
    senderId: clean(row.senderId, 40), ts: Number(row.ts) || Date.now()
  };
  if (ref) sources.set(line, ref);
  return line;
}

// Reserve enough space for the existing cardsPrompt label (name, id, date
// and separators). Never use unseen lines after transcript truncation.
export function prepareCapture(store, batch, maxChars) {
  const visible = [], waiting = [], refs = [];
  for (const turn of batch) {
    const lines = [], pending = [];
    for (const line of turn.lines) {
      const ref = sources.get(line);
      if (store && line.role === 'user') {
        if (!ref || !turn.turnId) continue;
        if (!readSource(store, ref)) {
          if (!turn.waited && readSource(store, ref, { acked: false })) pending.push(line);
          continue;
        }
      }
      const cost = line.text.length + 192;
      if (store && cost > maxChars) {
        if (!turn.waited) pending.push(line);
        continue;
      }
      maxChars -= cost;
      lines.push(line);
      if (ref) refs.push(ref);
    }
    if (lines.length) visible.push({ ...turn, lines });
    if (pending.length) waiting.push({ ...turn, lines: pending, waited: true });
  }
  visible.attempts = batch.attempts || 0;
  return { visible, waiting, refs };
}

// Only retry the local, not-yet-committed card. Vector updates may fail AFTER
// the fact transaction. Repeating the write there would duplicate a revision.
export async function storeCapturedCard(service, card, { messageStore, sourceRefs }) {
  let committed = false;
  const write = () => {
    if (messageStore && (!sourceRefs?.length || !projectionValid(messageStore, card.scopeKey, sourceRefs))) {
      throw new Error('记忆原话已失效');
    }
    return service.upsertMemory(card, { messageStore, sourceRefs, onStored: () => { committed = true; } });
  };
  try {
    return await write();
  } catch (error) {
    // node:sqlite exposes the extended result code, with the primary in the low byte.
    if (committed || error?.code !== 'ERR_SQLITE_ERROR' || !Number.isInteger(error.errcode)
      || ![5, 6].includes(error.errcode & 255)) throw error;
    await pause(30);
    return write();
  }
}
