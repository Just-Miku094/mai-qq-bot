// 模型图片输入能力探测（vision scan）。
// 做法：对目录里的每个模型发一条带 1×1 测试图的最小 chat 请求，看网关接不接受 image_url 内容。
// 判定标准（业界通行做法）：OpenAI 兼容网关对纯文本模型通常会直接 4xx 拒绝图片内容，
// 接受（HTTP 200 且有 choices）即视为支持看图。与图片无关的失败（密钥、模型名、网络）记为
// unknown，不武断下结论。
// 结果持久化在 config.modelVision["providerId|||model"]，运行时用它门控看图工具。
import { isDeepStrictEqual as equal } from 'node:util';
import { ownsVisionTarget } from '../core/vision-target.js';
import { getConfig, getConfigGeneration, updateConfig } from '../core/config.js';
import { builtinVisionResults } from './model-vision-docs.js';
import { withTimeWindow, assertTimeAllowed } from '../core/time-gate.js';
import { readJsonBounded } from '../core/http-body.js';

// 1×1 像素 PNG（70 字节），足够让视觉模型"看到点什么"，也不会浪费 token。
const TINY_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

function joinUrl(base, path) {
  return `${String(base).replace(/\/+$/, '')}${path}`;
}

function authHeaders(apiKey, baseUrl = '', model = '') {
  const h = apiKey ? { authorization: `Bearer ${apiKey}` } : {};
  // 与 llm.js / providers.js 一致：OpenCode Go 需要 x-opencode-session 路由头。
  // 中转站转发时域名不是 opencode.ai，只能靠模型 id 的 opencode-go/ 前缀识别 —
  // 少了这个分支，探测会被网关按"缺头"拒成 400，进而误判成"不支持图片"并写盘。
  if (/opencode\.ai/i.test(String(baseUrl)) || /^opencode-go\//i.test(String(model))) {
    h['x-opencode-session'] = `qqagent-vision-${process.pid}`;
  }
  return h;
}

/** 读取已保存的探测结果（含未检测的模型不存在条目）。 */
export function visionResults() {
  return getConfig().modelVision || {};
}

/** 查询某个模型（providerId|||modelId）的探测结论：'vision' | 'no-vision' | 'unknown' | undefined。 */
export function modelVisionVerdict(providerId, modelId) {
  const key = `${providerId || ''}|||${modelId || ''}`;
  return getConfig().modelVision?.[key]?.verdict;
}

/** 查询某个模型的图片输入结论：优先已持久化结论，其次内置官方资料表。 */
export function modelImageVerdict(providerId, modelId) {
  const saved = modelVisionVerdict(providerId, modelId);
  if (saved === 'vision' || saved === 'no-vision') return saved;
  const doc = builtinVisionResults([{ id: providerId, models: [modelId] }]);
  return doc[`${providerId || ''}|||${modelId || ''}`]?.verdict ?? saved;
}

/**
 * 运行时"能不能看图"的**唯一口径**：开关打开 **且** 模型不是明确不支持图片。
 * 工具摘除（orchestrator）与提示词口径（prompt/stickers）都必须用它 —— 只读 api.vision 会漏掉
 * "模型自身不支持图片"那一半：工具已经摘了，提示词还在教模型调它（2026-09-26 审查 P1）。
 */
export function visionEnabled(cfg = getConfig()) {
  if (cfg?.api?.vision === false) return false;
  return modelImageVerdict(cfg?.api?.provider, cfg?.api?.model) !== 'no-vision';
}

/**
 * 表情库的"看图"能力：模型能看图 **且** 表情包功能开着 **且**「消息类型」里没关表情查看。
 * 工具摘除（orchestrator）与提示词（表情清单 / 策略段）必须用同一个判定 ——
 * 只判 visionEnabled 时，关掉 stickers 后工具没了、提示词还在教"先 get_sticker_image 看一眼"。
 */
