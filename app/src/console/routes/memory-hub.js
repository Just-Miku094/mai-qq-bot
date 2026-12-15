import { HubError } from '../../memory/memory-hub.js';

// 检索词只放在请求体。路由使用控制台的统一鉴权，错误和审计都不携带正文。
export function registerHubRoutes(router, { json, readBody, hub, auditWrite }) {
  for (const action of ['health', 'search', 'timeline', 'choose']) {
    router.add('POST', '/api/memory-hub/' + action, async (req, res) => {
      let body;
      try { body = await readBody(req); }
      catch { return json(res, 400, { ok: false, error: '请求内容无效' }); }
      const chatKey = body?.chatKey;
      try {
        let result;
        if (action === 'health') result = hub.health(chatKey);
        if (action === 'search') {
          if (typeof body?.query !== 'string' || body.query.length > 120) throw new HubError('关键词最多 120 字');
          const forModel = body.scope === 'model';
          result = hub.search(chatKey, body.query, { limit: body.limit, userId: body.userId, forModel });
        }
        if (action === 'timeline') {
          result = hub.timeline(chatKey, {
            query: body.query, userId: body.userId, limit: body.limit, offset: body.offset,
            forModel: body.scope !== 'all', changesOnly: body.changesOnly === true
          });
        }
        if (action === 'choose') {
          result = hub.choose(chatKey, body);
          auditWrite('memory-hub.' + (result.selected ? 'choose' : 'undo'), 'memory-hub:' + result.id, { req });
        }
        return json(res, 200, { ok: true, ...result });
      } catch (error) {
        if (error instanceof HubError) return json(res, error.status, { ok: false, error: error.message });
        return json(res, 503, { ok: false, error: '无法安全读取记忆或保存选择，请检查历史隔离与记忆文件后重新体检' });
      }
    });
  }
}
