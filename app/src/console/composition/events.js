import { createEventBus } from '../../core/util.js';
import { createSseSender } from '../sse.js';
import { buildSessionMetrics, buildSessionView } from '../usage-report.js';

// The first session may be emitted only after the stores exist. Keep lookup lazy.
export function createConsoleEvents({ log, sseBacklogLimit, sseHeartbeatMs, getStore, getSessions }) {
  const bus = createEventBus();
  const sseClients = new Set();

  // SSE 背压与半开连接处理在 ../sse.js（含积压丢弃与写失败时关闭 socket）。
  const sseSend = createSseSender({ clients: sseClients, log, backlogLimit: sseBacklogLimit });
  const sseHeartbeat = setInterval(() => {
    // 遍历副本：sseSend 会顺手把坏客户端从集合里摘掉
    for (const res of [...sseClients]) sseSend(res, ': ping\n\n');
  }, sseHeartbeatMs);
  sseHeartbeat.unref?.();

  const emit = (type, payload) => {
    bus.emit(type, payload);
    if (!sseClients.size) return;
    let line = null;
    const sessionId = type === 'session-update'
      ? (typeof payload === 'string' ? payload : payload?.sessionId)
      : '';
    if (type === 'session-update' && sessionId) {
      try {
        // peek：只序列化、不修改，不需要 get() 那份全量 structuredClone
        // （运行中的会话每次更新都广播，克隆大会话会拖慢事件投递）
        const s = getSessions()?.peek(sessionId);
        if (s) {
          const view = buildSessionView(s, getStore());
          line = `event: ${type}\ndata: ${JSON.stringify({
            sessionId: s.id,
            chatKey: s.chatKey,
            startedAt: s.startedAt,
            status: s.status,
            waitUntil: s.waitUntil ?? null,
            activity: s.activity ?? '',
            webSearchCount: s.webSearchCount ?? 0,
            rounds: s.rounds ?? 0,
            // 人设标记要随 SSE 一起推：session-start 早于 systemPrompt 赋值，
            // 不带的话新会话的卡片要等下一次 HTTP 轮询（默认 4 秒）才补上。
            persona: view.persona || '',
            usage: s.usage ?? null,
            trigger: s.triggerSummary ?? '',
            triggerSummary: s.triggerSummary ?? '',
            triggerKind: s.triggerKind ?? '',
            triggerReason: s.triggerReason ?? s.contextReason ?? '',
            messages: s.messages ?? [],
            conversationMode: s.conversationMode ?? 'legacy',
            threadId: s.threadId ?? null,
            threadState: view.threadState ?? null,
            lifecycle: view.lifecycle,
            promptLayout: s.promptLayout ?? '',
            lifecycleContinuation: s.lifecycleContinuation === true,
            callUsage: s.callUsage ?? [],
            sessionMetrics: buildSessionMetrics(s),
            // sent/finishReason/error/endedAt 必须随 SSE 推下去：
            // 曾经载荷里没有它们，"已发送到 QQ"徽标只能等 HTTP 轮询带回来；
            // 而会话一结束轮询就不再拉详情（只刷 running/waiting），
            // 用户只能手动刷新才看得到最终发言 —— 这就是"详情更新不及时"。
            sent: s.sent ?? [],
            finishReason: s.finishReason ?? null,
            error: s.error ?? null,
            endedAt: s.endedAt ?? null
          })}\n\n`;
        }
      } catch { /* 失败就退回原 payload */ }
    }
    if (!line) line = `event: ${type}\ndata: ${JSON.stringify(payload ?? {})}\n\n`;
    for (const res of [...sseClients]) sseSend(res, line);
  };
  return { emit, sseClients, sseHeartbeat };
}
