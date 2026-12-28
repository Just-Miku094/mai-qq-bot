// Synthetic trigger-only fixture. Simulate the extraction result inside this process.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Socket } from 'node:net';

process.umask(0o077);
const home = mkdtempSync(join(tmpdir(), 'trigger-policy-'));
process.env.QQ_AGENT_DATA_DIR = home;
const app = resolve(process.argv[2]);
const load = name => import(pathToFileURL(join(app, 'src', name + '.js')));
const original = globalThis.fetch;
Socket.prototype.connect = () => { throw new Error('No transport'); };
try {
  const { ChatStore } = await load('core/store');
  const { setRuntimeConfig, DEFAULT_CONFIG } = await load('core/config');
  const { LivingMemoryRuntime } = await load('living-memory/runtime');
  const { LivingMemoryService } = await load('living-memory/service');
  const model = structuredClone(DEFAULT_CONFIG);
  Object.assign(model.api, { provider: '', apiFormat: 'openai', model: 'fixture',
    baseUrl: 'http:' + '//offline.invalid' });
  setRuntimeConfig(model);
  const cfg = { livingMemory: { enabled: true, autoCapture: true, captureAllMessages: false,
    captureMinMessages: 20, captureIdleMs: 90000, allowPrivate: false, mode: 'active' } };
  const store = new ChatStore(0, { dataDir: home });
  const service = new LivingMemoryService({ file: join(home, 'cards.db'), embedder: { ready: () => false } });
  const runtime = new LivingMemoryRuntime({ getConfig: () => cfg, dataDir: home, messageStore: store, service });
  const person = { senderId: '2', senderName: '晴木' };
  const message = '我喜欢听民谣。';
  const alternative = '晴木偏爱民谣音乐。';
  const aside = '本句不在触发回合里。';
  let calls = 0;
  try {
    const result = {};
    for (const [i, action] of ['empty', 'restated', 'literal', 'private'].entries()) {
      const key = action === 'private' ? 'private:2' : 'group:' + (i + 1);
      const add = (mid, text) => store.appendIncoming(key, { ...person, mid, text }, { recordOnly: true });
      const start = calls;
      globalThis.fetch = async (_url, init) => {
        calls++;
        assert(init.body.includes(message) && !init.body.includes(aside));
        assert.doesNotMatch(init.body, /projectionRefs|sourceRefs|evidenceMids|_factVersion|digest/);
        const summary = action === 'restated' ? alternative : message;
        const cards = action === 'empty' ? [] : [{
          type: 'preference', summary, content: summary, participants: [person.senderName]
        }];
        return Response.json({ choices: [{ message: { content: JSON.stringify(cards), role: 'assistant' }, finish_reason: 'stop' }] });
      };
      const rows = [add(1, aside), add(2, aside), add(3, message), add(4, aside)];
      for (const row of rows) runtime.captureIncoming({ chatKey: key, message: row });
      const turns = () => service.store.db.prepare('SELECT count(*) AS n FROM turns WHERE scope_key=?').get(key).n;
      assert.equal(turns(), 0);
      runtime.captureTurn({ chatKey: key, triggerEntries: [rows[2]], sent: [] });
      assert.equal(turns(), Number(action !== 'private'));
      assert.equal(calls, start);
      const { created } = await runtime.flush(key);
      const cards = service.store.listMemories({ scopeKeys: [key] }).entries;
      const bound = cards.filter(c => service.store.factBindings(c)?.some(f => f.field === 'summary' && f.refs.length)).length;
      assert.equal(calls - start, Number(action !== 'private'));
      assert.equal(cards.length, created);
      assert.equal(created, Number(action === 'restated' || action === 'literal'));
      assert.equal(bound, Number(action === 'literal'));
      result[action] = { incoming: rows.length, turns: turns(), mockCalls: calls - start, created, bound };
    }
    console.log(JSON.stringify(result));
  } finally {
    await runtime.drain();
    store.close();
  }
} finally {
  globalThis.fetch = original;
  rmSync(home, {recursive:true,force:true});
}
