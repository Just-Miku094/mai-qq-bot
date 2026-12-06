// 异常日志（incidents）与黑话语料库试点（slang-pilot）控制台路由（从 console/app.js 机械切出，逻辑不变）。
// incidentPilot / slangPilot 在 app.js 里会被重建，所以这里只收 getter，每次请求现取。
export function registerPilotQueueRoutes(router, deps = {}) {
  const { json, readBody, incidentPilotStatus, getIncidentPilot, getSlangPilot } = deps;
  if (!router || !json || !readBody || !incidentPilotStatus || !getIncidentPilot || !getSlangPilot) {
    throw new Error('registerPilotQueueRoutes 需要 router/json/readBody/incidentPilotStatus/getIncidentPilot/getSlangPilot');
  }
  const incidentPilot = () => getIncidentPilot();
  const slangPilot = () => getSlangPilot();

  router.add('GET', '/api/incidents', async (req, res, params, url) => {
    return json(res, 200, {
      status: incidentPilotStatus(),
      incidents: incidentPilot()?.list({
        state: url.searchParams.get('state') || '',
        severity: url.searchParams.get('severity') || '',
        chatKey: url.searchParams.get('chatKey') || '',
        query: url.searchParams.get('query') || '',
        limit: url.searchParams.get('limit') || 100
      }) || []
    });
  });
  router.add('GET', '/api/slang-pilot/discoveries', async (req, res, params, url) => {
    if (!slangPilot()?.active) {
      return json(res, 409, { error: '黑话语料库试点未启用' });
    }
    return json(res, 200, {
      status: slangPilot().status(),
      discoveries: slangPilot().list({
        state: url.searchParams.get('state') || '',
        query: url.searchParams.get('query') || '',
        limit: Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 100))
      })
    });
  });
  router.add('GET', /^\/api\/incidents\/(inc_[a-f0-9]{16})$/i, async (req, res, params) => {
    const incident = incidentPilot()?.get(params[1]);
    return incident
      ? json(res, 200, { incident })
      : json(res, 404, { error: '异常日志不存在' });
  });
  router.add('DELETE', /^\/api\/incidents\/(inc_[a-f0-9]{16})$/i, async (req, res, params) => {
    const body = await readBody(req);
    if (body.confirm !== true) {
      return json(res, 409, { error: '删除异常日志需要显式确认' });
    }
    try {
      return incidentPilot()?.delete(params[1])
        ? json(res, 200, { ok: true })
        : json(res, 404, { error: '异常日志不存在' });
    } catch (error) {
      return json(res, error?.httpStatus || 409, { error: String(error?.message ?? error) });
    }
  });
  router.add('POST', /^\/api\/incidents\/(inc_[a-f0-9]{16})\/(acknowledge|resolve)$/i, async (req, res, params) => {
    const body = await readBody(req);
    try {
      const incident = params[2] === 'acknowledge'
        ? incidentPilot()?.acknowledge(params[1])
        : incidentPilot()?.resolve(params[1], body.resolution);
      return incident
        ? json(res, 200, { ok: true, incident })
        : json(res, 404, { error: '异常日志不存在' });
    } catch (error) {
      return json(res, error?.httpStatus || 409, { error: String(error?.message ?? error) });
    }
  });
  router.add('GET', /^\/api\/slang-pilot\/discoveries\/(sr_[a-f0-9]{12})$/i, async (req, res, params) => {
    if (!slangPilot()?.active) {
      return json(res, 409, { error: '黑话语料库试点未启用' });
    }
    const discovery = slangPilot().detail(params[1]);
    return discovery
      ? json(res, 200, { discovery })
      : json(res, 404, { error: '黑话发现不存在' });
  });
  router.add('POST', /^\/api\/slang-pilot\/discoveries\/(sr_[a-f0-9]{12})\/research-decision$/i, async (req, res, params) => {
    if (!slangPilot()?.active) {
      return json(res, 409, { error: '黑话语料库试点未启用' });
    }
    const body = await readBody(req);
    if (!['approve', 'reject'].includes(body.decision)) {
      return json(res, 400, { error: 'decision 必须是 approve 或 reject' });
    }
    try {
      return json(res, 200, slangPilot()?.decideResearch(
        params[1],
        body.decision,
        { decidedBy: 'console', expectedVersion: body.expectedVersion }
      ));
    } catch (error) {
      return json(res, 409, { error: String(error?.message ?? error) });
    }
  });
  router.add('POST', /^\/api\/slang-pilot\/discoveries\/(sr_[a-f0-9]{12})\/admission-decision$/i, async (req, res, params) => {
    if (!slangPilot()?.active) {
      return json(res, 409, { error: '黑话语料库试点未启用' });
    }
    const body = await readBody(req);
    if (!['approve', 'reject'].includes(body.decision)) {
      return json(res, 400, { error: 'decision 必须是 approve 或 reject' });
    }
    try {
      return json(res, 200, slangPilot()?.decideAdmission(
        params[1],
        body.decision,
        {
          decidedBy: 'console',
          expectedVersion: body.expectedVersion,
          edits: body.edits || {}
        }
      ));
    } catch (error) {
      return json(res, 409, { error: String(error?.message ?? error) });
    }
  });
  router.add('POST', /^\/api\/slang-pilot\/discoveries\/(sr_[a-f0-9]{12})\/retry$/i, async (req, res, params) => {
    if (!slangPilot()?.active) {
      return json(res, 409, { error: '黑话语料库试点未启用' });
    }
    try {
      return json(res, 200, slangPilot()?.retryResearch(
        params[1],
        { decidedBy: 'console' }
      ));
    } catch (error) {
      return json(res, 409, { error: String(error?.message ?? error) });
    }
  });
}
