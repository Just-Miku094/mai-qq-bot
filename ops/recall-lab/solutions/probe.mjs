// Artificial activation check only. Not a quality or release metric.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';

const dest = process.argv[2];
assert(dest, 'Usage: node probe.mjs <trees>');
const base = mkdtempSync(resolve(tmpdir(), 'recall-activation-'));
try {
  for (const mode of ['baseline', 'entity', 'bm25']) {
    const load = name => import(pathToFileURL(resolve(dest, mode, 'src', name + '.js')));
    const { ChatStore } = await load('core/store');
    const { LivingMemoryService } = await load('living-memory/service');
    const { LivingMemoryRuntime } = await load('living-memory/runtime');
    const dataDir = resolve(base, mode);
    const store = new ChatStore(0, { dataDir });
    const service = new LivingMemoryService({
      file: resolve(dataDir, 'cards.sqlite'), embeddingConfig:{}, embedder: { ready: () => false }
    });
    const cfg = { livingMemory: { enabled:true, mode:'active', graduated:true } };
    const run = new LivingMemoryRuntime({ getConfig: () => cfg, dataDir, service });
    try {
      const now = Date.now();
      const chatKey = 'group:9';
      const actor = { chatKey, senderId:'5', senderName:'小松', self:false, eventKind:'message' };
      const cards = [
        ['garden', '云港花园展览', '云港花园'],
        ['show', '参观云港码头，市集铺满鲜花，傍晚绕道赶去逛城南新开的花园展览，回家还捎上木雕风铃。', '云港码头']
      ];
      for (const [index, [id, summary, entity]] of cards.entries()) {
        const ts = now - (3 - index) * 3600000;
        store.appendIncoming(chatKey, { ...actor, text: summary, mid:String(index + 1), ts }, { recordOnly:true });
        service.store.upsertMemory({ scopeKey:chatKey, id, summary, type:'episode',
          participants:[actor.senderName], entities:[entity], source:{ createdAt:ts + 300 } });
        service.store.db.prepare('UPDATE memories SET created_at=?, updated_at=? WHERE id=?').run(ts + 300, ts + 300, id);
      }
      const question = {...actor, id:7, ts:now + 200, text:'我之前问过的云港·花园展览'};
      const ask = q => run.recall({chatKey, triggerEntries:[q], messageStore:store});
      const result = await ask(question);
      assert.equal(result.mode, 'active');
      assert.equal(result.entries[0]?.id, mode === 'baseline' ? 'show' : 'garden');
      assert(result.text.includes(result.entries[0].summary));
      for (const patch of [{ senderId:'7' }, { revoked:true }, { senderName:'' }]) {
        const blocked = await ask({ ...question, ...patch });
        assert.equal(blocked.mode, 'active');
        assert.equal(blocked.entries.length, 0);
        assert.equal(blocked.text, '');
      }
      console.log(mode, 'activation and three refusal checks passed');
    } finally {
      run.stop();
      store.close();
    }
  }
} finally {
  rmSync(base, { recursive:true });
}
