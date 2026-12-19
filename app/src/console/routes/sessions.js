// 会话快照 / 会话列表 / 暂停恢复 路由（从 console/app.js 拆出，2026-10-31 结构整治 M3）。
// `/api/models` 也在这个连续块里：它原本就注册在 sessions 前面，保持原位。
// 注意：`/api/sessions/:id` 在 app.js 更靠后的位置，不在这里，路由顺序不能动。
import { createHash } from 'node:crypto';
import { listModels } from '../../llm/llm.js';
import { timeControlState } from '../../core/time-control.js';

// 列表只传渲染、筛选和线程汇总要用的字段。倒计时由浏览器按绝对时刻计算，
// 避免仅因当前时间变化就让整页摘要失效。原接口及单条详情仍保留所有字段。
function listEntry(view) {
  const { id, chatKey, startedAt, status, trigger, triggerKind, triggerSummary,
    persona, conversationMode, threadId, threadState, lifecycle, usage } = view;
  return {
    id, chatKey, startedAt, status, trigger, triggerKind, triggerSummary,
    triggerReason: view.triggerReason || view.contextReason || '',
    persona, conversationMode, threadId, threadState,
    ...(view.waitUntil && { waitUntil: view.waitUntil }),
    ...(view.activity && { activity: view.activity }),
    ...(view.rounds && { rounds: view.rounds }),
    ...(view.webSearchCount && { webSearchCount: view.webSearchCount }),
    usage: usage && {
      totalTokens: usage.totalTokens, calls: usage.calls, promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens, cachedTokens: usage.cachedTokens
    },
    lifecycle: lifecycle && {
      isCurrent: lifecycle.isCurrent, state: lifecycle.state,
      deadline: lifecycle.deadline, hardDeadline: lifecycle.hardDeadline
    },
    sessionMetrics: { estimatedCost: view.sessionMetrics?.estimatedCost }
  };
}

export function registerSessionRoutes(router, deps = {}) {
  const json = deps.json;
  const readBody = deps.readBody;
  const emit = deps.emit;
  const getConfig = deps.getConfig;
  const sessions = deps.sessions;
  const store = deps.store;
  const orchestrator = deps.orchestrator;
  const buildSessionView = deps.buildSessionView;
  const getIncidentPilot = deps.getIncidentPilot;
  const getSlangPilot = deps.getSlangPilot;
  if (!router || !json || !readBody || !emit || !getConfig || !sessions || !store
    || !orchestrator || !buildSessionView || !getIncidentPilot || !getSlangPilot) {
    throw new Error('registerSessionRoutes 需要 router/json/readBody/emit/getConfig/sessions/store/orchestrator/buildSessionView/getter');
  }

  router.add('GET', '/api/models', async (req, res) => {
    try {
      const models = await listModels();
      return json(res, 200, { models });
    } catch (error) {
      return json(res, 502, { error: String(error?.message ?? error) });
    }
  });
  router.add('GET', '/api/sessions', async (req, res, params, url) => {
    // 单次最多 2000 条；支持 offset 游标，避免控制台一次拉走全部历史。
    const limit = Math.min(2000, Math.max(1, Number(url.searchParams.get('limit')) || 200));
    const offset = Math.max(0, Math.floor(Number(url.searchParams.get('offset')) || 0));
    const now = Date.now();
    const threadCache = new Map();
    const rows = sessions.listSummaries(offset + limit).slice(offset);
    const list = url.searchParams.get('view') === 'list';
    const result = {
      sessions: rows.map(session => {
        const view = buildSessionView(session, store, { now, threadCache });
        return list ? listEntry(view) : view;
      }),
      offset,
      limit,
      nextOffset: offset + rows.length,
      hasMore: rows.length >= limit
    };
    if (list) {
      // 校验的是完整的当前页，包含旧行修订、移除、价格和线程状态。只在已鉴权的
      // GET 内比较，不在代理或磁盘留存会话。弱标签允许同一份 JSON 有不同压缩格式。
      const digest = createHash('sha256').update(JSON.stringify(result)).digest('hex').slice(0, 32);
      result.etag = 'W/"' + digest + '"';
      res.setHeader('etag', result.etag);
      if (req.headers['if-none-match'] === result.etag) {
        res.writeHead(304, { 'cache-control': 'private, no-store', vary: 'Accept-Encoding' });
        return res.end();
      }
    }
    return json(res, 200, result);
  });
  router.add('GET', '/api/chats', async (req, res) => {
    const cfgNow = getConfig();
    const incidentPilot = getIncidentPilot();
    const chats = store.listChats().map((key) => {
      const meta = store.getChatMeta(key);
      return {
        key,
        ...meta,
        lastDecision: orchestrator.decisionFor(key),
        incidentControl: incidentPilot?.getChatControl(key) || null,
        incidentDecision: incidentPilot?.chatDecision(key, meta) || null,
        ...(cfgNow.timeControl?.enabled
          ? { timeControl: timeControlState(cfgNow.timeControl, key) } : {})
      };
    })
      .sort((a, b) => b.lastTs - a.lastTs);
    // 附带群名，让 UI 能显示"群名（群号）"。
    // 群名要调 OneBot 拿，可能慢或失败 —— 用 allSettled 保证绝不影响主流程：
    // 拿不到的 chatName 为空，UI 自动退回只显示群号。
    await Promise.allSettled(chats.map(async (c) => {
      const m = /^group:(\d+)$/.exec(String(c.key || ''));
      if (!m) { c.chatName = ''; return; }
      try {
        c.chatName = await Promise.race([
          orchestrator.getChatName(m[1]),
          new Promise((resolve) => setTimeout(() => resolve(''), 3000))   // 3s 超时保护
        ]) || '';
      } catch { c.chatName = ''; }
    }));
    return json(res, 200, { chats });
  });
  router.add('GET', '/api/chats/decisions', async (req, res, params, url) => {
    const chatKey = String(url.searchParams.get('chatKey') || '').trim();
    if (!/^(group|private):\d+$/.test(chatKey)) return json(res, 400, { ok: false, error: 'chatKey 格式错误' });
    const limit = Math.max(1, Math.min(50, Number(url.searchParams.get('limit')) || 20));
    return json(res, 200, { ok: true, chatKey, decisions: orchestrator.decisionsFor(chatKey, limit) });
  });
  router.add('POST', '/api/pause', async (req, res) => {
    const body = await readBody(req);
    const wasPaused = orchestrator.paused;
    orchestrator.setPaused(!!body.paused);
    if (body.paused) getSlangPilot()?.abortResearch('机器人已暂停');
    else getSlangPilot()?.resumeQueued();
    if (wasPaused && !orchestrator.paused && !body.skipBacklog) {
      // 恢复时自动补处理暂停期间积压的未读消息
      orchestrator.drainBacklogAfterResume();
    }
    return json(res, 200, { ok: true, paused: orchestrator.paused });
  });
  router.add('DELETE', '/api/pause', async (req, res) => {
    orchestrator.setPaused(false);
    getSlangPilot()?.resumeQueued();
    const marked = {};
    for (const chatKey of store.listChats()) {
      const n = store.drainUnread(chatKey).length;
      if (n > 0) marked[chatKey] = n;
    }
    emit('chat-update', '*');
    return json(res, 200, { ok: true, paused: false, marked });
  });
}
