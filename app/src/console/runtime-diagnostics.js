import { readVideoDiagnostics } from './video-diagnostics.js';
import { settlementStats } from '../core/sessions-retry.js';
import { createCommunicationReader } from './communication-diagnostics.js';
import { mediaWorkspaceStats } from '../core/media-workspace.js';
import { RECONNECT_REASONS } from './reconnect.js';
// A separate authenticated projection. Never spread configuration, HTTP errors or protocol events.
import { activeProvider, effectiveThinkingRaw, isAcpApi, normalizeThinkingIntent } from '../core/provider-presets.js';
import { dailyWriterView } from '../core/daily-writer.js';
import { mediaDiagnostics } from '../core/media-budget.js';
import { readDatabaseHealth } from '../core/database-health.js';
import { projectionStats } from '../living-memory/projection-stats.js';

function modelSummary(channel, name, intent) {
  const family = /^gemini-(?:4-)?(neon|helium|hydrogen)$/i.exec(String(name || '').trim())?.[1];
  return {
    channel,
    model: family ? family.toLowerCase() : name ? 'other' : 'unknown',
    thinking: ['low', 'medium', 'high'].includes(intent) ? intent : intent ? 'other' : 'unknown'
  };
}

export function modelSources(cfg) {
  const empty = () => modelSummary('unknown');
  try {
    const api = cfg.api || {};
    const acp = isAcpApi(api);
    const channel = acp ? 'acp' : 'api';
    const raw = effectiveThinkingRaw(api, activeProvider(cfg).host);
    const model = String((acp && api.acp?.model) || api.model || '').trim();
    const suffix = acp && model.match(/-(low|medium|high|xhigh|max)$/i);
    const intent = suffix ? suffix[1].toLowerCase() : normalizeThinkingIntent(raw, 'chat');
    const view = dailyWriterView(cfg);
    const mode = ['auto', 'follow', 'fixed'].includes(view.mode) && !view.error ? view.mode : 'invalid';
    return {
      chat: modelSummary(channel, suffix ? model.slice(0, -suffix[0].length) : model, intent),
      daily: {
        ...(mode === 'invalid' ? empty() : modelSummary(channel, view.model, view.thinking)),
        mode, enabled: cfg.dailyMoments?.enabled === true
      }
    };
  } catch {
    return { chat: empty(), daily: { ...empty(), mode: 'invalid', enabled: false } };
  }
}

function reconnectStats(connected, counters) {
  const data = { connected: connected === true, running: counters?.running === true, pending: counters?.pending === true };
  for (const name of ['started', 'completed', 'cancelled', 'merged', 'partialFailed', 'failed', 'duplicates', 'stale',
    'succeededChats', 'failedChats']) {
    const value = counters?.[name];
    data[name] = Number.isSafeInteger(value) && value >= 0 ? value : 0;
  }
  data.lastResult = ['ok', 'partial_failed', 'failed'].includes(counters?.lastResult) ? counters.lastResult : null;
  data.reasons = {};
  for (const key of RECONNECT_REASONS) {
    const value = counters?.reasons?.[key];
    data.reasons[key] = Number.isSafeInteger(value) && value >= 0 ? value : 0;
  }
  return data;
}

export function registerRuntimeDiagnostics(router, { json, getConfig, dataDir, onebot, getReconnectStats, communicationSources, videoSources }) {
  const readCommunications = createCommunicationReader(dataDir, communicationSources);
  router.add('GET', '/api/runtime-diagnostics', async (_req, res) => {
    res.setHeader('cache-control', 'no-store');
    const communications = await readCommunications();
    if (res.destroyed || res.writableEnded) return;
    json(res, 200, {
      communications,
      sessionRecovery: settlementStats(),
      video: readVideoDiagnostics(dataDir, videoSources),
      uptimeMs: Math.floor(process.uptime() * 1000),
      databases: readDatabaseHealth(dataDir),
      media: mediaDiagnostics(),
      workspace: mediaWorkspaceStats(),
      reconnect: reconnectStats(onebot.connected, getReconnectStats()),
      memory: projectionStats(),
      models: modelSources(getConfig())
    });
  });
}
