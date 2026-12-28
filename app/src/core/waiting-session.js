import { forgetWaiting } from './sessions-discard.js';
import { applyWaitingConversation } from './turn-decision.js';

function updateTrigger(session, trigger, triggerSummary) {
  session.trigger = trigger;
  session.triggerSummary = triggerSummary;
  session.triggerText = trigger.map((m) =>
    `${m.senderName || m.senderId}: ${String(m.text || '').slice(0, 80)}`).join(' | ').slice(0, 500);
}

// 只允许操作仍在内存、状态为 waiting 的条目，不能误删已运行的会话或其用量。
function waiting(sessions, id) {
  const session = id && sessions.current.get(id);
  return session?.status === 'waiting' ? session : null;
}

export function discardWaiting(agent, sessionId) {
  const session = waiting(agent.sessions, sessionId);
  if (!session || session.id !== sessionId || agent.sessions.discard(sessionId) !== true) return false;
  agent.emit('session-end', { sessionId, chatKey: session.chatKey, status: 'discarded', discarded: true });
  return true;
}

export function abortWaiting(agent, sessionId, error = '') {
  const session = waiting(agent.sessions, sessionId);
  if (!session) return;
  if (error) session.error = error;
  agent.sessions.finish(sessionId, 'aborted');
  agent.emit('session-end', { sessionId, chatKey: session.chatKey, status: 'aborted', error: session.error || null });
}

export function previewWaiting(agent, chatKey, batch, predicted, ms) {
  if (predicted.shouldRespond === false) {
    const id = batch.waitingSessionId;
    if (discardWaiting(agent, id) || !waiting(agent.sessions, id)) batch.waitingSessionId = null;
  } else {
    const trigger = agent.store.peekUnread(chatKey, 3);
    const first = trigger[0];
    const triggerSummary = first
      ? `${first.senderName || first.senderId}：${String(first.text || '').slice(0, 40)}`
      : '等待新消息聚批';
    const waitUntil = Date.now() + ms;
    const existing = waiting(agent.sessions, batch.waitingSessionId);
    const session = existing || agent.sessions.create({ chatKey, trigger, triggerSummary, status: 'waiting', waitUntil });
    // create 返回时可能已落盘。先登记，后续读线程、写会话或广播抛错都能收回。
    batch.waitingSessionId = session.id;
    if (existing) {
      session.waitUntil = waitUntil;
      updateTrigger(session, trigger, triggerSummary);
    }
    applyWaitingConversation(agent, session, predicted, chatKey);
    agent.sessions.update(session.id);
    if (existing) agent.emit('session-update', session.id);
    else agent.emit('session-start', { sessionId: session.id, chatKey, status: 'waiting', triggerSummary });
  }
  agent.emit('chat-update', chatKey);
}

export function promoteWaiting(sessions, sessionId, chatKey, trigger, summary) {
  const session = waiting(sessions, sessionId);
  if (!session || session.chatKey !== chatKey) return null;
  updateTrigger(session, trigger, summary);
  forgetWaiting(session);
  session.status = 'running';
  session.waitUntil = null;
  return session;
}
