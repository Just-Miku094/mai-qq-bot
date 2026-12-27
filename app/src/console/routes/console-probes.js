import { getConfig } from '../../core/config.js';
import { personaStateSnapshot } from '../../core/persona-state.js';
import { currentProviders } from '../../core/providers.js';
import { chatCompletion } from '../../llm/llm.js';
import { scanModelsVision } from '../../llm/vision-scan.js';
import { resolvePersona } from '../../personas.js';

export function registerVisionProbe(router, { json, readBody, visionScan, emit }) {
  router.add('POST', '/api/vision/scan', async (req, res) => {
    // 读体放在守卫**之前**：检查与置位之间有 await 时，两个并发请求会双双通过 409 守卫、
    // 把要花钱的模型探测跑两遍并交错覆盖结果（2026-10-03 全量审查）。顺序与 /api/memory-files/consolidate 一致。
    const body = await readBody(req);
    if (visionScan.running) return json(res, 409, { ok: false, error: '已有一次扫描正在进行' });
    const onlyProviderIds = Array.isArray(body?.providerIds) ? body.providerIds.map(String) : null, onlyModels = Array.isArray(body?.models) ? body.models.map(String) : null;
    visionScan.running = true;
    emit('vision-scan', { phase: 'start' });
    scanModelsVision({
      providers: currentProviders(),
      emit,
      onlyProviderIds, onlyModels,
      timeoutMs: 25000,
      limit: 3
    })
      .then(({ total }) => emit('vision-scan', { phase: 'done', total }))
      .catch((error) => emit('vision-scan', { phase: 'error', error: String(error?.message ?? error) }))
      .finally(() => { visionScan.running = false; });
    return json(res, 202, { ok: true, started: true });
  });
}

export function registerChatProbes(router, { json }) {
  router.add('POST', '/api/test/api', async (req, res) => {
    const startedAt = Date.now();
    try {
      const r = await chatCompletion({
        messages: [{ role: 'user', content: '请只回复两个字符：pong' }],
        tools: null,
        temperature: 0
      });
      const reply = typeof r.message.content === 'string' ? r.message.content.slice(0, 100) : '';
      return json(res, 200, { ok: true, model: r.model, reply, latencyMs: Date.now() - startedAt });
    } catch (error) {
      return json(res, 200, { ok: false, error: String(error?.message ?? error), latencyMs: Date.now() - startedAt });
    }
  });

  router.add('GET', '/api/humanize/state', async (req, res, params, url) => {
    const chatKey = String(url?.searchParams?.get('chatKey') || '').trim();
    const cfg = getConfig();
    const persona = resolvePersona(cfg, chatKey);
    return json(res, 200, {
      ...personaStateSnapshot(persona),
      persona: persona.botName || '',
      chatKey
    });
  });
}
