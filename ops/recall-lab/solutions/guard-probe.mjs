// Development reproducer, intentionally excluded from quality comparisons.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';

const dest = process.argv[2];
assert(dest, 'Usage: node guard-probe.mjs <trees>');
const base = mkdtempSync(resolve(tmpdir(), 'guard-ablation-'));
try {
  for (const mode of ['baseline', 'guard']) {
    const load = name => import(pathToFileURL(resolve(dest, mode, 'src', name + '.js')));
    const { ChatStore } = await load('core/store');
    const { markRecalled } = await load('console/recall-sync');
    const { LivingMemoryService } = await load('living-memory/service');
    const { LivingMemoryRuntime } = await load('living-memory/runtime');
    for (const kind of ['group','private']) {
      const dataDir = resolve(base, mode, kind);
      const store = new ChatStore(0, { dataDir });
      const service = new LivingMemoryService({
        file: resolve(dataDir, 'cards.sqlite'), embeddingConfig:{}, embedder: { ready: () => false }
      });
      const cfg = { livingMemory: { enabled:true, mode:'active', graduated:true, allowPrivate:true } };
      const run = new LivingMemoryRuntime({ getConfig: () => cfg, dataDir, service });
      try {
        const now = Date.now();
        const chatKey = kind === 'group' ? 'group:9' : 'private:5';
        const actor = { chatKey, senderId:'5', senderName:'小松', self:false, eventKind:'message' };
        const question = {...actor, id:99, ts:now + 1000, text:'我之前问过的云港花园展览'};
        let seen;
        const recall = service.recall.bind(service);
        service.recall = async args => {
          const result = await recall(args);
          seen = result.entries.length;
          return result;
        };
        const ask = async (q = question, opts = {}) => {
          seen = null;
          const result = await run.recall({chatKey, triggerEntries:[q], messageStore:store, ...opts});
          assert.equal(result.mode, 'active');
          assert(Number.isInteger(seen));
          return result;
        };
        const check = (result, allowed, term) => {
          assert.equal(seen > 0, allowed);
          assert.equal(result.entries.length > 0, allowed);
          assert.equal(result.text.includes(term), allowed);
          if (!allowed) {
            assert.equal(result.text, '');
            assert(!result.evidenceMids?.length);
            assert(!result.evidenceSentence);
          }
        };
        const ts = now - 7200000;
        const summary = '云港花园展览的纪念品是浮雕银杏书签';
        const add = (mid, text, patch = {}) => store.appendIncoming(chatKey, {
          ...actor, mid:String(mid), text, ts:ts - 1000, ...patch
        }, { recordOnly:true });
        const put = (summary, fields = {}) => {
          service.store.upsertMemory({ scopeKey:chatKey, id:'subject', summary, type:'fact',
            participants:[actor.senderName], source:{ createdAt:ts }, ...fields });
          service.store.db.prepare('UPDATE memories SET created_at=?,updated_at=? WHERE id=?').run(ts, ts, 'subject');
        };
        put(summary);
        add(1,summary);
        add(2,'早上好');
        check(await ask(),true,'银杏书签');
        add(3,'门铃响了',{ts:ts - 30 * 60000 - 1});
        assert(markRecalled(store,chatKey,'3'));
        check(await ask(),true,'银杏书签');
        if (kind === 'group') {
          add(4,'太阳出来了',{ senderId:'6', senderName:'小雨' });
          assert(markRecalled(store,chatKey,'4'));
          check(await ask(),true,'银杏书签');
        }
        assert(markRecalled(store,chatKey,'1'));
        check(await ask(),mode === 'baseline','银杏书签');
        check(await ask({ ...question, text:'我上次说过的那个来着？' }, {
          recentContext:[{ sameSpeaker:true, ts:now, text:'我的云港花园展览' }]
        }), mode === 'baseline','银杏书签');
        // A second, unrelated, still valid fact in the same window demonstrates collateral loss.
        put('小松讨论了飞轮推进器的配置', {content:'小松的飞轮推进器调到63。'});
        add(5,'装配飞轮推进器，调到63');
        const numeric = { ...question, text:'我上次的飞轮推进器是多少来着？' };
        check(await ask(numeric),mode === 'baseline','推进器调到63');
        if (kind === 'group') check(await ask(numeric,{localOnly:true}),mode === 'baseline','推进器调到63');
        assert(markRecalled(store,chatKey,'5'));
        const hidden = await ask(numeric);
        assert(!hidden.text.includes('63') && !hidden.evidenceMids?.length);
        if (mode === 'guard') check(hidden,false,'63');
        console.log(mode, kind, 'withdrawal, follow-up, separation and collateral loss verified');
      } finally {
        run.stop();
        store.close();
      }
    }
  }
} finally {
  rmSync(base, { recursive:true });
}
