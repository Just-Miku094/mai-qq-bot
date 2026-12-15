import { chatAllowed } from '../../core/access.js';
import { conversationConfigForChat, getConfig, storeConfigForChat, updateConfig } from '../../core/config.js';
import { idList } from '../../core/list.js';
import { TIME_ZONE, timeControlState } from '../../core/time-control.js';
import { buildSessionView } from '../usage-report.js';
import { registerOutboxRoutes } from './outbox.js';
import { registerPilotQueueRoutes } from './pilot-queues.js';
import { registerSessionRoutes } from './sessions.js';

function registerPilotActions({
  router, store, json, getIdentityPilot, readBody, qzoneInteractions, dailyMoments, emit, sessions, orchestrator,
  getIncidentPilot, getSlangPilot, auditWrite, effects, incidentPilotStatus
}) {
  router.add('GET', '/api/group-policy', async (req, res) => {
    const cfgNow = getConfig();
    const gameChats = new Set((cfgNow.groupGame?.chats || []).map((id) => `group:${id}`));
    const rows = store.listChats()
      .filter((key) => String(key).startsWith('group:'))
      .map((chatKey) => ({
        chatKey,
        allowed: chatAllowed(chatKey, cfgNow),
        randomPercent: Number(storeConfigForChat(chatKey)?.randomPercent) || 0,
        conversationMode: conversationConfigForChat(chatKey).mode,
        timeControl: timeControlState(cfgNow.timeControl, chatKey),
        groupGame: gameChats.has(chatKey),
        dailyMoments: cfgNow.dailyMoments?.enabled === true
      }));
    return json(res, 200, { ok: true, rows });
  });

  router.add('GET', '/api/identity-pilot/people', async (req, res, params, url) => {
    if (!getIdentityPilot()?.active) {
      return json(res, 409, { error: '统一身份库未启用' });
    }
    const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 100));
    return json(res, 200, {
      status: getIdentityPilot().status(),
      people: getIdentityPilot().listPeople(limit)
    });
  });
  router.add('GET', '/api/identity-pilot/incoming-friend-requests', async (req, res, params, url) => {
    if (
      !getIdentityPilot()?.active
      || getConfig().identityPilot?.incomingFriendRequest?.enabled !== true
    ) {
      return json(res, 409, { error: '入站好友请求审批功能未启用' });
    }
    return json(res, 200, {
      status: getIdentityPilot().status(),
      requests: getIdentityPilot().listIncomingFriendRequests({
        status: url.searchParams.get('status') || '',
        limit: Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 100))
      })
    });
  });
  router.add('GET', '/api/identity-pilot/friend-proposals', async (req, res, params, url) => {
    if (!getIdentityPilot()?.active || getConfig().identityPilot?.friendProposal?.enabled !== true) {
      return json(res, 409, { error: '主动好友候选功能未启用' });
    }
    return json(res, 200, {
      status: getIdentityPilot().status(),
      proposals: getIdentityPilot().listFriendProposals({
        status: url.searchParams.get('status') || '',
        limit: Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 100))
      })
    });
  });
  router.add('GET', '/api/identity-pilot/friend-opportunities', async (req, res, params, url) => {
    if (!getIdentityPilot()?.active || getConfig().identityPilot?.friendProposal?.enabled !== true) {
      return json(res, 409, { error: '主动好友候选功能未启用' });
    }
    return json(res, 200, {
      status: getIdentityPilot().status(),
      opportunities: getIdentityPilot().listFriendOpportunities({
        status: url.searchParams.get('status') || '',
        limit: Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 100))
      })
    });
  });
  router.add('POST', '/api/qzone-interactions/run', async (req, res) => {
    const body = await readBody(req);
    if (body.confirm !== true) {
      return json(res, 409, { error: '手动执行动态互动需要显式确认' });
    }
    try {
      return json(res, 200, await qzoneInteractions.runNow(String(body.kind || 'all')));
    } catch (error) {
      return json(
        res,
        error.httpStatus || (error.code === 'TIME_CONTROL_INACTIVE' ? 409 : 500),
        { error: String(error?.message ?? error), code: error.code || '' }
      );
    }
  });
  router.add('GET', '/api/time-control/status', async (req, res) => {
    const cfgNow = getConfig();
    const now = Date.now();
    const keys = [...new Set([
      ...store.listChats(),
      ...idList(cfgNow.allow?.groups).map((id) => `group:${id}`),
      ...idList(cfgNow.allow?.private).map((id) => `private:${id}`),
      ...Object.keys(cfgNow.timeControl?.overrides || {})
    ])];
    return json(res, 200, {
      timeZone: TIME_ZONE, now,
      global: timeControlState(cfgNow.timeControl, '', now),
      chats: keys.map((chatKey) => ({
        chatKey, ...timeControlState(cfgNow.timeControl, chatKey, now)
      }))
    });
  });
  router.add('POST', '/api/daily-moments/run', async (req, res) => {
    const body = await readBody(req);
    if (body.publish === true && body.confirm !== true) {
      return json(res, 409, { error: '发布说说需要显式确认' });
    }
    try {
      const result = await dailyMoments.runNow({
        ...(body.dayKey ? { dayKey: String(body.dayKey) } : {}),
        publish: body.publish === true,
        force: body.force === true,
        confirmDuplicateRisk: body.confirmDuplicateRisk === true
      });
      return json(res, 200, result);
    } catch (error) {
      return json(res, error.httpStatus || (error.code === 'TIME_CONTROL_INACTIVE' ? 409 : 500), {
        error: String(error?.message ?? error), code: error.code || ''
      });
    }
  });
  registerSessionRoutes(router, {
    json, readBody, emit, getConfig, sessions, store, orchestrator, buildSessionView,
    getIncidentPilot, getSlangPilot
  });

  router.add('DELETE', /^\/api\/persona-templates\/(custom_\d+)$/, async (req, res, params) => {
    const idx = Number(params[1].replace('custom_', ''));
    const next = (getConfig().customPersonas || []).filter((_, i) => i !== idx);
    updateConfig({ customPersonas: next });
    return json(res, 200, { ok: true });
  });
  router.add('POST', /^\/api\/identity-pilot\/friend-proposals\/(fp_[a-f0-9]{12})\/decision$/i, async (req, res, params) => {
    if (!getIdentityPilot()?.active || getConfig().identityPilot?.friendProposal?.enabled !== true) {
      return json(res, 409, { error: '主动好友候选功能未启用' });
    }
    const body = await readBody(req);
    if (!['approve', 'reject'].includes(body.decision)) {
      return json(res, 400, { error: 'decision 必须是 approve 或 reject' });
    }
    try {
      const result = await getIdentityPilot().decideFriendProposal(
        params[1],
        body.decision,
        { decidedBy: 'console' }
      );
      emit('identity-pilot-update', getIdentityPilot().status());
      return json(res, 200, result);
    } catch (error) {
      return json(res, 409, { error: String(error?.message ?? error) });
    }
  });
  router.add('POST', /^\/api\/daily-moments\/records\/([\w-]+)\/edit$/, async (req, res, params) => {
    const body = await readBody(req);
    try {
      const result = await dailyMoments.editDraft(params[1], { content: body.content });
      auditWrite('moments.edit', `moments:${params[1]}`, { req, length: String(body.content || '').length });
      return json(res, 200, { ok: true, content: result.record.content });
    } catch (error) {
      return json(res, error.httpStatus || 500, { error: String(error?.message ?? error), code: error.code || '' });
    }
  });

  router.add('POST', /^\/api\/daily-moments\/records\/([\w-]+)\/(publish|reconcile|resolve)$/, async (req, res, params) => {
    const body = await readBody(req);
    if (params[2] === 'publish' && body.confirm !== true) {
      return json(res, 409, { error: '发布草稿需要显式确认' });
    }
    if (params[2] === 'resolve' && body.confirm !== true) {
      return json(res, 409, { error: '人工核对结果需要显式确认' });
    }
    try {
      const result = params[2] === 'publish'
        ? await dailyMoments.publishDraft(params[1], {
            force: body.force === true,
            confirmDuplicateRisk: body.confirmDuplicateRisk === true
          })
        : params[2] === 'resolve'
          ? await dailyMoments.resolveRecord(params[1], { result: body.result })
          : await dailyMoments.reconcile(params[1]);
      return json(res, 200, result);
    } catch (error) {
      return json(res, error.httpStatus || (error.code === 'TIME_CONTROL_INACTIVE' ? 409 : 500), {
        error: String(error?.message ?? error), code: error.code || ''
      });
    }
  });
  router.add('GET', /^\/api\/sessions\/([\w-]+)$/, async (req, res, params) => {
    const s = sessions.get(params[1]);
    if (!s) return json(res, 404, { error: '会话不存在' });
    return json(res, 200, buildSessionView(s, store));
  });

  registerOutboxRoutes(router, { json, readBody, store, effects, auditWrite, emit });
  registerPilotQueueRoutes(router, {
    json, readBody, incidentPilotStatus,
    getIncidentPilot, getSlangPilot
  });
  router.add('POST', /^\/api\/identity-pilot\/incoming-friend-requests\/(fr_[a-f0-9]{12})\/decision$/i, async (req, res, params) => {
    if (
      !getIdentityPilot()?.active
      || getConfig().identityPilot?.incomingFriendRequest?.enabled !== true
    ) {
      return json(res, 409, { error: '入站好友请求审批功能未启用' });
    }
    const body = await readBody(req);
    if (!['approve', 'reject'].includes(body.decision)) {
      return json(res, 400, { error: 'decision 必须是 approve 或 reject' });
    }
    try {
      const result = await getIdentityPilot().decideIncomingFriendRequest(
        params[1],
        body.decision,
        {
          decidedBy: 'console',
          remark: String(body.remark || '')
        }
      );
      emit('identity-pilot-update', getIdentityPilot().status());
      return json(res, 200, result);
    } catch (error) {
      return json(res, error?.httpStatus || 409, {
        error: String(error?.message ?? error)
      });
    }
  });
}

export {
  registerPilotActions
};
