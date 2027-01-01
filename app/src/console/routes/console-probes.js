import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import { getConfig, readConfigSnapshot } from '../../core/config.js';
import { personaStateSnapshot } from '../../core/persona-state.js';
import { currentProviders } from '../../core/providers.js';
import { browserRequest } from '../../core/provider-credentials.js';
import { visionTarget } from '../../core/vision-target.js';
import { chatCompletion } from '../../llm/llm.js';
import { builtinVisionResults } from '../../llm/model-vision-docs.js';
import { scanModelsVision, visionResults } from '../../llm/vision-scan.js';
import { resolvePersona } from '../../personas.js';
import { deviceGuard, stale } from '../config/device-guard.js';

function explicitScope(cfg, body) {
  const distinct = list => Array.isArray(list) && list.length && new Set(list).size === list.length;
  if (!distinct(body?.providerIds) || !distinct(body?.models)
    || Object.keys(body).some(k => k !== 'providerIds' && k !== 'models')) return null;
  const tasks = [];
  for (const id of body.providerIds) {
    for (const model of body.models) {
      const target = visionTarget(cfg, id, model);
      if (!target) return null;
      tasks.push(target);
    }
  }
  return tasks;
}

// Retain only the latest task. The original revision identifies the caller's
// snapshot while the internal revision moves only with this task's own writes.
// Neither revision, the HTTP request nor its socket is part of the response.
const jobs = new WeakMap();
function currentJob(router, guard, job) {
  if (jobs.get(router) !== job || job.stale || job.signal?.aborted || guard.stopping()) return false;
  try {
    // Also binds the exact endpoints, model lists and unmasked credentials.
    if (guard.revisions.matches(job.revision, readConfigSnapshot())) return true;
  } catch { /* conflict or unavailable */ }
  job.stale = true;
  return false;
}

export function visionResultHandler(router, { json, visionScan }) {
  const guard = deviceGuard(router, { json });
  return async (req, res, _params, url) => {
    const ids = url.searchParams.getAll('taskId');
    if (!ids.length) {
      const blocked = guard.check(req, res, false);
      if (blocked) return blocked.response;
      const results = { ...builtinVisionResults(currentProviders()), ...visionResults() };
      return json(res, 200, { results, scanning: visionScan.running });
    }
    const job = jobs.get(router);
    if (guard.stopping() || job?.signal?.aborted) return guard.unavailable(res);
    if (!job || ids.length !== 1 || ids[0] !== job.taskId
      || req.headers?.['x-config-revision'] !== job.start || !currentJob(router, guard, job)) {
      return stale(json, res);
    }
    guard.header(res, getConfig());
    const { taskId, total, status, results } = job;
    return json(res, 200, { ok: true, taskId, total, status, scanning: status === 'running', results: { ...results } });
  };
}

export function registerVisionProbe(router, deps) {
  const { json, readBody, visionScan, emit, stopSignal } = deps;
  const guard = deviceGuard(router, deps);
  const phase = payload => {
    try { emit?.('vision-scan', payload); } catch { /* progress is advisory */ }
  };
  router.add('POST', '/api/vision/scan', async (req, res) => {
    const body = await readBody(req);
    const blocked = guard.check(req, res);
    if (blocked) return blocked.response;
    if (stopSignal?.aborted) return guard.unavailable(res);
    if ((browserRequest(req.headers) || req.headers?.['sec-fetch-site'])
      && req.headers?.['x-config-device-client'] !== 'mounted-v1') return stale(json, res);
    if (visionScan.running) return json(res, 409, { ok: false, error: '已有一次扫描正在进行' });
    const tasks = explicitScope(getConfig(), body);
    if (!tasks) return json(res, 400, { ok: false, error: '请确认提供商、模型和密钥后再扫描。' });

    // The HTTP response may close immediately. Only service shutdown and
    // invalidated ownership can cancel the accepted background job.
    const start = req.headers['x-config-revision'];
    const job = { taskId: randomUUID(), total: tasks.length, start, revision: start,
      status: 'running', results: {}, signal: stopSignal };
    jobs.set(router, job);
    visionScan.running = true;
    phase({ phase: 'start' });
    scanModelsVision({
      tasks, emit, signal: stopSignal, serialize: guard.serialize,
      current: () => currentJob(router, guard, job),
      installed(next, batch) {
        const snapshot = readConfigSnapshot();
        if (!equal(next, snapshot.config)) {
          job.stale = true;
          return;
        }
        job.revision = guard.revisions.issue(snapshot);
        Object.assign(job.results, batch);
      }
    })
      .then(({ complete }) => { job.status = complete ? 'done' : 'failed'; })
      .catch(() => { job.status = 'failed'; })
      .finally(() => {
        if (jobs.get(router) !== job) return;
        visionScan.running = false;
        phase(job.status === 'done' ? { phase: 'done', total: job.total } : { phase: 'error', error: '扫描未完成' });
      });
    return json(res, 202, { ok: true, started: true, taskId: job.taskId, total: job.total });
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