export function stickerVisionEnabled(cfg = getConfig()) {
  return visionEnabled(cfg)
    && cfg?.sticker?.enabled !== false
    && cfg?.messageTypes?.stickers !== false;
}

/**
 * 探测单个模型。返回 { verdict, note, httpStatus, latencyMs }。
 * verdict: 'vision' 接受图片内容；'no-vision' 明确拒绝图片内容；'unknown' 无法判定。
 */
export function detectModelVision(options, timeoutMs = 25000) {
  return withTimeWindow((signal) => detectModelVisionRequest(options, timeoutMs, signal), options.signal);
}

async function detectModelVisionRequest({ baseUrl, apiKey, model }, timeoutMs, signal) {
  const started = Date.now();
  const base = { verdict: 'unknown', note: '', httpStatus: null, latencyMs: null };
  if (!baseUrl || !model) return { ...base, note: '缺端点地址或模型名' };

  let res;
  try {
    res = await fetch(joinUrl(baseUrl, '/chat/completions'), {
      method: 'POST', redirect: 'error',
      headers: { 'content-type': 'application/json', ...authHeaders(apiKey, baseUrl, model) },
      body: JSON.stringify({
        model,
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: '这张图片里是什么？用一句不超过十个字的话回答。' },
            { type: 'image_url', image_url: { url: `data:image/png;base64,${TINY_PNG}` } }
          ]
        }],
        max_tokens: 24,
        stream: false
      }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    });
  } catch (error) {
    return { ...base, note: error?.name === 'TimeoutError' ? '探测请求超时' : '网络请求失败' };
  }
  const latencyMs = Date.now() - started;
  // 有界读（256KB 足够）：探测响应本应很小，超限/非 JSON 一律按"无细节"处理，
  // 由下面的判定逻辑落到 unknown（2026-10-09 审查）。
  let body = {};
  try { body = await readJsonBounded(res, 256 * 1024); } catch { body = {}; }
  const errText = String(body?.error?.message ?? body?.message ?? body?.detail?.error?.message ?? '');

  if (res.ok && Array.isArray(body?.choices) && body.choices.length > 0) {
    return { verdict: 'vision', note: '接受图片内容', httpStatus: res.status, latencyMs };
  }

  const looksImageRelated = /image|图片|multimodal|multi-modal|visual|vision|modality|图像|看图|多模态/i.test(errText);
  const looksAuthOrModel = /unauthorized|api key|forbidden|quota|billing|余额|权限|密钥|not found|does not exist|不存在|无可用渠道|no available channel/i.test(errText);

  if (looksAuthOrModel && !looksImageRelated) {
    return { verdict: 'unknown', note: `无法判定：HTTP ${res.status}`, httpStatus: res.status, latencyMs };
  }
  if ([400, 404, 422, 415].includes(res.status)) {
    // 只有错误信息本身指向图片/多模态，才算"这个模型明确不接受图片"。
    // 其它 4xx（网关负载饱和、额度不足、路由头缺失、非 JSON 错误页）一律 unknown：
    // 写成 no-vision 会持久化进 config.modelVision，把内置资料表的结论无条件压掉，
    // 而重扫还是同样的 400 —— 表现为"看图能力被永久摘掉"。
    if (looksImageRelated) {
      return { verdict: 'no-vision', note: `HTTP ${res.status}`, httpStatus: res.status, latencyMs };
    }
    return {
      verdict: 'unknown',
      note: `HTTP ${res.status}，但错误信息与图片无关，未判定`,
      httpStatus: res.status,
      latencyMs
    };
  }
  return { verdict: 'unknown', note: `HTTP ${res.status}`, httpStatus: res.status, latencyMs };
}

// Direct callers retain the original filters: omitted means all, [] means
// none. Console requests always supply a validated, explicit list of tasks.
function catalogTasks(providers, onlyProviderIds, onlyModels) {
  const tasks = [];
  for (const p of providers || []) {
    if (onlyProviderIds && !onlyProviderIds.includes(p.id)) continue;
    if (!p.baseURL || !p.apiKey) continue;
    for (const model of p.models || []) {
      if (onlyModels && !onlyModels.includes(model)) continue;
      tasks.push({ providerId: p.id, model, baseURL: p.baseURL, apiKey: p.apiKey });
    }
  }
  return tasks;
}

