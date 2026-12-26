import assert from 'node:assert/strict';
import { test } from 'node:test';
import { registerMemoryRoutes } from '../src/console/routes/memory.js';
import { trackConsolidation } from '../src/core/consolidation-jobs.js';

function createAgent() {
  return { consolidating: new Set(), runTasks: new Set(), memoryAbort: new AbortController() };
}

test('同一会话同步占位，其他会话能并行；异常和成功只释放自己的任务', async () => {
  const agent = createAgent();
  const gate = Promise.withResolvers();
  const task = trackConsolidation(agent, 'group:1', () => gate.promise);
  assert.ok(agent.runTasks.has(task));
  assert.ok(agent.consolidating.has('group:1'));
  await assert.rejects(trackConsolidation(agent, 'group:1', assert.fail), { statusCode: 409 });
  const other = trackConsolidation(agent, 'private:1', () => { throw new Error('failed'); });
  assert.equal(agent.runTasks.size, 2);
  await assert.rejects(other, /failed/);
  assert.deepEqual([...agent.runTasks], [task]);
  assert.deepEqual([...agent.consolidating], ['group:1']);
  gate.resolve('ok');
  assert.equal(await task, 'ok');
  assert.equal(agent.runTasks.size, 0);
  assert.equal(agent.consolidating.size, 0);
});

test('占位后立即中止不调用工作函数，停止后不再登记整理任务', async () => {
  const agent = createAgent();
  const task = trackConsolidation(agent, 'group:1', assert.fail);
  agent.memoryAbort.abort();
  await assert.rejects(task, { name: 'AbortError' });
  await assert.rejects(trackConsolidation(agent, 'group:1', assert.fail), { statusCode: 503 });
  assert.equal(agent.runTasks.size, 0);
  assert.equal(agent.consolidating.size, 0);
});

test('控制台并发请求只启动一次，重复返回 409，停止时返回 503 且不发送开始事件', async () => {
  const agent = createAgent();
  const gate = Promise.withResolvers();
  agent.consolidateMemoryForChat = (key, options) => trackConsolidation(agent, key, () => {
    assert.deepEqual(options, { userIds: ['123'], force: true });
    return gate.promise;
  });

  let post;
  const phases = [];
  registerMemoryRoutes({
    add(method, path, handler) {
      if (method === 'POST' && path === '/api/memory-files/consolidate') post = handler;
    }
  }, {
    orchestrator: agent,
    memory: {},
    getConfig: () => ({}),
    readBody: async () => ({ chatKey: 'group:1', userIds: [123] }),
    json: (_, status) => status,
    emit: (_, data) => phases.push(data.phase)
  });

  assert.deepEqual(await Promise.all([post(), post()]), [202, 409]);
  assert.deepEqual(phases, ['consolidate-start']);
  assert.equal(agent.runTasks.size, 1);
  gate.resolve({ ok: true });
  await Promise.all(agent.runTasks);
  agent.aborted = true;
  assert.equal(await post(), 503);
  assert.deepEqual(phases, ['consolidate-start', 'consolidate-done']);
});
