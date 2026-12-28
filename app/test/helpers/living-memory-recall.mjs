import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { ChatStore } from '../../src/core/store.js';
import { LivingMemoryStore } from '../../src/living-memory/store.js';

// Keep the injected retrieval scores/mode from the test double, but back
// the candidate with an actual legacy card and an independently stored row.
export function sourcedLookup(t, root, service, chatKey, text, original) {
  const dataDir = mkdtempSync(join(root, 'source-'));
  const messageStore = new ChatStore(0, { dataDir });
  const store = service.store = new LivingMemoryStore({ file: join(dataDir, 'cards.db') });
  t.after(() => { messageStore.close(); store.close(); });
  const ts = Date.now() - 30000;
  const user = { senderId: '713', senderName: '晴天' };
  messageStore.appendIncoming(chatKey, { ...user, mid: 1, ts, text: original }, { recordOnly: true });
  const q = messageStore.appendIncoming(chatKey, { ...user, ts: ts + 30000, mid: 2, text }, { recordOnly: true });
  const lookup = service.recall.bind(service);
  service.recall = async args => {
    const result = await lookup(args);
    return { ...result, entries: result.entries.map(entry => {
      const { id, retrieval } = entry;
      store.upsertMemory({ ...entry, scopeKey: chatKey, participants: [user.senderName],
        source: { createdAt: ts + 1000 } }, { id });
      return { ...store.getMemory(id), retrieval };
    }) };
  };
  return { chatKey, triggerEntries: [q], messageStore };
}
