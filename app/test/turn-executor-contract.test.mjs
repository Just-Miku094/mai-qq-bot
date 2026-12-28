import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'turn-contract-'));
const previous = process.env.QQ_AGENT_DATA_DIR;
process.env.QQ_AGENT_DATA_DIR = temp;
after(() => {
  if (previous == null) delete process.env.QQ_AGENT_DATA_DIR;
  else process.env.QQ_AGENT_DATA_DIR = previous;
  fs.rmSync(temp, { recursive: true, force: true });
});

const api = await import('../src/core/turn-executor.js');
const { bindDelivery } = await import('../src/core/turn-executor-delivery.js');
const { projectTranscript } = await import('../src/core/turn-executor-result.js');
const { checkToolCall, applyToolOutcome } = await import('../src/core/turn-executor-tools.js');
const { sourceRef } = await import('../src/living-memory/fact-source.js');

test('executor exposes only the three original entry points', () => {
  assert.deepEqual(Object.keys(api).sort(), ['finishBarrierBlock', 'lookupChatName', 'runAgent']);
  for (const [name, arity, type] of [
    ['finishBarrierBlock', 1, 'Function'], ['lookupChatName', 2, 'AsyncFunction'], ['runAgent', 3, 'AsyncFunction']
  ]) {
    assert.equal(api[name].length, arity);
    assert.equal(api[name].constructor.name, type);
  }
});

