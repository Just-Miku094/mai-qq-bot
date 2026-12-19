import { strict as assert } from 'node:assert';
import test from 'node:test';
import { bootConsole } from './helpers/console-boot.mjs';

test('会话轻量列表保持权限、分页和完整详情，未改动不重传', async t => {
  const { app, base, request, token } = await bootConsole(t);
  const rows = Array.from({ length: 2001 }, (_, i) => ({
    id: 'run-' + i, chatKey: 'group:3', startedAt: i + 1, status: 'done',
    trigger: '图 ' + i, activity: '', persona: '测试', contextReason: '被艾特',
    usage: { promptTokens: 8, completionTokens: 2, totalTokens: 10, calls: 1 },
    livingMemory: { detail: '不在列表内' }, callUsage: [{ model: '测试' }],
    conversationMode: 'legacy', rounds: 1, threadId: null
  }));
  const current = app.sessions.create({ chatKey: 'group:3', trigger: 'test', triggerSummary: '当前会话' });
  const full = app.sessions.listSummaries(1)[0];
  app.sessions.index = [full, ...rows];
  const path = '/api/sessions?view=list&limit=2000';
  const read = (url = path, tag) => fetch(base + url, {
    headers: { 'x-console-token': token, ...(tag && { 'if-none-match': tag }) }
  });
  const response = await read();
  assert.equal(response.status, 200);
  assert.match(response.headers.get('cache-control'), /no-store/);
  const tag = response.headers.get('etag');
  assert.match(tag || '', /^W\/"[0-9a-f]{32}"$/);
  const data = await response.json();
  assert.equal(tag, data.etag);
  assert.equal(data.sessions.length, 2000);
  assert.equal(data.sessions[0].id, current.id);
  assert.equal(data.sessions.at(-1).id, 'run-1998');
  assert.equal(data.sessions[1].usage.totalTokens, 10);
  assert.equal(data.sessions[1].triggerReason, '被艾特');
  assert.equal(data.sessions[1].persona, '测试');
  assert.equal(typeof data.sessions[1].sessionMetrics.estimatedCost, 'number');
  assert.equal(JSON.stringify(data).includes('不在列表内'), false);
  assert.equal(data.sessions[1].callUsage, undefined);
  const same = await read(path, tag);
  assert.equal(same.status, 304);
  assert.equal((await same.text()).length, 0);
  assert.equal(same.headers.get('etag'), tag);
  assert.match(same.headers.get('cache-control'), /no-store/);
  const denied = await fetch(base + path, { headers: { 'if-none-match': tag } });
  assert.equal(denied.status, 401);
  const next = await read(path + '&offset=2000', tag);
  assert.equal(next.status, 200);
  assert.equal((await next.json()).sessions[0].id, 'run-1999');
  const old = await read('/api/sessions?limit=2', tag);
  assert.equal(old.status, 200);
  const original = (await old.json()).sessions[1];
  assert.equal(original.livingMemory.detail, '不在列表内');
  assert.ok(original.callUsage);
  assert.equal((await request('GET', '/api/sessions/' + current.id)).body.id, current.id);
  rows[1750].trigger = '文字变了';
  const edited = await read(path, tag);
  assert.equal(edited.status, 200);
  const changed = await edited.json();
  assert.notEqual(changed.etag, tag);
  assert.equal(changed.sessions[1751].trigger, '文字变了');
  app.sessions.setActivity(current.id, '正在查看图片');
  const stillRunning = await read(path, changed.etag);
  assert.equal(stillRunning.status, 200);
  assert.equal((await stillRunning.json()).sessions[0].activity, '正在查看图片');
  app.sessions.index.splice(25, 1);
  const pruned = await read(path, stillRunning.headers.get('etag'));
  assert.equal(pruned.status, 200);
  assert.equal((await pruned.json()).sessions.at(-1).id, 'run-1999');
});
