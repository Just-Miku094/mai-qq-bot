import { snapshotDiary } from './media-snapshot.js';

// 控制台「社交星图 · 空间拓补」REST 路由模块（独立拆出，避免膨胀 src/console/app.js）。
export function registerSocialTopologyRoutes(router, deps = {}) {
  const { json, readBody, socialTopology, memory, onebot, auditWrite, emit } = deps;
  if (!router || !json || !readBody || !socialTopology) {
    throw new Error('registerSocialTopologyRoutes 缺少必要依赖');
  }

  router.add('GET', '/api/social-topology/status', async (_req, res) => {
    try {
      const data = await socialTopology.snapshot({ memory });
      return json(res, 200, data);
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message || error) });
    }
  });

  router.add('POST', '/api/social-topology/diary', async (req, res) => {
    const body = await readBody(req).catch(() => ({}));
    const id = String(body?.id || '');
    res.setHeader?.('Cache-Control', 'no-store');
    const items = snapshotDiary(socialTopology.dataDir, id);
    return json(res, 200, { ok: true, items });
  });

  router.add('POST', '/api/social-topology/config', async (req, res) => {
    try {
      const body = await readBody(req).catch(() => ({}));
      const settings = socialTopology.updateSettings(body);
      auditWrite?.('social-topology-config', 'settings', { req, after: settings });
      emit?.('social-topology-update', { phase: 'config', settings });
      return json(res, 200, { ok: true, settings });
    } catch (error) {
      return json(res, 400, { ok: false, error: String(error?.message || error) });
    }
  });

  router.add('POST', '/api/social-topology/refresh', async (_req, res) => {
    try {
      if (onebot) {
        try {
          const likeData = await onebot.call('get_profile_like', {}, 10000);
          const infos = likeData?.favoriteInfo?.userInfos || [];
          const selfId = String(onebot.selfId || '');
          const cutoff = Math.floor((Date.now() - 24 * 3600 * 1000) / 1000);
          const fresh = infos.filter((u) => u?.uin && String(u.uin) !== selfId && Number(u.latestTime || 0) >= cutoff);
          if (fresh.length) socialTopology.recordProfileLikesBatch(fresh);
        } catch {
          /* 只读探测失败不阻断刷新 */
        }
      }
      const data = await socialTopology.snapshot({ memory, forceCabin: true });
      emit?.('social-topology-update', { phase: 'refresh' });
      return json(res, 200, data);
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message || error) });
    }
  });
}