const keyOf = task => `${task.providerId}|||${task.model}`;

// Only installed entries from this run count. In particular, neither the
// builtin table nor a previous scan is evidence of a successful write.
export async function scanModelsVision({
  providers, onlyProviderIds = null, onlyModels = null,
  tasks = catalogTasks(providers, onlyProviderIds, onlyModels),
  emit, limit = 3, timeoutMs = 25000, signal,
  current = () => true, serialize = fn => fn, installed = () => {}
} = {}) {
  assertTimeAllowed('');
  const total = tasks.length;
  let generation = getConfigGeneration();
  let done = 0;
  let index = 0;
  let stopped = false;
  const pending = new Map();
  const results = {};
  const notify = payload => {
    try { emit?.('vision-scan', payload); } catch { /* progress is advisory */ }
  };

  function valid() {
    if (!stopped) {
      try {
        assertTimeAllowed('');
        stopped = signal?.aborted || generation !== getConfigGeneration() || !current();
      } catch { stopped = true; }
    }
    return !stopped;
  }

  // Only this synchronous step enters the shared configuration queue.
  // Take the batch at the head so a timer and a fifth result cannot race.
  const commit = serialize(() => {
    if (!pending.size || !valid()) return;
    const cfg = getConfig();
    const batch = {};
    for (const [key, { task, result }] of pending) {
      if (!ownsVisionTarget(cfg, task)) {
        stopped = true;
        notify({ error: '结果落盘失败，模型归属已变化' });
        return;
      }
      batch[key] = result;
    }
    const next = updateConfig({
      modelVision: { __replace__: { ...cfg.modelVision, ...batch } }
    }, { protectedWrite: true });
    // A synchronous installation callback can itself replace the config.
    if (getConfigGeneration() !== generation + 1
      || [...pending].some(([key, { task, result }]) =>
        !ownsVisionTarget(next, task) || !equal(next.modelVision?.[key], result))) {
      stopped = true;
      return;
    }
    generation += 1;
    pending.clear();
    Object.assign(results, batch);
    installed(next, batch);
  });

  let flushing;
  function flush() {
    if (!pending.size || stopped) return;
    if (!flushing) {
      flushing = Promise.resolve().then(commit).catch(error => {
        if (error?.httpStatus === 409 || error?.httpStatus === 503) stopped = true;
        // Keep entries for another local flush only. Never repeat a probe.
        notify({ error: '结果落盘失败' });
      }).finally(() => { flushing = null; });
    }
    return flushing;
  }

  async function worker() {
    while (index < total && valid()) {
      const task = tasks[index++];
      if (!ownsVisionTarget(getConfig(), task)) {
        stopped = true;
        return;
      }
      let probe;
      try {
        probe = await detectModelVision({
          baseUrl: task.baseURL, apiKey: task.apiKey, model: task.model, signal
        }, timeoutMs);
      } catch {
        if (valid()) notify({ verdict: 'unknown', done: ++done, total, error: '探测失败' });
        continue;
      }
      if (!valid()) return;
      const { providerId, model } = task;
      const result = { providerId, model, ...probe, source: 'probe', checkedAt: Date.now() };
      pending.set(keyOf(task), { task, result });
      notify({ verdict: probe.verdict, done: ++done, total });
      if (pending.size >= 5) await flush();
    }
  }

  const timer = setInterval(flush, 2000);
  try {
    await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, total)) }, worker));
  } finally {
    clearInterval(timer);
    await flushing;
  }
  await flush();
  return {
    total, results,
    complete: valid() && total > 0 && Object.keys(results).length === total
      && Object.values(results).every(row => row.verdict !== 'unknown')
  };
}
