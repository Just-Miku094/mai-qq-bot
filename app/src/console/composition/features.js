import { createAdminServices } from '../../admin/bootstrap.js';
import { chatAllowed } from '../../core/access.js';
import { DATA_DIR, getConfig } from '../../core/config.js';
import { Orchestrator } from '../../core/orchestrator.js';
import { AdminBriefingManager } from '../../features/admin-briefing.js';
import { DailyMomentsManager } from '../../features/daily-moments.js';
import { GroupDigestManager } from '../../features/group-digest.js';
import { GroupGameManager } from '../../features/group-game.js';
import { LifeFeedManager } from '../../features/life-feed.js';
import { QzoneInteractionManager } from '../../features/qzone-interactions.js';
import { chatCompletionWithRetry } from '../../llm/llm.js';
import { bindProTurboRuntime } from '../../maibot/console-routes.js';
import { MaiBotHeartFlow } from '../../maibot/heartflow.js';
import { MaiBotLearnerManager } from '../../maibot/learners.js';
import { MemoryHub } from '../../memory/memory-hub.js';
import { setActiveQzoneManager } from '../../social/social-tools.js';
import { SocialTopologyEngine, setActiveSocialTopology } from '../../social/social-topology.js';

// Keep the callbacks lazy across admin, orchestration, game and pilot lifetimes.
export function createConsoleFeatures({
  services, store, sessions, effects, memory, emit, log, moduleLog, getIdentityPilot, getIncidentPilot
}) {
  const { livingMemory, onebot, stickers, sender, reminders, pluginRegistry, mcpManager } = services;
  const adminServices = createAdminServices({
    dataDir: DATA_DIR, store, sender, onebot, effects, pluginRegistry,
    getIdentityPilot, getMcp: () => mcpManager, getConfig, log,
    getOrchestrator: () => orchestrator, getGroupGame: () => groupGame
  });
  // 生活层：宿主侧的觅食与候选队列。禁用时不建状态文件、不起定时器。
  const lifeFeed = new LifeFeedManager({
    dataDir: DATA_DIR,
    store,
    config: () => getConfig(),
    log: moduleLog('life-feed')
  });
  const orchestrator = new Orchestrator({
    store,
    memory,
    livingMemory,
    stickers,
    sender,
    sessions,
    onebot,
    reminders,
    effects,
    getGames: () => groupGame,
    getPlugins: () => pluginRegistry,
    getMcp: () => mcpManager,
    getLifeFeed: () => lifeFeed,
    emit,
    getIdentityPilot,
    getIncidentPilot,
    getStyleDistiller: () => styleDistiller,
    getHeartFlow: () => heartFlow
  });
  const heartFlow = new MaiBotHeartFlow({
    dataDir: DATA_DIR,
    getConfig
  });
  bindProTurboRuntime(heartFlow);
  const styleDistiller = new MaiBotLearnerManager({
    dataDir: DATA_DIR,
    store,
    getConfig,
    chatAllowed,
    chatCompletion: chatCompletionWithRetry,
    log: moduleLog('maibot-learners')
  });
  const socialTopology = new SocialTopologyEngine({ dataDir: DATA_DIR, memory, onebot, scheduleWake: (ck, d, n, o) => orchestrator.scheduleInitiativeWake(ck, d, n, o), log: moduleLog('social-topology') });
  setActiveSocialTopology(socialTopology);
  memory.hub = new MemoryHub({
    dataDir: DATA_DIR, memory, livingMemory, store, socialTopology,
    getIdentity: () => getIdentityPilot()?.identityStore, getConfig
  });
  const dailyMoments = new DailyMomentsManager({
    store,
    memory,
    stickers,
    onebot,
    sessions,
    resolveChatName: (groupId) => orchestrator.getChatName(groupId),
    getLifeFeed: () => lifeFeed,
    setProactiveSuppressed: (suppressed) =>
      orchestrator.setProactiveSuppressed('daily-moments', suppressed),
    emit: (ev, payload) => { emit(ev, payload); if (ev === 'daily-moments-update') { socialTopology.fetchCabinAtmosphere().catch(() => {}); socialTopology.onDailyMomentsUpdate({ onebot }).catch(() => {}); } },
    log: moduleLog('daily-moments')
  });
  const qzoneInteractions = new QzoneInteractionManager({
    onebot,
    sessions,
    memory, socialTopology, scheduleWake: (ck, d, n, o) => orchestrator.scheduleInitiativeWake(ck, d, n, o),
    setProactiveSuppressed: (suppressed) =>
      orchestrator.setProactiveSuppressed('qzone-interactions', suppressed),
    emit,
    log: moduleLog('qzone-interactions')
  });
  setActiveQzoneManager(qzoneInteractions);
  // 群游戏：状态机主持（实验性、默认关、白名单制）；私聊发词受 allowPrivateInvite 门控
  const groupGame = new GroupGameManager({
    store,
    sender,
    effects,
    log: moduleLog('group-game'),
    wake: (chatKey, delayMs, note, opts) => orchestrator.scheduleInitiativeWake(chatKey, delayMs, note, opts)
  });
  // 群日报：每天定时把"昨天群里聊了啥"汇总发到配置的群（默认关、白名单制）
  const groupDigest = new GroupDigestManager({
    store,
    sender,
    effects,
    sessions,
    log: moduleLog('group-digest')
  });
  // 管理员早报：每天把过去 24 小时群里的见闻私聊给全局管理员（默认关）
  const adminBriefing = new AdminBriefingManager({
    store,
    sender,
    effects,
    sessions,
    log: moduleLog('admin-briefing')
  });
  return {
    adminServices, lifeFeed, orchestrator, heartFlow, styleDistiller, socialTopology,
    dailyMoments, qzoneInteractions, groupGame, groupDigest, adminBriefing
  };
}
