import { chatAllowed } from '../../core/access.js';
import { DATA_DIR, getConfig, getConfigConflict, updateConfig } from '../../core/config.js';
import { registerMaibotRoutes } from '../../maibot/console-routes.js';
import { registerHubRoutes } from '../routes/memory-hub.js';
import { resolvePersona } from '../../personas.js';
import { createConsoleHttp } from '../http-server.js';
import { createPluginIndexLoader } from '../plugin-index-loader.js';
import { registerAssetRoutes } from '../routes/assets.js';
import { registerAutoUpdateRoutes } from '../routes/auto-update.js';
import { registerBackupRoutes } from '../routes/backup.js';
import { registerChatRoutes } from '../routes/chats.js';
import { registerConfigRoutes } from '../routes/config.js';
import { registerKnowledgeRoutes } from '../routes/knowledge.js';
import { registerLifeFeedRoutes } from '../routes/life-feed.js';
import { registerLivingMemoryRoutes } from '../routes/living-memory.js';
import { registerManagerRoutes } from '../routes/managers.js';
import { registerMcpRoutes } from '../routes/mcp.js';
import { registerMediaSettingsRoutes } from '../routes/media-settings.js';
import { registerMemeRoutes } from '../routes/memes.js';
import { registerMemoryRoutes } from '../routes/memory.js';
import { registerOnebotRoutes } from '../routes/onebot.js';
import { registerPersonaRoutes } from '../routes/persona.js';
import { registerPilotActions } from '../routes/pilot-actions.js';
import { registerPluginRoutes } from '../routes/plugins.js';
import { registerPriceRoutes } from '../routes/prices.js';
import { registerProviderRoutes } from '../routes/providers.js';
import { registerSearchRoutes } from '../routes/search.js';
import { registerSkillRoutes } from '../routes/skills.js';
import { registerRuntimeDiagnostics } from '../runtime-diagnostics.js';
import { registerStatusRoutes } from '../routes/status.js';
import { modelPricesPayload, registerSystemRoutes } from '../routes/system.js';
import { PKG, UI_DIR } from '../static-assets.js';
import { buildUsageBreakdown, buildUsageStats } from '../usage-report.js';
import { registerVisionProbe, registerChatProbes } from '../routes/console-probes.js';

