// Independent regression controls. All messages and cards are local synthetic data.
// Run from a network-isolated process. No transport or inference is instantiated.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

process.umask(0o077);
const app = resolve(process.argv[2]);
const load = name => import(pathToFileURL(join(app, 'src', name + '.js')));
const root = mkdtempSync(join(tmpdir(), 'context-controls-'));
process.env.QQ_AGENT_DATA_DIR = root;
// An app configuration debounce may run after the last fixture finishes.
// The directory belongs to this process, and contains synthetic data only.
process.once('exit', () => rmSync(root, { recursive: true, force: true }));
const reverse = process.argv.includes('--reverse');
const order = items => reverse ? [...items].reverse() : items;
const results = {};
function count(name) { results[name] = (results[name] || 0) + 1; }
const owner = { senderId: '41', senderName: '青桐' };
const peer = { ...owner, senderId: '42' };
const groups = ['group:61', 'private:41'];
const first = '我喜欢喝绿茶。', second = '我喜欢听雨声。';
const moment = Date.now() - 3600000;
const clean = (s, n) => String(s || '').trim().slice(0, n);

try {
  const { ChatStore } = await load('core/store');
  const { LivingMemoryRuntime } = await load('living-memory/runtime');
  const { LivingMemoryService } = await load('living-memory/service');
  const { captureStatement, prepareCapture, storeCapturedCard } = await load('living-memory/fact-capture');
  const { cardProjector, projectionCollector } = await load('living-memory/fact-projection');
  const { projectionValid, sourceRef } = await load('living-memory/fact-source');
  const { markRecalled } = await load('console/recall-sync');
  const { withProjectionRequest } = await load('core/projection-guard');
  const { createDeliveryGuard } = await load('core/delivery-guard');
  const { turnRecall } = await load('llm/supplemental-recall');
  const { checkContext } = await import('./guard.mjs');
  const cfg = { livingMemory: { enabled: true, mode: 'active', allowPrivate: true,
    maxRecallItems: 2, recentMemoryCount: 0 } };

  async function fixture(key, test) {
    const dataDir = mkdtempSync(join(root, 'control-'));
    const store = new ChatStore(0, { dataDir });
    const service = new LivingMemoryService({ file: join(dataDir, 'cards.db'), embedder: { ready: () => false } });
    const post = (mid, text, extra = {}, scope = key) => store.appendIncoming(scope,
      { mid, ts: moment + mid * 100, text, ...owner, ...extra }, { recordOnly: true });
    const save = async (rows, text) => {
      const lines = rows.map(row => captureStatement(store, key, row, clean));
      const { refs } = prepareCapture(store, [{ turnId: 'unit', lines }], 4096);
      assert.equal(refs.length, rows.length);
      // The extraction result cannot supply its own program receipt.
      const cloned = structuredClone(lines);
      assert.equal(prepareCapture(store, [{ turnId: 'unit', lines: cloned }], 4096).refs.length, 0);
      return storeCapturedCard(service, { scopeKey: key, type: 'preference', participants: [owner.senderName],
        summary: text, content: text, source: { createdAt: moment + 500 } }, { messageStore: store, sourceRefs: refs });
    };
    const project = (card, q, chatKey = key) => {
      const projector = cardProjector({ dataDir, cfg, q, chatKey, messages: store, store: service.store });
      const item = projector(card);
      const collector = projectionCollector();
      if (item) collector.add(item, false);
      const view = collector.finish({ text: item?.summary || '', entries: collector.entries }, store, chatKey);
      assert.equal(view.evidenceMids, undefined);
      assert.doesNotMatch(JSON.stringify(view), /projectionRefs|digest|senderId/u);
      return view;
    };
    try { await test({ dataDir, key, store, service, post, save, project }); }
    finally { service.close(); if (store.db.isOpen) store.close(); rmSync(dataDir, { recursive: true, force: true }); }
  }

  // Always preserve the original guard; context is an additional veto only.
  function accepted(store, key, refs) {
    if (!refs?.length || !projectionValid(store, key, refs)) return false;
    const v = checkContext(store, key, refs);
    assert.equal(typeof v.ok, 'boolean');
    return v.ok;
  }
  const deliveryFor = (store, chatKey, projectionRefs, mids) => createDeliveryGuard({
    store, chatKey, projectionRefs, mediaSources: new Set(mids), midRunGuard: { beforeDelivery: () => true }
  });

  async function pins(key) {
    await fixture(key, async ({ store, post, save, project }) => {
      const a = post(1, first), b = post(2, second);
      const card = await save([a, b], first + second);
      const q = post(6, '我上次提了哪些爱好？');
      const view = project(card, q);
      assert.equal(view.text, first + second);
      assert.deepEqual(view.projectionRefs.map(ref => ref.mid).sort(), ['1', '2']);
      const ref = view.projectionRefs.find(r => r.mid === '1');
      const other = key.startsWith('group:') ? 'group:62' : 'group:61';
      for (const sibling of [other, key.startsWith('group:') ? 'private:41' : 'private:42']) {
        post(1, first, sibling === 'private:42' ? peer : owner, sibling);
        const question = post(6, q.text, sibling === 'private:42' ? peer : owner, sibling);
        assert.equal(project(card, question, sibling).text, '');
        assert.equal(accepted(store, sibling, [ref]), false);
        markRecalled(store, sibling, 1);
        assert.equal(accepted(store, key, [ref]), true);
        count('sameMidDifferentScope');
      }
      for (const actor of [peer, { ...owner, senderName: '西岭' }, { ...owner, senderId: '' }]) {
        const wrong = post(7 + (results.identity || 0), q.text, actor);
        assert.equal(project(card, wrong).text, '');
        count('identity');
      }
      for (const patch of [{ id: b.id }, { mid: b.mid }, { ts: ref.ts + 1 },
        { senderId: peer.senderId }, { digest: 'fake' }, { end: ref.end - 1 }, { chatKey: other }]) {
        const forged = [{ ...ref, ...patch }];
        assert.equal(accepted(store, key, forged), false);
        await assert.rejects(withProjectionRequest({ store, chatKey: key, refs: forged },
          () => assert.fail('forged request')), { code: 'DELIVERY_CANCELLED' });
        assert.equal(deliveryFor(store, key, forged).beforeDelivery(), false);
        count('forgedPins');
      }
      assert.equal(sourceRef(store, key, { ...a, ...peer }), null);
      markRecalled(store, key, 1);
      const kept = project(card, q);
      assert.equal(kept.text, second);
      assert.deepEqual(kept.projectionRefs.map(r => r.mid), ['2']);
      assert.equal(accepted(store, key, kept.projectionRefs), true);
      assert.equal(accepted(store, key, view.projectionRefs), false);
      count('siblingPreserved');
    });
  }

  async function stage(key, phase, mutation) {
    await fixture(key, async ({ store, post, save, project }) => {
      const a = post(1, first);
      const card = await save([a], first);
      const q = post(6, '还记得我喜欢喝什么吗？');
      const initial = project(card, q);
      const refs = initial.projectionRefs;
      assert.equal(initial.text, first);
      assert.equal(accepted(store, key, refs), true);
      const delivery = deliveryFor(store, key, refs);
      const other = key.startsWith('private:') ? 'group:62' : 'private:41';
      post(1, first, owner, other);
      const did = { injected: 0, requests: 0, sends: 0, interrupted: false };
      const contextOnly = mutation === 'retract';
      const survives = ['other', 'neighbor', 'peer', 'duplicate', 'unrelated'].includes(mutation);
      const inject = async at => {
        if (phase !== at) return;
        // Simulate a concurrent DB change after an actual async handoff.
        await Promise.resolve();
        did.injected++;
        const reply = { ...owner, self: false, messageId: a.mid, text: first };
        switch (mutation) {
          case 'withdraw':
            markRecalled(store, key, a.mid);
            break;
          case 'edit':
            assert.equal(store.db.prepare('UPDATE messages SET text=? WHERE chat_key=? AND id=?')
              .run('我不喜欢喝绿茶。', key, a.id).changes, 1);
            break;
          case 'correct':
            post(9, '更正，之前说错了。', { reply });
            break;
          case 'retract':
            post(9, '上面那句是帮朋友转达的。', { reply });
            break;
          case 'peer':
            post(9, '更正，之前说错了。', { reply, ...peer });
            break;
          case 'neighbor':
            post(9, '车来了。');
            markRecalled(store, key, 9);
            break;
          case 'other':
            markRecalled(store, other, 1);
            break;
          case 'unrelated':
            post(9, '今天下雨了。');
            break;
          case 'duplicate':
            assert.equal(post(1, first).duplicate, true);
            break;
          case 'prune':
          case 'tombstone': {
            if (mutation === 'tombstone') markRecalled(store, key, a.mid);
            store.maxPerChat = 2;
            post(9, '我出门了。');
            assert.equal(store.getMessage(key, a.id), null);
            const replay = post(1, first);
            if (mutation === 'tombstone') {
              assert.equal(replay.duplicate, true);
              assert.equal(replay.eventKind, 'recalled');
              assert.equal(replay.id, null);
            } else assert.notEqual(replay.id, a.id);
            break;
          }
          default: assert.fail('unknown injection');
        }
        assert.equal(projectionValid(store, key, refs), survives || contextOnly, mutation);
        assert.equal(accepted(store, key, refs), survives, mutation);
      };
      const assertRelated = () => {
        if (!accepted(store, key, refs)) throw Object.assign(new Error('invalid source'), { code: 'DELIVERY_CANCELLED' });
      };
      await inject('request');
      const attempt = withProjectionRequest({ store, chatKey: key, refs, assertRelated }, async ({ signal, beforeRequest }) => {
        beforeRequest();
        did.requests++;
        await inject('model');
        did.interrupted = signal.aborted;
        return 'late result';
      });
      if (!survives && phase !== 'send') {
        await assert.rejects(attempt, { code: 'DELIVERY_CANCELLED' });
      } else {
        assert.equal(await attempt, 'late result');
        await inject('send');
        const original = delivery.beforeDelivery();
        assert.equal(original, survives || contextOnly);
        if (original && accepted(store, key, refs)) did.sends++;
      }
      assert.equal(did.injected, 1);
      assert.equal(did.requests, Number(phase !== 'request' || survives));
      assert.equal(did.sends, Number(survives));
      if (phase === 'model' && ['withdraw', 'tombstone'].includes(mutation)) assert.equal(did.interrupted, true);
      if (!survives) {
        const again = project(card, q);
        assert.equal(again.text === first, contextOnly);
        assert.equal(accepted(store, key, again.projectionRefs), false);
      }
      count('stage_' + phase);
      count(survives ? 'unchangedAllowed' : contextOnly ? 'contextVeto' : 'sourceVeto');
      count('case_' + mutation);
    });
  }

  async function coldReplay(key) {
    await fixture(key, async ({ store, dataDir, post, save, project }) => {
      const row = post(1, first);
      const card = await save([row], first);
      const q = post(6, '我喜欢喝什么？');
      const refs = project(card, q).projectionRefs;
      assert.equal(accepted(store, key, refs), true);
      markRecalled(store, key, 1);
      store.maxPerChat = 2;
      post(9, '快到了。');
      assert.equal(store.getMessage(key, row.id), null);
      store.close();
      const reopened = new ChatStore(0, { dataDir });
      try {
        const replay = reopened.appendIncoming(key, { mid: 1, text: first, ...owner, ts: row.ts }, { recordOnly: true });
        assert.equal(replay.duplicate, true);
        assert.equal(replay.id, null);
        assert.equal(replay.eventKind, 'recalled');
        assert.equal(projectionValid(reopened, key, refs), false);
        assert.equal(reopened.db.prepare('SELECT count(*) AS n FROM messages WHERE chat_key=? AND mid=?').get(key, '1').n, 0);
        count('coldReplay');
      } finally { reopened.close(); }
    });
  }

  async function numeric(key, mutation) {
    await fixture(key, async ({ store, dataDir, service, post, save, project }) => {
      const scope = key.startsWith('private:') ? 'group:61' : 'private:41';
      const obj = '环轨推进器';
      const text = mutation === 'wrong' ? '装配环轨推进器，调到67' : '装配环轨推进器，调到65';
      if (mutation !== 'absent') {
        post(1, text, mutation === 'peer' ? peer : owner, mutation === 'cross' ? scope : key);
      }
      if (mutation === 'recalled') markRecalled(store, key, 1);
      const detail = owner.senderName + '的' + obj + '调到65。';
      service.store.upsertMemory({ scopeKey: key, type: 'fact', summary: '曾经讨论组件配置',
        content: detail, participants: [owner.senderName], source: { createdAt: moment + 500 }, importance: 4 },
      { id: 'configuration' });
      const plain = mutation === 'grounded' && key.startsWith('group:') ? post(2, first) : null;
      const q = post(7, '上次的环轨推进器是多少来着？', { ts: Date.now(), mentionsSelf: true });
      const runtime = new LivingMemoryRuntime({ getConfig: () => cfg, dataDir, service });
      try {
        const view = await runtime.recall({ chatKey: key, triggerEntries: [q], messageStore: store });
        assert.equal(view.mode, 'active');
        if (mutation !== 'grounded') {
          assert.doesNotMatch(view.text, /65/u);
          assert.equal(view.evidenceMids?.length || 0, 0);
          count('unsupportedQuantity');
          return;
        }
        assert.ok(view.text.includes(obj + '调到65'), key.split(':')[0]);
        assert.deepEqual(view.evidenceMids, ['1']);
        assert.ok(view.projectionRefs?.length);
        assert.equal(projectionValid(store, key, view.projectionRefs), true);
        count('groundedQuantity');
        if (key.startsWith('group:')) {
          const card = await save([plain], first);
          const normal = project(card, q);
          assert.equal(accepted(store, key, normal.projectionRefs), true);
          const trigger = { ...q, media: [{ kind: 'image' }] };
          for (const initialRecall of [normal, view]) {
            const projectionRefs = [...initialRecall.projectionRefs];
            const mediaSources = new Set(initialRecall.evidenceMids);
            const pending = { userMessage: { content: '图片' }, absorbed: [trigger],
              attachedCount: 1, attachedMids: [String(q.mid)] };
            const flow = turnRecall({ cfg, chatKey: key, store, ctx: { mediaSources }, projectionRefs,
              session: { livingMemory: {} }, triggerEntries: [trigger], initialRecall, queryAvailable: true,
              livingMemory: { dataDir, recall: async () => assert.fail('unexpected secondary lookup') } });
            await flow.prepare(pending, true);
            assert.equal(pending.photoQuery, initialRecall === normal ? true : undefined);
            assert.deepEqual([...mediaSources], initialRecall === normal ? [] : ['1']);
            assert.deepEqual(projectionRefs, initialRecall.projectionRefs);
            count('photoChecks');
          }
        }
        const guard = deliveryFor(store, key, view.projectionRefs, view.evidenceMids);
        assert.equal(guard.current(), true);
        markRecalled(store, key, 1);
        assert.equal(guard.beforeDelivery(), false);
        count('groundedThenWithdrawn');
      } finally { runtime.service = null; runtime.stop(); }
    });
  }

  async function scoped(key) {
    await fixture(key, async ({ store, post, save, project }) => {
      const a=post(1,first), b=post(2,second);
      const c=await save([a,b],first+second);
      post(3,'我刚才说喜欢绿茶是反话。');
      const q=post(6,'上次我说过的爱好呢？');
      const v=project(c,q);
      assert.equal(v.text,first+second);
      const keep=v.projectionRefs.filter(r=>accepted(store,key,[r]));
      assert.deepEqual(keep.map(r=>r.mid),['2']);
      assert.equal(accepted(store,key,v.projectionRefs),false);
      assert.equal(project(c,q).text,first+second);
      count('oneCardOneConflict');
    });
    await fixture(key, async ({store,post,save,project})=>{
      const a=post(1,first);
      const c=await save([a],first);
      const q=post(6,'喜欢喝茶吗？');
      const pins=project(c,q).projectionRefs;
      assert.equal(accepted(store,key,pins),true);
      post(7,'刚才说的绿茶只是举例。',{reply:{...owner,messageId:a.mid,text:first,self:false}});
      assert.equal(accepted(store,key,pins),false);
      store.db.prepare("DELETE FROM messages WHERE chat_key=? AND mid='7'").run(key);
      // This is a deliberately retained counterexample, not durable conflict storage.
      assert.equal(accepted(store,key,pins),true);
      count('prunedQualifierReopens');
    });
    await fixture(key,async({store,post})=>{
      const old=post(1,'装配昼轨推进器，调到65');
      const fresh=post(2,'装配夜轨推进器，调到67');
      const roots=[old,fresh].map(row=>sourceRef(store,key,row));
      assert(roots.every(ref=>projectionValid(store,key,[ref])));
      const before=deliveryFor(store,key,[roots[0]],['1']);
      const after=deliveryFor(store,key,[roots[1]],['2']);
      post(4,'更正，我刚才设置错了。',{reply:{...owner,messageId:'1',text:old.text,self:false}});
      assert.equal(before.beforeDelivery(),false);
      assert.equal(after.beforeDelivery(),true);
      assert.equal(projectionValid(store,key,[roots[0]]),false);
      assert.equal(projectionValid(store,key,[roots[1]]),true);
      count('twoSettings');
    });
  }
  for (const key of order(groups)) {
    await scoped(key);
    await pins(key);
    await coldReplay(key);
    for (const phase of order(['request', 'model', 'send'])) {
      const mutations = ['withdraw', 'edit', 'correct', 'retract', 'other',
        'neighbor', 'duplicate', 'prune', 'tombstone', 'unrelated'];
      if (key.startsWith('group:')) mutations.push('peer');
      for (const mutation of order(mutations)) await stage(key, phase, mutation);
    }
    for (const mutation of order(['absent', 'wrong', 'peer', 'cross', 'recalled', 'grounded'])) {
      await numeric(key, mutation);
    }
  }
  console.log(JSON.stringify(Object.fromEntries(Object.entries(results).sort())));
} finally { rmSync(root, { recursive: true, force: true }); }
