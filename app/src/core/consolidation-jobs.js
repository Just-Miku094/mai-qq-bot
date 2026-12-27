function stoppedError(agent) {
  if (!agent.draining && !agent.aborted && !agent.memoryAbort?.signal.aborted) return null;
  return Object.assign(new Error('记忆整理已取消，服务正在停止'), { name: 'AbortError', statusCode: 503 });
}

export function assertConsolidationActive(agent) {
  const error = stoppedError(agent);
  if (error) throw error;
}

// 控制台需要在返回 202 之前同步拒绝；直接调用和自动整理使用同一判断。
export function consolidationUnavailable(agent, chatKey) {
  return stoppedError(agent) || (agent.consolidating.has(chatKey)
    ? Object.assign(new Error('该群已在整理中'), { statusCode: 409 })
    : null);
}

export function trackConsolidation(agent, chatKey, work) {
  const error = consolidationUnavailable(agent, chatKey);
  if (error) return Promise.reject(error);

  // 先占位并登记，再开始工作；停机时也等到底层调用真正结束才释放。
  agent.consolidating.add(chatKey);
  const task = Promise.resolve().then(() => {
    assertConsolidationActive(agent);
    return work();
  }).finally(() => {
    agent.consolidating.delete(chatKey);
    agent.runTasks.delete(task);
  });
  agent.runTasks.add(task);
  return task;
}
