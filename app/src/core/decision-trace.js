import { AsyncLocalStorage } from 'node:async_hooks';
import { currentTraceId } from './logger.js';

// 每次 wake 独立。只在现有有界决策日志中附加白名单数字、类别和耗时。
const traces = new AsyncLocalStorage();
const phases = new Set(['debounce', 'decision', 'model', 'tool', 'voice', 'text', 'image']);
const metrics = new Set(['base', 'focus', 'multiplier', 'fatigue', 'flow', 'signal', 'quota', 'hook', 'drought', 'quiet', 'probability']);
const round = (n) => Math.round(n * 100) / 100;

export function withDecisionTrace(queuedAt, fn) {
  const started = performance.now();
  const wait = queuedAt == null ? 0 : Math.max(0, Date.now() - queuedAt);
  const t = {
    id: currentTraceId(), start: started - wait, started, spans: [], weights: {},
    pool: [0, 0], session: [0, 0], dropped: 0
  };
  if (wait) t.spans.push({ phase: 'debounce', offset: 0, ms: wait });
  return traces.run(t, fn);
}

function addSpan(t, phase, start, failed = false) {
  if (t.spans.length >= 48) { t.dropped++; return; }
  t.spans.push({ phase, offset: round(start - t.start), ms: round(performance.now() - start), failed });
}

export function traceWeight(values) {
  const t = traces.getStore();
  if (!t || t.decided) return;
  for (const [k, v] of Object.entries(values)) {
    if (metrics.has(k) && Number.isFinite(v)) t.weights[k] = round(v);
  }
}

export function traceDecision() {
  const t = traces.getStore();
  if (t && !t.decided) {
    t.decided = true;
    addSpan(t, 'decision', t.started);
  }
}

export function traceCache(kind, hit) {
  const t = traces.getStore();
  if (!t || !['pool', 'session'].includes(kind)) return;
  if (hit) t[kind][0]++;
  t[kind][1]++;
}

export async function timedPhase(phase, fn) {
  const t = traces.getStore();
  if (!t || !phases.has(phase)) return fn();
  const start = performance.now();
  let failed = true;
  try {
    const result = await fn();
    failed = result?.isError === true;
    return result;
  } finally {
    addSpan(t, phase, start, failed);
  }
}

export function decisionTrace() {
  const t = traces.getStore();
  if (!t) return {};
  traceDecision();
  return { waterfall: {
    id: t.id, total: round(performance.now() - t.start),
    weights: { ...t.weights }, pool: [...t.pool], session: [...t.session],
    spans: t.spans.slice().sort((a, b) => a.offset - b.offset), dropped: t.dropped
  } };
}