// HTTP owns authentication, storage routes, static files, and error handling.
// Mount domains synchronously in the order recorded in the route snapshot.
export function createConsoleRoutes({
  services, features, pilots, protocol, events, asr, intake, store, memory, sessions,
  effects, visionScan, log, moduleLog, pluginState
}) {
  const { onebot, stickers, sender, pluginRegistry, mcpManager, livingMemory,
    indexRevokedRules, indexRevokedCache, reminders } = services;
  const { dailyMoments, qzoneInteractions, socialTopology, groupGame, groupDigest, adminBriefing,
    lifeFeed, orchestrator, styleDistiller, heartFlow } = features;
  const { autoUpdate, incidentPilotStatus, identityPilotStatus, slangPilotStatus, assetObserver,
    refreshIdentityAfterAssetMutation, syncIdentityPilot, syncIncidentPilot, syncSlangPilot } = pilots;
  const { snowlumaDir } = protocol;
  const { emit, sseClients } = events;
  const { asrInstall, managedAsrExists, asrInstallSnapshot, removeLocalAsrFiles, startAsrInstall } = asr;
  const { isStopping, getReconnectStats } = intake;
  const {
    server, httpTasks, router, metrics, stableJson, json, readBody, setConsoleCookie, writeConsoleAccess,
    safeConfigWithAsrStatus, keyEndpointAllowed, sanitizeProvider, tokenFpOf,
    auditWrite, getBoundServerHost, setBoundServerHost
  } = createConsoleHttp({
    isStopping, getIncidentPilot: () => pilots.incidentPilot, log, managedAsrExists, sessions
  });
  registerSystemRoutes({
    router, json, onebot, sessions, store, pluginRegistry, mcpManager, metrics, readBody,
    setConsoleCookie, auditWrite, writeConsoleAccess, log, tokenFpOf, sseClients,
    getAutoUpdate: () => autoUpdate, snowlumaDir, getSnowlumaUpdater: () => protocol.updater,
    visionScan, dailyMoments, qzoneInteractions, socialTopology, memory, emit, groupGame, groupDigest,
    adminBriefing, identityPilotStatus, slangPilotStatus, incidentPilotStatus
  });
  // 自动更新（status 一行式路由仍留在上面的状态聚合区）
  registerAutoUpdateRoutes(router, { json, readBody, auditWrite, getConfig, getAutoUpdate: () => autoUpdate, dataDir: DATA_DIR });

  registerChatRoutes(router, {
    json, readBody, emit, log, store, orchestrator, sender, onebot, updateConfig,
    groupDigest, adminBriefing,
    getIncidentPilot: () => pilots.incidentPilot, getSlangPilot: () => pilots.slangPilot
  });

  registerAssetRoutes(router, {
    json, readBody, emit, assetObserver, stickers,
    slangPilotStatus, identityPilotStatus, refreshIdentityAfterAssetMutation
  });
  const {
    pluginMirrorConfig, loadPluginIndex, warmPluginIndexForRevocation, startPluginIndexRefresh,
    stopPluginIndexRefresh, invalidateIndex
  } = createPluginIndexLoader({
    indexRevokedRules, indexRevokedCache, getPluginsStarted: () => pluginState.pluginsStarted, pluginRegistry, log,
    moduleLog
  });
  // 知识库 / 梗库 / MCP 路由（按域拆到 routes/；注册位置保持原顺序）
  registerKnowledgeRoutes(router, { json, readBody, getConfig });
  registerMemeRoutes(router, { json, readBody });
  registerMcpRoutes(router, { json, mcpManager });
  registerPluginRoutes(router, {
    json, readBody, getConfig, updateConfig, auditWrite, log, dataDir: DATA_DIR,
    hostVersion: PKG.version, pluginRegistry,
    loadIndex: (options) => loadPluginIndex(options),
    invalidateIndex,
    mirrorConfig: pluginMirrorConfig, pluginLog: moduleLog('plugins')
  });

  // 技能路由（skills/market 必须先于 :id 注册，顺序由模块内部保证）
  registerSkillRoutes(router, { json, readBody, getConfig, updateConfig, auditWrite, emit });

  registerHubRoutes(router, { json, readBody, hub: memory.hub, auditWrite });
  registerMemoryRoutes(router, { json, readBody, getConfig, memory, orchestrator, emit });

  // 长期语义记忆（scope 归一化与路由都在模块内）
  registerLivingMemoryRoutes(router, { json, readBody, getConfig, livingMemory, emit, auditWrite });

  registerProviderRoutes(router, {
    json, readBody, getConfig, auditWrite,
    keyEndpointAllowed, sanitizeProvider,
    asrInstallSnapshot, removeLocalAsrFiles, startAsrInstall,
    getAsrRunning: () => asrInstall.running, log
  });

  const previews = new AbortController();
  registerVisionProbe(router, { json, readBody, visionScan, emit, isStopping, stopSignal: previews.signal });
  registerMediaSettingsRoutes(router, { stopSignal: previews.signal, json, readBody, getConfig, keyEndpointAllowed });

  registerPriceRoutes(router, {
    json, readBody, getConfig, updateConfig, auditWrite, modelPricesPayload, stopSignal: previews.signal, isStopping
  });

  registerOnebotRoutes(router, { json, getConfig, onebot });

  registerPersonaRoutes(router, {
    json, readBody, getConfig, updateConfig, keyEndpointAllowed, store, memory, orchestrator, styleDistiller, log
  });

  registerMaibotRoutes(router, {
    json, readBody, getConfig, keyEndpointAllowed, store, chatAllowed, resolvePersona,
    styleDistiller, heartFlow
  });

  registerSearchRoutes(router, { json, readBody, getConfig, updateConfig });

  registerChatProbes(router, { json });
  registerRuntimeDiagnostics(router, { json, getConfig, dataDir: DATA_DIR, onebot, getReconnectStats });
  registerStatusRoutes(router, {
    json, getConfig, sessions, onebot, orchestrator, incidentPilotStatus,
    effects, uiDir: UI_DIR, version: PKG.version, getConfigConflict,
    buildUsageStats, buildUsageBreakdown,
    getPendingFriendCount: () => Number(pilots.identityPilot?.status()?.incomingFriendRequest?.counts?.pending) || 0
  });

  registerConfigRoutes(router, {
    json, readBody, getConfig, updateConfig, auditWrite, emit, log,
    store, orchestrator, sessions, mcpManager, pluginRegistry,
    dailyMoments, lifeFeed, qzoneInteractions, groupDigest, adminBriefing,
    safeConfigWithAsrStatus,
    syncIncidentPilot, syncIdentityPilot, syncSlangPilot,
    getConfigConflict, getBoundServerHost, isStopping,
    dataDir: DATA_DIR, configLog: moduleLog('config'), mcpLog: moduleLog('mcp'), stableJson
  });

  // 群游戏结束 / 群日报 / 管理员早报 / 提醒 管理
  registerManagerRoutes(router, { json, readBody, auditWrite, getConfig, groupGame, groupDigest, adminBriefing, reminders });

  // 生活层（见闻）
  registerLifeFeedRoutes(router, { json, readBody, lifeFeed, auditWrite, orchestrator });

  // 数据备份/恢复（队列与维护状态都在模块内）
  registerBackupRoutes(router, { json, readBody, auditWrite });
  registerPilotActions({
    router, store, json, getIdentityPilot: () => pilots.identityPilot, readBody, qzoneInteractions,
    dailyMoments, emit, sessions, orchestrator, getIncidentPilot: () => pilots.incidentPilot,
    getSlangPilot: () => pilots.slangPilot, auditWrite, effects, incidentPilotStatus
  });
  return {
    priceSignal: previews.signal,
    stopVoicePreviews: () => previews.abort(),
    server, router, auditWrite, httpTasks, setBoundServerHost,
    warmPluginIndexForRevocation, startPluginIndexRefresh, stopPluginIndexRefresh
  };
}