test('executor modules stay within 500 lines and form an acyclic graph rooted at the entry', () => {
  const root = new URL('../src/core/', import.meta.url);
  const files = fs.readdirSync(root).filter(name => /^turn-executor(?:-.+)?\.js$/u.test(name));
  const graph = new Map();
  for (const name of files) {
    const file = new URL(name, root);
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(text.trimEnd().split('\n').length <= 500, name);
    const imports = /(?:^\s*(?:import|export)\s+(?:[^;'"]*?\bfrom\s*)?|\bimport\s*\(\s*)['"]([^'"]+)['"]/gmu;
    const deps = [...text.matchAll(imports)].map(m => m[1]).filter(spec => spec.startsWith('.'))
      .map(spec => new URL(spec, file)).filter(url => new URL('.', url).href === root.href)
      .map(url => path.posix.basename(url.pathname));
    assert.ok(!deps.includes('orchestrator.js'), name);
    graph.set(name, deps.filter(dep => files.includes(dep)));
  }
  const seen = new Set();
  function visit(name, stack) {
    assert.ok(!stack.includes(name), [...stack, name].join(' -> '));
    if (seen.has(name)) return;
    for (const dep of graph.get(name)) visit(dep, [...stack, name]);
    seen.add(name);
  }
  visit('turn-executor.js', []);
  assert.deepEqual([...seen].sort(), files.sort());
});

test('group names cache successful string conversions only and preserve key identity', async () => {
  const keys = [];
  const agent = { chatNameCache: new Map(), onebot: { async getGroupInfo(id) {
    keys.push(id);
    if (keys.length === 1) throw new Error('offline');
    return { group_name: keys.length === 2 ? '' : keys.length };
  } } };
  for (const value of ['', '', '3', '3']) assert.equal(await api.lookupChatName(agent, 7), value);
  assert.equal(await api.lookupChatName(agent, '7'), '4');
  assert.deepEqual(keys, [7, 7, 7, '7']);
});

test('finish, failure, cooldown and visible delivery keep distinct tool barriers', () => {
  const { finishBarrierBlock: block } = api;
  const prior = block('finish', { priorFailure: true });
  const missing = block('finish', { unsentDeliveryFailure: true });
  const done = block('finish', { finished: true });
  assert.equal(new Set(['', prior, missing, done]).size, 4);
  const all = { priorFailure: true, unsentDeliveryFailure: true };
  assert.equal(block('finish', all), missing);
  assert.equal(block('send_message', all), '');
  assert.equal(block('send_message', { ...all, finished: true }), done);
  const session = { sent: [] };
  const outcome = (name, result) => applyToolOutcome({
    session, name, result, finish: false, priorFailure: false, unsentDeliveryFailure: false, autoFinishRequested: false
  });
  assert.equal(outcome('send_message', { isError: true, skillBlocked: true }).priorFailure, false);
  const partial = outcome('send_message', { partialFailure: true, autoFinished: true });
  assert.equal(partial.priorFailure, true);
  assert.equal(partial.autoFinishRequested, false);
  const cooldown = outcome('send_sticker', { isError: true, errorCode: 'action-cooldown' });
  assert.equal(cooldown.unsentDeliveryFailure, true);
  const order = [];
  const check = () => checkToolCall({
    ...cooldown, session, ctx: {}, name: 'finish', argsRaw: '{}',
    midRunGuard: { beforeTool(name, blocked) { order.push(blocked); } },
    delivery: { assertCurrent() { order.push('checked'); } }
  });
  check();
  session.visibleReply = true;
  check();
  cooldown.priorFailure = false;
  check();
  assert.deepEqual(order, [missing, prior, '', 'checked']);
});

test('revocable facts never persist a transcript, inline media also forces rollover', () => {
  const messages = [{ role: 'system', content: 'omit' }, { role: 'user', content: 'test' },
    { role: 'assistant', content: 'draft', reasoning_content: 'r' }];
  const project = (projectionRefs, staleTranscript = false) => projectTranscript({
    messages, session: { sent: [] }, conversationCfg: { mode: 'lifecycle' }, transcriptStart: 1,
    projectionRefs, staleTranscript
  });
  const plain = project([]);
  assert.equal(plain.transientRecall, false);
  assert.equal(plain.providerTranscriptDelta.length, 2);
  assert.notEqual(plain.providerTranscriptDelta[1].content, 'draft');
  assert.equal(plain.providerTranscriptDelta[1].reasoning_content, 'r');
  assert.deepEqual(project([], true), { ...plain, transientRecall: true });
  assert.deepEqual(project([{ mid: '5' }]), {
    transientRecall: true, providerTranscriptDelta: [], forceThreadRollover: ''
  });
  assert.equal(messages[2].content, 'draft');
  messages[1].content = [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }];
  assert.deepEqual(project([]), {
    transientRecall: false, providerTranscriptDelta: [], forceThreadRollover: 'multimodal-context'
  });
});

test('binding uses live fact references apart from media and cancels before the transport', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec("CREATE TABLE messages(chat_key,id,mid,ts,sender_id,text,reply,self,event_kind,state);" +
    "INSERT INTO messages VALUES('group:7',1,'5',1,'3','海风微凉',NULL,0,'message','acked')");
  const store = { db };
  const chatKey = 'group:7';
  const ref = sourceRef(store, chatKey, { id: 1, mid: '5' });
  assert.ok(ref);
  const projectionRefs = [];
  const ctx = { mediaSources: new Set(['9']) };
  const agent = { store, sender: { forTurn: guard => guard } };
  const { complete } = bindDelivery({
    agent, session: {}, chatKey, triggerEntries: [], manual: true, ctx, projectionRefs,
    midRunGuard: { beforeDelivery: () => true }, signal: new AbortController().signal
  });
  assert.equal(ctx.sender, ctx.deliveryCurrent);
  assert.equal(Object.keys(ctx).includes('assertProjection'), false);
  projectionRefs.push(ref);
  assert.equal(ctx.sender(), true);
  db.exec("UPDATE messages SET event_kind='recalled' WHERE id=1");
  assert.equal(ctx.sender(), false);
  assert.throws(ctx.assertProjection, { code: 'DELIVERY_CANCELLED' });
  await assert.rejects(complete({}), { code: 'DELIVERY_CANCELLED' });
  assert.deepEqual([...ctx.mediaSources], ['9']);
});

test('shutdown fences model return, tool dispatch, post-tool work and final correction', () => {
  const source = api.runAgent.toString().replace(/\s+/gu, '');
  const abort = 'signal.throwIfAborted()';
  let offset = 0;
  for (const token of [abort, 'awaitcomplete(', abort, 'midRunGuard.commitPending(', 'projectResponse(',
    abort, 'checkToolCall(', 'awaitexecuteTool(', 'recordToolResult(', abort, 'midRunGuard.flushBatch(',
    abort, 'midRunGuard.discardPending(', 'awaitensureDirectedReply(', 'returnprojectTranscript(']) {
    const pos = source.indexOf(token, offset);
    assert.ok(pos >= offset, token);
    offset = pos + token.length;
  }
});
